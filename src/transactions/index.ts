import { F_EXTERNAL, F_HAS_VALUE, F_RECURSED_CHECK } from '../core/flags.ts';
import {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  SharedAtomExt,
  ensureAtomExt,
  getCommittedValue,
  getCommittedVersion,
  propagate,
  recomputeAtomEffectiveValue,
  resolveScope,
  restoreAtomBase,
  runUntracked,
  writeAtomBase,
  type DraftInterceptor,
  type LayerIntentRecord,
  type LiftedWritableSignal,
  type ScopeInstrumentation,
} from '../core/internal.ts';
import type { ReactiveScope, ReadableSignal, WritableSignal } from '../core/types.ts';

export interface OptimisticLayer {
  readonly active: boolean;
  update<T>(sig: WritableSignal<T>, updater: (prev: T) => T): void;
  revert(): void;
  settle(serverUpdate?: () => void): void;
}

export interface OptimisticTx {
  readonly layer: OptimisticLayer;
  readonly signal: AbortSignal;
  update<T>(sig: WritableSignal<T>, updater: (prev: T) => T): void;
  settle(serverUpdate?: () => void): void;
  revert(): void;
}

export interface RunOptimisticOptions<R = unknown> {
  scope?: ReactiveScope;
  signal?: AbortSignal;
  settle?: (result: R) => void;
}

export type DraftBaseMode = 'committed' | 'effective';

export interface DraftOptions {
  base?: DraftBaseMode;
  scope?: ReactiveScope;
}

export interface DraftCommitOptions {
  verifyReads?: boolean;
}

export interface Draft {
  readonly closed: boolean;
  readonly base: DraftBaseMode;
  get<T>(sig: ReadableSignal<T>): T;
  set<T>(sig: WritableSignal<T>, next: T | ((prev: T) => T)): void;
  run<R>(fn: () => R): R;
  commit(options?: DraftCommitOptions): void;
  discard(): void;
}

export class StmConflictError extends Error {
  declare readonly code: 'ERR_STM_CONFLICT';

  constructor(message = '[@xwire/core] STM read conflict') {
    super(message);
    this.name = 'StmConflictError';
    this.code = 'ERR_STM_CONFLICT';
  }
}

let _layerSeq = 0;

type UndoEntry = [prevBase: unknown, prevBaseVer: number, prevEff: unknown, prevEffVer: number];
type WriteRecord = [atom: AtomNode<any>, prevBase: unknown, nextBase: unknown, prevBaseVer: number];

function resolveTarget<T>(
  sig: WritableSignal<T>,
  updater: (prev: T) => T,
): { atom: AtomNode<any>; updater: (prev: any) => any } {
  if (sig instanceof AtomNode) {
    return { atom: sig, updater };
  }
  const lift = (sig as LiftedWritableSignal<T>)._lift;
  if (typeof lift === 'function') {
    const lifted = lift.call(sig, updater);
    if (lifted !== undefined) return lifted;
  }
  throw new TypeError('[@xwire/core/transactions] Target signal does not support optimistic layers');
}

function stripLayerIntents(
  ext: SharedAtomExt<any>,
  layer: { readonly _seq: number },
  keepEmpty: boolean,
): void {
  const intents = ext.intents;
  if (intents === undefined) return;
  let w = 0;
  for (let i = 0; i < intents.length; i++) {
    const rec = intents[i]!;
    if (rec.layer !== layer) intents[w++] = rec;
  }
  intents.length = w;
  if (w === 0 && !keepEmpty) ext.intents = undefined;
}

function rollbackAtom(atom: AtomNode<any>, entry: UndoEntry): void {
  const [prevBase, prevBaseVer, prevEff, prevEffVer] = entry;
  const ext = atom._ext as SharedAtomExt<any> | undefined;
  if (ext === undefined) {
    restoreAtomBase(atom, prevBase, prevBaseVer);
    return;
  }
  if (ext.intents !== undefined && ext.intents.length === 0) {
    ext.intents = undefined;
  }
  ext.baseVal = prevBase;
  ext.baseVer = prevBaseVer;
  let nextEff = prevBase;
  const intents = ext.intents;
  if (intents !== undefined) {
    for (let i = 0; i < intents.length; i++) {
      nextEff = intents[i]!.updater(nextEff);
    }
  }
  const eq = atom._eq;
  const sameAsPreSettle =
    eq === undefined ? Object.is(prevEff, nextEff) : eq(prevEff, nextEff);
  if (sameAsPreSettle) {
    const sameAsCur =
      eq === undefined ? Object.is(atom._val, nextEff) : eq(atom._val, nextEff);
    atom._version = prevEffVer;
    if (!sameAsCur) {
      atom._val = nextEff;
      ext.onValueChange?.(atom, nextEff);
      if (atom._subs !== undefined) {
        propagate(atom, atom._subs, atom._scope);
      }
    }
    return;
  }
  restoreAtomBase(atom, prevBase, prevBaseVer);
}

