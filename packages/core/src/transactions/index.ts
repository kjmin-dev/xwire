import { F_EXTERNAL, F_HAS_VALUE, F_RECURSED_CHECK } from '../core/flags.ts';
import {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  SharedAtomExt,
  applyAtomEffectiveValue,
  emitCapturedStoreWrite,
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
  shouldForwardCapturedStoreWrite,
  shouldForwardCapturedWrite,
  writeAtomBase,
  type DraftInterceptor,
  type DraftStoreTarget,
  type LayerIntentRecord,
  type LiftedWritableSignal,
  type StoreWriteCaptureFn,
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

type UndoEntry = [prevBase: unknown, prevBaseVer: number, prevEff: unknown, prevEffVer: number];
type WriteRecord = [atom: AtomNode<any>, prevBase: unknown, nextBase: unknown, prevBaseVer: number];
type StoreWriteRecord = [store: DraftStoreTarget<any>, prevBase: unknown, nextBase: unknown];

function assertSameScope(expected: ScopeImpl, actual: ScopeImpl): void {
  if (actual !== expected) {
    throw new Error('[@xwire/core/transactions] Signal belongs to a different scope');
  }
}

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
  const sameAsPreSettle = eq === undefined ? Object.is(prevEff, nextEff) : eq(prevEff, nextEff);
  if (sameAsPreSettle) {
    const sameAsCur = eq === undefined ? Object.is(atom._val, nextEff) : eq(atom._val, nextEff);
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

function snapshotAtom(atom: AtomNode<any>): UndoEntry {
  return [getCommittedValue(atom), getCommittedVersion(atom), atom._val, atom._version];
}

function rollbackStoresAndAtoms(
  storeUndo: Map<DraftStoreTarget<any>, unknown> | undefined,
  atomUndo: Map<AtomNode<any>, UndoEntry> | undefined,
): void {
  if (storeUndo !== undefined) {
    for (const [store, prevSnap] of storeUndo) store._draftCommit(prevSnap);
  }
  if (atomUndo !== undefined) {
    for (const [atom, entry] of atomUndo) rollbackAtom(atom, entry);
  }
}

function finishSettleAtom(atom: AtomNode<any>): void {
  const ext = atom._ext as SharedAtomExt<any> | undefined;
  if (ext !== undefined) {
    if (ext.intents !== undefined && ext.intents.length === 0) {
      ext.intents = undefined;
    }
    recomputeAtomEffectiveValue(atom, ext);
  }
}

function revertAtom(atom: AtomNode<any>, layer: OptimisticLayerImpl): void {
  const ext = atom._ext as SharedAtomExt<any> | undefined;
  if (ext !== undefined) {
    stripLayerIntents(ext, layer, false);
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
    assertSameScope(this._sc, atom._scope);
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
    this._sc._inst?.onLayerEvent?.('update', this._ts !== undefined ? this._ts.size : 1);
  }

  revert(): void {
    if (!this._a) return;
    this._a = false;
    const t0 = this._t0;
    if (t0 === undefined) {
      this._sc._inst?.onLayerEvent?.('revert', 0);
      return;
    }
    this._t0 = undefined;
    const ts = this._ts;
    this._ts = undefined;
    const count = ts !== undefined ? ts.size : 1;
    const sc = this._sc;
    sc._batchDepth++;
    try {
      if (ts === undefined) {
        revertAtom(t0, this);
      } else {
        try {
          for (const atom of ts) revertAtom(atom, this);
        } finally {
          ts.clear();
        }
      }
      sc._inst?.onLayerEvent?.('revert', count);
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
      let u0Base: unknown;
      let u0BaseVer = 0;
      let u0Eff: unknown;
      let u0EffVer = 0;
      let undo: Map<AtomNode<any>, UndoEntry> | undefined;

      if (ts === undefined) {
        if (t0 !== undefined) {
          u0Base = getCommittedValue(t0);
          u0BaseVer = getCommittedVersion(t0);
          u0Eff = t0._val;
          u0EffVer = t0._version;
          const ext = t0._ext as SharedAtomExt<any> | undefined;
          if (ext !== undefined) stripLayerIntents(ext, this, true);
        }
      } else {
        undo = new Map();
        for (const atom of ts) {
          undo.set(atom, snapshotAtom(atom));
          const ext = atom._ext as SharedAtomExt<any> | undefined;
          if (ext !== undefined) stripLayerIntents(ext, this, true);
        }
      }

      if (serverUpdate !== undefined) {
        let bufferedWrites: WriteRecord[] | undefined;
        let bufferedStoreWrites: StoreWriteRecord[] | undefined;
        let storeUndo: Map<DraftStoreTarget<any>, unknown> | undefined;
        let mux!: WriteCaptureHandle;
        const capture: WriteCaptureFn = (atom, prevBase, nextBase, prevBaseVer) => {
          if (ts !== undefined || atom !== t0) {
            const map = (undo ??= new Map());
            if (!map.has(atom)) {
              const hasExt = atom._ext !== undefined;
              map.set(atom, [
                prevBase,
                prevBaseVer,
                hasExt ? atom._val : prevBase,
                hasExt ? atom._version : prevBaseVer,
              ]);
            }
          }
          if (shouldForwardCapturedWrite(mux)) {
            (bufferedWrites ??= []).push([atom, prevBase, nextBase, prevBaseVer]);
          }
        };
        const storeCapture: StoreWriteCaptureFn = (store, prevBase, nextBase) => {
          const su = (storeUndo ??= new Map());
          if (!su.has(store)) su.set(store, prevBase);
          if (shouldForwardCapturedStoreWrite(mux)) {
            (bufferedStoreWrites ??= []).push([store, prevBase, nextBase]);
          }
        };
        mux = pushWriteCapture(sc, capture, storeCapture);
        let failed = false;
        try {
          serverUpdate();
        } catch (err) {
          failed = true;
          popWriteCapture(sc, mux, capture);
          rollbackStoresAndAtoms(storeUndo, undo);
          if (ts === undefined && t0 !== undefined) {
            rollbackAtom(t0, [u0Base, u0BaseVer, u0Eff, u0EffVer]);
          }
          ts?.clear();
          throw err;
        } finally {
          if (!failed) popWriteCapture(sc, mux, capture);
        }
        if (bufferedWrites !== undefined) {
          for (let i = 0; i < bufferedWrites.length; i++) {
            const r = bufferedWrites[i]!;
            emitCapturedWrite(mux, r[0], r[1], r[2], r[3]);
          }
        }
        if (bufferedStoreWrites !== undefined) {
          for (let i = 0; i < bufferedStoreWrites.length; i++) {
            const r = bufferedStoreWrites[i]!;
            emitCapturedStoreWrite(mux, r[0], r[1], r[2]);
          }
        }
      }

      const settledCount = ts !== undefined ? ts.size : t0 !== undefined ? 1 : 0;
      if (ts === undefined) {
        if (t0 !== undefined) finishSettleAtom(t0);
      } else {
        try {
          for (const atom of ts) finishSettleAtom(atom);
        } finally {
          ts.clear();
        }
      }
      sc._inst?.onLayerEvent?.('settle', settledCount);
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

function assertOpen(d: DraftImpl): void {
  if (d._cl) throw new Error('[@xwire/core] Closed draft');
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

  constructor(scope: ScopeImpl, base: DraftBaseMode) {
    this.base = base;
    this._sc = scope;
    this._cl = false;
    this._w = new Map();
    this._sw = undefined;
    this._rv = new Map();
    this._srv = undefined;
  }

  get closed(): boolean {
    return this._cl;
  }

  readAtom<T>(atom: AtomNode<T>): T {
    assertOpen(this);
    assertSameScope(this._sc, atom._scope);
    if (this._w.has(atom)) return this._w.get(atom) as T;
    if (atom.flags & F_EXTERNAL) refreshExternal(atom);
    if (this.base === 'effective') {
      if (!this._rv.has(atom)) this._rv.set(atom, atom._version);
      return atom._val;
    }
    if (!this._rv.has(atom)) this._rv.set(atom, getCommittedVersion(atom));
    return getCommittedValue(atom);
  }

  writeAtom<T>(atom: AtomNode<T>, next: T | ((prev: T) => T)): void {
    assertOpen(this);
    assertSameScope(this._sc, atom._scope);
    const val = typeof next === 'function' ? (next as (prev: T) => T)(this.readAtom(atom)) : next;
    this._w.set(atom, val);
  }

  readStore<T>(store: DraftStoreTarget<T>): T {
    assertOpen(this);
    assertSameScope(this._sc, store._dep._scope);
    if (this._sw !== undefined && this._sw.has(store)) return this._sw.get(store) as T;
    const srv = (this._srv ??= new Map());
    if (!srv.has(store)) {
      srv.set(store, store._draftVersion(this.base));
    }
    return store._draftRead(this.base);
  }

  writeStore<T>(store: DraftStoreTarget<T>, next: T | ((prev: T) => T), raw?: boolean): void {
    assertOpen(this);
    assertSameScope(this._sc, store._dep._scope);
    const val =
      !raw && typeof next === 'function'
        ? (next as (prev: T) => T)(this.readStore(store))
        : (next as T);
    (this._sw ??= new Map()).set(store, val);
  }

  readComputed<T>(comp: ComputedNode<T>): T {
    assertOpen(this);
    assertSameScope(this._sc, comp._scope);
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
        const atomUndo = new Map<AtomNode<any>, UndoEntry>();
        for (const atom of writes.keys()) atomUndo.set(atom, snapshotAtom(atom));
        let storeUndo: Map<DraftStoreTarget<any>, unknown> | undefined;
        if (storeWrites !== undefined) {
          storeUndo = new Map();
          for (const store of storeWrites.keys())
            storeUndo.set(store, store._draftRead('committed'));
        }
        try {
          if (storeWrites !== undefined) {
            for (const [store, val] of storeWrites) store._draftCommit(val);
          }
          for (const [atom, val] of writes) writeAtomBase(atom, val);
        } catch (err) {
          rollbackStoresAndAtoms(storeUndo, atomUndo);
          throw err;
        }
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
