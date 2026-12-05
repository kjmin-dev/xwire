import { F_EXTERNAL, F_HAS_VALUE, F_RECURSED_CHECK } from '../core/flags.ts';
import {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  SharedAtomExt,
  applyAtomEffectiveValue,
  emitCapturedWrite,
  endBatch,
  ensureAtomExt,
  foldAtomIntents,
  getCommittedValue,
  getCommittedVersion,
  isDraftStoreTarget,
  popWriteCapture,
  propagate,
  pushWriteCapture,
  recomputeAtomEffectiveValue,
  resolveScope,
  restoreAtomBase,
  runUntracked,
  shouldForwardCapturedWrite,
  syncRollbackEffects,
  writeAtomBase,
  type DraftInterceptor,
  type DraftStoreTarget,
  type LayerIntentRecord,
  type LiftedWritableSignal,
  type WriteCaptureFn,
  type WriteCaptureHandle,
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
const NO_ERR = {};

type UndoEntry = [prevBase: unknown, prevBaseVer: number, prevEff: unknown, prevEffVer: number];
type WriteRecord = [
  target: AtomNode<any> | DraftStoreTarget<any>,
  prevBase: unknown,
  nextBase: unknown,
  prevBaseVer: number,
];

function resolveTarget<T>(
  sig: WritableSignal<T>,
  updater: (prev: T) => T,
): { atom: AtomNode<any>; updater: (prev: any) => any } {
  if (sig instanceof AtomNode) {
    return { atom: sig, updater };
  }
  const lifted = (sig as LiftedWritableSignal<T>)._lift?.(updater);
  if (lifted !== undefined) return lifted;
  throw new TypeError(
    '[@xwire/core/transactions] Target signal does not support optimistic layers',
  );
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

function isEq(eq: ((a: any, b: any) => boolean) | undefined, a: unknown, b: unknown): boolean {
  return eq ? eq(a, b) : Object.is(a, b);
}

function rollbackAtom(atom: AtomNode<any>, entry: UndoEntry): void {
  const [prevBase, prevBaseVer, prevEff, prevEffVer] = entry;
  const ext = atom._ext as SharedAtomExt<any> | undefined;
  if (ext === undefined) {
    restoreAtomBase(atom, prevBase, prevBaseVer);
    return;
  }
  if (ext.intents?.length === 0) ext.intents = undefined;
  const eq = atom._eq;
  if (!isEq(eq, ext.baseVal, prevBase)) {
    ext.baseVal = prevBase;
    ext.baseVer++;
  }
  const nextEff = foldAtomIntents(ext);
  if (isEq(eq, prevEff, nextEff)) {
    if (!isEq(eq, atom._val, nextEff)) {
      atom._val = nextEff;
      atom._version++;
      if (atom._subs) propagate(atom, atom._subs, atom._scope);
      ext.onValueChange?.(atom, nextEff);
    }
    syncRollbackEffects(atom, prevEffVer);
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

function snapAtom(atom: AtomNode<any>): UndoEntry {
  return [getCommittedValue(atom), getCommittedVersion(atom), atom._val, atom._version];
}

function assertScope(actual: ScopeImpl, expected: ScopeImpl): void {
  if (actual !== expected) throw new Error('different scope');
}

function runEachAtom(ts: Set<AtomNode<any>>, fn: (atom: AtomNode<any>) => void): void {
  let firstErr: unknown = NO_ERR;
  try {
    for (const atom of ts) {
      try {
        fn(atom);
      } catch (err) {
        if (firstErr === NO_ERR) firstErr = err;
      }
    }
  } finally {
    ts.clear();
  }
  if (firstErr !== NO_ERR) throw firstErr;
}

function runAtomic(
  sc: ScopeImpl,
  fn: () => void,
  undo?: Map<AtomNode<any>, UndoEntry>,
  t0?: AtomNode<any>,
  u0?: UndoEntry,
): void {
  let bw: WriteRecord[] | undefined;
  let storeUndo: Map<DraftStoreTarget<any>, unknown> | undefined;
  let mux!: WriteCaptureHandle;
  const capture: WriteCaptureFn = (target, prevBase, nextBase, prevBaseVer) => {
    if (prevBaseVer < 0) {
      const su = (storeUndo ??= new Map());
      if (!su.has(target as DraftStoreTarget<any>))
        su.set(target as DraftStoreTarget<any>, prevBase);
    } else if (target !== t0) {
      const m = (undo ??= new Map());
      const a = target as AtomNode<any>;
      if (!m.has(a)) {
        const x = a._ext !== undefined;
        m.set(a, [prevBase, prevBaseVer, x ? a._val : prevBase, x ? a._version : prevBaseVer]);
      }
    }
    if (shouldForwardCapturedWrite(mux, prevBaseVer)) {
      (bw ??= []).push([target, prevBase, nextBase, prevBaseVer]);
    }
  };
  mux = pushWriteCapture(sc, capture);
  try {
    fn();
  } catch (err) {
    popWriteCapture(sc, mux, capture);
    if (storeUndo) for (const [s, p] of storeUndo) s._draftCommit(p);
    if (t0 && u0) rollbackAtom(t0, u0);
    if (undo) for (const [a, e] of undo) rollbackAtom(a, e);
    throw err;
  }
  popWriteCapture(sc, mux, capture);
  if (bw) for (const r of bw) emitCapturedWrite(mux, ...r);
}

function finishSettleAtom(atom: AtomNode<any>): void {
  const ext = atom._ext as SharedAtomExt<any> | undefined;
  if (ext !== undefined) {
    if (ext.intents?.length === 0) ext.intents = undefined;
    recomputeAtomEffectiveValue(atom, ext);
  }
}

class OptimisticLayerImpl implements OptimisticLayer {
  declare readonly _seq: number;
  declare _sc: ScopeImpl;
  declare _a: boolean;
  declare _t0: AtomNode<any> | undefined;
  declare _ts: Set<AtomNode<any>> | undefined;

  constructor(scope: ScopeImpl) {
    this._seq = ++_layerSeq;
    this._sc = scope;
    this._a = true;
    this._t0 = undefined;
    this._ts = undefined;
  }

  get active(): boolean {
    return this._a;
  }

  update<T>(sig: WritableSignal<T>, updater: (prev: T) => T): void {
    if (!this._a) return;
    const { atom, updater: lifted } = resolveTarget(sig, updater);
    assertScope(atom._scope, this._sc);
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
    let nextEff: unknown;
    try {
      nextEff = foldAtomIntents(ext);
    } catch (err) {
      const rm = intents.indexOf(rec);
      if (rm >= 0) intents.splice(rm, 1);
      if (intents.length === 0) ext.intents = undefined;
      throw err;
    }
    const t0 = this._t0;
    if (t0 === undefined) {
      this._t0 = atom;
    } else if (t0 !== atom) {
      (this._ts ??= new Set([t0])).add(atom);
    }
    applyAtomEffectiveValue(atom, nextEff);
  }

  revert(): void {
    if (!this._a) return;
    this._a = false;
    const t0 = this._t0;
    if (t0 === undefined) return;
    this._t0 = undefined;
    const ts = this._ts;
    this._ts = undefined;
    const sc = this._sc;
    sc._batchDepth++;
    try {
      if (ts === undefined) {
        const ext = t0._ext as SharedAtomExt<any> | undefined;
        if (ext) {
          stripLayerIntents(ext, this, false);
          recomputeAtomEffectiveValue(t0, ext);
        }
      } else {
        for (const atom of ts) {
          const ext = atom._ext as SharedAtomExt<any> | undefined;
          if (ext) stripLayerIntents(ext, this, false);
        }
        runEachAtom(ts, finishSettleAtom);
      }
    } finally {
      endBatch(sc);
    }
  }

  settle(serverUpdate?: () => void): void {
    if (!this._a) return;
    this._a = false;
    const t0 = this._t0;
    const ts = this._ts;
    this._t0 = undefined;
    this._ts = undefined;
    const sc = this._sc;
    sc._batchDepth++;
    try {
      let u0: UndoEntry | undefined;
      let undo: Map<AtomNode<any>, UndoEntry> | undefined;

      if (ts === undefined) {
        if (t0 !== undefined) {
          u0 = snapAtom(t0);
          const ext = t0._ext as SharedAtomExt<any> | undefined;
          if (ext !== undefined) stripLayerIntents(ext, this, true);
        }
      } else {
        undo = new Map();
        for (const atom of ts) {
          undo.set(atom, snapAtom(atom));
          const ext = atom._ext as SharedAtomExt<any> | undefined;
          if (ext !== undefined) stripLayerIntents(ext, this, true);
        }
      }

      if (serverUpdate !== undefined) {
        try {
          runAtomic(sc, serverUpdate, undo, ts === undefined ? t0 : undefined, u0);
        } catch (err) {
          ts?.clear();
          throw err;
        }
      }

      if (ts === undefined) {
        if (t0 !== undefined) finishSettleAtom(t0);
      } else {
        runEachAtom(ts, finishSettleAtom);
      }
    } finally {
      endBatch(sc);
    }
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
      outer?.removeEventListener('abort', onAbort);
    };
    const fail = (err: unknown): void => {
      if (done) return;
      done = true;
      cleanup();
      layer.revert();
      reject(err);
    };
    const onAbort = (): void => {
      if (done) return;
      aborted = true;
      const reason = abortReason(outer!);
      if (ac !== undefined && !ac.signal.aborted) ac.abort(reason);
      fail(reason);
    };
    outer?.addEventListener('abort', onAbort, { once: true });

    let ret: Promise<R> | R;
    try {
      ret = fn(tx);
    } catch (err) {
      fail(err);
      return;
    }

    void Promise.resolve(ret).then((val) => {
      if (done) return undefined;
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
      return undefined;
    }, fail);
  });
}

function assertOpen(d: DraftImpl, targetScope?: ScopeImpl): void {
  if (d._cl) throw new Error('[@xwire/core] Closed draft');
  if (targetScope !== undefined) assertScope(targetScope, d._sc);
}

function refreshExternal(atom: AtomNode<any>): void {
  const sc = atom._scope;
  const prevD = sc._draft;
  sc._draft = undefined;
  try {
    runUntracked(sc, () => atom.get());
  } finally {
    sc._draft = prevD;
  }
}

class DraftImpl implements Draft, DraftInterceptor {
  declare readonly base: DraftBaseMode;
  declare _sc: ScopeImpl;
  declare _cl: boolean;
  declare _w: Map<AtomNode<any>, unknown>;
  declare _sw: Map<DraftStoreTarget<any>, unknown> | undefined;
  declare _rv: Map<AtomNode<any>, number>;
  declare _srv: Map<DraftStoreTarget<any>, number> | undefined;
  declare _cm: Map<ComputedNode<any>, unknown> | undefined;

  constructor(scope: ScopeImpl, base: DraftBaseMode) {
    this.base = base;
    this._sc = scope;
    this._cl = false;
    this._w = new Map();
    this._sw = undefined;
    this._rv = new Map();
    this._srv = undefined;
    this._cm = undefined;
  }

  get closed(): boolean {
    return this._cl;
  }

  readAtom<T>(atom: AtomNode<T>): T {
    assertOpen(this, atom._scope);
    const ext = atom._ext as SharedAtomExt<T> | undefined;
    if (ext?.storeParent) {
      return (this.readStore(ext.storeParent) as Record<PropertyKey, T>)[ext.storeKey!]!;
    }
    if (this._w.has(atom)) return this._w.get(atom) as T;
    if (atom.flags & F_EXTERNAL) refreshExternal(atom);
    const eff = this.base === 'effective';
    if (!this._rv.has(atom)) this._rv.set(atom, eff ? atom._version : getCommittedVersion(atom));
    return eff ? atom._val : getCommittedValue(atom);
  }

  writeAtom<T>(atom: AtomNode<T>, next: T | ((prev: T) => T)): void {
    assertOpen(this, atom._scope);
    const ext = atom._ext as SharedAtomExt<T> | undefined;
    if (ext?.storeParent) {
      const p = ext.storeParent;
      const k = ext.storeKey!;
      this.writeStore(p, (prev: Record<PropertyKey, any>) =>
        p._draftSetKey!(
          prev,
          k,
          typeof next === 'function' ? (next as (x: T) => T)(prev[k]) : next,
        ),
      );
      return;
    }
    this._w.set(
      atom,
      typeof next === 'function' ? (next as (p: T) => T)(this.readAtom(atom)) : next,
    );
  }

  readStore<T>(store: DraftStoreTarget<T>): T {
    assertOpen(this, store._dep._scope);
    if (this._sw !== undefined && this._sw.has(store)) return this._sw.get(store) as T;
    const srv = (this._srv ??= new Map());
    if (!srv.has(store)) {
      srv.set(store, store._draftVersion(this.base));
    }
    return store._draftRead(this.base);
  }

  writeStore<T>(store: DraftStoreTarget<T>, next: T | ((prev: T) => T), raw?: boolean): void {
    assertOpen(this, store._dep._scope);
    const val =
      !raw && typeof next === 'function'
        ? (next as (prev: T) => T)(this.readStore(store))
        : (next as T);
    (this._sw ??= new Map()).set(store, val);
  }

  readComputed<T>(comp: ComputedNode<T>): T {
    assertOpen(this, comp._scope);
    if (this._cm?.has(comp)) return this._cm.get(comp) as T;
    if (comp.flags & F_RECURSED_CHECK) throw new Error('Cycle');
    const sc = comp._scope;
    const prevDraft = sc._draft;
    const prevSub = sc._sub;
    const owned = !this._cm;
    const cm = (this._cm ??= new Map());
    sc._draft = this;
    sc._sub = undefined;
    comp.flags |= F_RECURSED_CHECK;
    try {
      const val = comp._f(comp.flags & F_HAS_VALUE ? comp._val : undefined);
      cm.set(comp, val);
      return val;
    } finally {
      comp.flags &= ~F_RECURSED_CHECK;
      sc._draft = prevDraft;
      sc._sub = prevSub;
      if (owned) this._cm = undefined;
    }
  }

  get<T>(sig: ReadableSignal<T>): T {
    assertOpen(this);
    if (sig instanceof AtomNode) return this.readAtom(sig);
    if (sig instanceof ComputedNode) return this.readComputed(sig);
    if (isDraftStoreTarget<T>(sig)) return this.readStore(sig);
    return this.run(() => sig.get());
  }

  set<T>(sig: WritableSignal<T>, next: T | ((prev: T) => T)): void {
    assertOpen(this);
    if (sig instanceof AtomNode) {
      this.writeAtom(sig, next);
      return;
    }
    if (isDraftStoreTarget<T>(sig)) {
      this.writeStore(sig, next);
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
        if (atom.flags & F_EXTERNAL) refreshExternal(atom);
        if ((useEff ? atom._version : getCommittedVersion(atom)) !== ver) {
          this.discard();
          throw new StmConflictError();
        }
      }
      if (this._srv !== undefined) {
        for (const [store, ver] of this._srv) {
          if (store._draftVersion(this.base) !== ver) {
            this.discard();
            throw new StmConflictError();
          }
        }
      }
    }
    this._cl = true;
    const writes = this._w;
    const storeWrites = this._sw;
    this._rv.clear();
    this._srv?.clear();
    if (writes.size === 0 && (storeWrites === undefined || storeWrites.size === 0)) return;
    const sc = this._sc;
    const prevDraft = sc._draft;
    sc._draft = undefined;
    try {
      sc.batch(() => {
        runAtomic(sc, () => {
          if (storeWrites !== undefined) {
            for (const [store, val] of storeWrites) store._draftCommit(val);
          }
          for (const [atom, val] of writes) writeAtomBase(atom, val);
        });
      });
    } finally {
      writes.clear();
      storeWrites?.clear();
      sc._draft = prevDraft;
    }
  }

  discard(): void {
    if (this._cl) return;
    this._cl = true;
    this._w.clear();
    this._sw?.clear();
    this._rv.clear();
    this._srv?.clear();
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