function abortReason(sig: AbortSignal): unknown {
  if (sig.reason !== undefined) return sig.reason;
  return typeof DOMException === 'function'
    ? new DOMException('The operation was aborted.', 'AbortError')
    : new Error('Aborted');
}

class OptimisticLayerImpl implements OptimisticLayer {
  declare readonly _seq: number;
  declare _sc: ScopeImpl;
  declare _a: boolean;
  declare _t: Set<AtomNode<any>>;

  constructor(scope: ScopeImpl) {
    this._seq = ++_layerSeq;
    this._sc = scope;
    this._a = true;
    this._t = new Set();
  }

  get active(): boolean {
    return this._a;
  }

  update<T>(sig: WritableSignal<T>, updater: (prev: T) => T): void {
    if (!this._a) return;
    const { atom, updater: lifted } = resolveTarget(sig, updater);
    const ext = ensureAtomExt(atom);
    const rec: LayerIntentRecord<any> = { layer: this, updater: lifted };
    let intents = ext.intents;
    if (intents === undefined) {
      intents = [rec];
      ext.intents = intents;
    } else {
      let idx = intents.length;
      while (idx > 0 && intents[idx - 1]!.layer._seq > this._seq) idx--;
      if (idx === intents.length) intents.push(rec);
      else intents.splice(idx, 0, rec);
    }
    try {
      recomputeAtomEffectiveValue(atom, ext);
    } catch (err) {
      const rm = intents.indexOf(rec);
      if (rm >= 0) intents.splice(rm, 1);
      if (intents.length === 0) ext.intents = undefined;
      throw err;
    }
    this._t.add(atom);
  }

  revert(): void {
    if (!this._a) return;
    this._a = false;
    const touched = this._t;
    if (touched.size === 0) return;
    this._sc.batch(() => {
      try {
        for (const atom of touched) {
          const ext = atom._ext as SharedAtomExt<any> | undefined;
          if (ext !== undefined) {
            stripLayerIntents(ext, this, false);
            recomputeAtomEffectiveValue(atom, ext);
          }
        }
      } finally {
        touched.clear();
      }
    });
  }

  settle(serverUpdate?: () => void): void {
    if (!this._a) return;
    this._a = false;
    const touched = this._t;
    const sc = this._sc;
    sc.batch(() => {
      const undo = new Map<AtomNode<any>, UndoEntry>();
      for (const atom of touched) {
        undo.set(atom, [
          getCommittedValue(atom),
          getCommittedVersion(atom),
          atom._val,
          atom._version,
        ]);
        const ext = atom._ext as SharedAtomExt<any> | undefined;
        if (ext !== undefined) stripLayerIntents(ext, this, true);
      }

      if (serverUpdate !== undefined) {
        const prevInst = sc._inst;
        const bufferedWrites: WriteRecord[] | undefined =
          prevInst?.onWrite !== undefined ? [] : undefined;
        const wrapped: ScopeInstrumentation = {
          onWrite(atom, prevBase, nextBase, prevBaseVer) {
            if (!undo.has(atom)) {
              const hasExt = atom._ext !== undefined;
              undo.set(atom, [
                prevBase,
                prevBaseVer,
                hasExt ? atom._val : prevBase,
                hasExt ? atom._version : prevBaseVer,
              ]);
            }
            if (bufferedWrites !== undefined) {
              bufferedWrites.push([atom, prevBase, nextBase, prevBaseVer]);
            }
          },
          onCompute: prevInst?.onCompute,
          onFlush: prevInst?.onFlush,
          onError: prevInst?.onError,
        };
        sc._inst = wrapped;
        let failed = false;
        try {
          serverUpdate();
        } catch (err) {
          failed = true;
          sc._inst = prevInst;
          for (const [atom, entry] of undo) {
            rollbackAtom(atom, entry);
          }
          touched.clear();
          throw err;
        } finally {
          if (!failed) sc._inst = prevInst;
        }
        if (bufferedWrites !== undefined) {
          const onWrite = prevInst?.onWrite;
          if (onWrite !== undefined) {
            for (let i = 0; i < bufferedWrites.length; i++) {
              const r = bufferedWrites[i]!;
              onWrite(r[0], r[1], r[2], r[3]);
            }
          }
        }
      }

      try {
        for (const atom of touched) {
          const ext = atom._ext as SharedAtomExt<any> | undefined;
          if (ext !== undefined) {
            if (ext.intents !== undefined && ext.intents.length === 0) {
              ext.intents = undefined;
            }
            recomputeAtomEffectiveValue(atom, ext);
          }
        }
      } finally {
        touched.clear();
      }
    });
  }
}

export function createOptimisticLayer(scope?: ReactiveScope): OptimisticLayer {
  return new OptimisticLayerImpl(resolveScope(scope));
}

export function runOptimistic<R>(
  scope: ReactiveScope,
  fn: (tx: OptimisticTx) => Promise<R> | R,
  options?: RunOptimisticOptions<R>,
): Promise<R>;
export function runOptimistic<R>(
  fn: (tx: OptimisticTx) => Promise<R> | R,
  options?: RunOptimisticOptions<R>,
): Promise<R>;
export function runOptimistic<R>(
  scopeOrFn: ReactiveScope | ((tx: OptimisticTx) => Promise<R> | R),
  fnOrOpts?: ((tx: OptimisticTx) => Promise<R> | R) | RunOptimisticOptions<R>,
  maybeOpts?: RunOptimisticOptions<R>,
): Promise<R> {
  const hasScope = scopeOrFn instanceof ScopeImpl;
  const opts = (hasScope ? maybeOpts : fnOrOpts) as RunOptimisticOptions<R> | undefined;
  const outer = opts?.signal;
  if (outer?.aborted) return Promise.reject(abortReason(outer));

  const sc = resolveScope(hasScope ? scopeOrFn : opts?.scope);
  const fn = (hasScope ? fnOrOpts : scopeOrFn) as (tx: OptimisticTx) => Promise<R> | R;
  const layer = new OptimisticLayerImpl(sc);
  let ac: AbortController | undefined;
  let aborted = false;
  let done = false;

  const tx: OptimisticTx = {
    layer,
    get signal(): AbortSignal {
      if (ac === undefined) {
        ac = new AbortController();
        if (outer?.aborted) ac.abort(abortReason(outer));
        else if (aborted) ac.abort();
      }
      return ac.signal;
    },
    update<T>(sig: WritableSignal<T>, updater: (prev: T) => T): void {
      layer.update(sig, updater);
    },
    settle(serverUpdate?: () => void): void {
      layer.settle(serverUpdate);
    },
    revert(): void {
      aborted = true;
      layer.revert();
      if (ac !== undefined && !ac.signal.aborted) ac.abort();
    },
  };

  return new Promise<R>((resolve, reject) => {
    const cleanup = (): void => {
      if (outer !== undefined) outer.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (done) return;
      done = true;
      aborted = true;
      const reason = abortReason(outer!);
      layer.revert();
      if (ac !== undefined && !ac.signal.aborted) ac.abort(reason);
      reject(reason);
    };
    if (outer !== undefined) {
      outer.addEventListener('abort', onAbort, { once: true });
    }

    let ret: Promise<R> | R;
    try {
      ret = fn(tx);
    } catch (err) {
      if (!done) {
        done = true;
        cleanup();
        layer.revert();
        reject(err);
      }
      return;
    }

    Promise.resolve(ret).then(
      (val) => {
        if (done) return;
        done = true;
        cleanup();
        try {
          if (layer.active) {
            const onSettle = opts?.settle;
            if (onSettle !== undefined) layer.settle(() => onSettle(val));
            else layer.settle();
          }
          resolve(val);
        } catch (err) {
          reject(err);
        }
      },
      (err) => {
        if (done) return;
        done = true;
        cleanup();
        layer.revert();
        reject(err);
      },
    );
  });
}

function assertOpen(d: DraftImpl): void {
  if (d._cl) throw new Error('[@xwire/core] Closed draft');
}

class DraftImpl implements Draft, DraftInterceptor {
  declare readonly base: DraftBaseMode;
  declare _sc: ScopeImpl;
  declare _cl: boolean;
  declare _w: Map<AtomNode<any>, unknown>;
  declare _rv: Map<AtomNode<any>, number>;

  constructor(scope: ScopeImpl, base: DraftBaseMode) {
    this.base = base;
    this._sc = scope;
    this._cl = false;
    this._w = new Map();
    this._rv = new Map();
  }

  get closed(): boolean {
    return this._cl;
  }

  readAtom<T>(atom: AtomNode<T>): T {
    assertOpen(this);
    if (this._w.has(atom)) return this._w.get(atom) as T;
    if (atom.flags & F_EXTERNAL) {
      const sc = atom._scope;
      const prevD = sc._draft;
      sc._draft = undefined;
      try {
        runUntracked(sc, () => atom.get());
      } finally {
        sc._draft = prevD;
      }
    }
    if (this.base === 'effective') {
      if (!this._rv.has(atom)) this._rv.set(atom, atom._version);
      return atom._val;
    }
    if (!this._rv.has(atom)) this._rv.set(atom, getCommittedVersion(atom));
    return getCommittedValue(atom);
  }

  writeAtom<T>(atom: AtomNode<T>, next: T | ((prev: T) => T)): void {
    assertOpen(this);
    const val =
      typeof next === 'function' ? (next as (prev: T) => T)(this.readAtom(atom)) : next;
    this._w.set(atom, val);
  }

  readComputed<T>(comp: ComputedNode<T>): T {
    assertOpen(this);
    if (comp.flags & F_RECURSED_CHECK) throw new Error('Cycle');
    const sc = comp._scope;
    const prevDraft = sc._draft;
    const prevSub = sc._sub;
    sc._draft = this;
    sc._sub = undefined;
    comp.flags |= F_RECURSED_CHECK;
    try {
      return comp._f(comp.flags & F_HAS_VALUE ? comp._val : undefined);
    } finally {
      comp.flags &= ~F_RECURSED_CHECK;
      sc._draft = prevDraft;
      sc._sub = prevSub;
    }
  }

  get<T>(sig: ReadableSignal<T>): T {
    assertOpen(this);
    if (sig instanceof AtomNode) return this.readAtom(sig);
    if (sig instanceof ComputedNode) return this.readComputed(sig);
    return this.run(() => sig.get());
  }

  set<T>(sig: WritableSignal<T>, next: T | ((prev: T) => T)): void {
    assertOpen(this);
    if (sig instanceof AtomNode) {
      this.writeAtom(sig, next);
      return;
    }
    this.run(() => {
      sig.set(next);
    });
  }

  run<R>(fn: () => R): R {
    assertOpen(this);
    const sc = this._sc;
    const prevDraft = sc._draft;
    const prevSub = sc._sub;
    sc._draft = this;
    sc._sub = undefined;
    try {
      return fn();
    } finally {
      sc._draft = prevDraft;
      sc._sub = prevSub;
    }
  }

  commit(options?: DraftCommitOptions): void {
    assertOpen(this);
    if (options?.verifyReads) {
      const useEff = this.base === 'effective';
      for (const [atom, ver] of this._rv) {
        const curVer = useEff ? atom._version : getCommittedVersion(atom);
        if (curVer !== ver) {
          this._cl = true;
          this._w.clear();
          this._rv.clear();
          throw new StmConflictError();
        }
      }
    }
    this._cl = true;
    const writes = this._w;
    this._rv.clear();
    if (writes.size === 0) return;
    const sc = this._sc;
    const prevDraft = sc._draft;
    sc._draft = undefined;
    try {
      sc.batch(() => {
        for (const [atom, val] of writes) {
          writeAtomBase(atom, val);
        }
      });
    } finally {
      writes.clear();
      sc._draft = prevDraft;
    }
  }

  discard(): void {
    if (this._cl) return;
    this._cl = true;
    this._w.clear();
    this._rv.clear();
  }
}

export function createDraft(scope?: ReactiveScope, options?: DraftOptions): Draft;
export function createDraft(options: DraftOptions): Draft;
export function createDraft(
  scopeOrOptions?: ReactiveScope | DraftOptions,
  maybeOptions?: DraftOptions,
): Draft {
  const isScope = scopeOrOptions instanceof ScopeImpl;
  const opts = isScope ? maybeOptions : (scopeOrOptions as DraftOptions | undefined);
  const sc = resolveScope(isScope ? scopeOrOptions : opts?.scope);
  const base: DraftBaseMode = opts?.base === 'effective' ? 'effective' : 'committed';
  return new DraftImpl(sc, base);
}
