import { F_EXTERNAL, F_MUTABLE } from '../core/flags.ts';
import {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  emitAtom,
  flushScope,
  isDraftStoreTarget,
  linkDep,
  resolveScope,
  runUntracked,
  scheduleFlushHook,
  setBaseInstrumentation,
  writeSignalBase,
  type DraftStoreTarget,
  type LiftedWritableSignal,
  type ScopeInstrumentation,
} from '../core/internal.ts';
import type {
  Computed,
  EqualityFn,
  ReactiveScope,
  ReadableSignal,
  Unsubscribe,
  WritableSignal,
} from '../core/types.ts';

export interface ExternalSource<TView> {
  getSnapshot(): TView;
  subscribe(onUpdate: (nextView: TView) => void): Unsubscribe;
}

export type ExternalDeltaSource<TView> = ExternalSource<TView>;

export interface FromExternalSourceOptions<TView> {
  scope?: ReactiveScope;
  equals?: EqualityFn<TView>;
}

export interface StatePatch {
  readonly key: string;
  readonly value: unknown;
  readonly origin: 'local' | 'remote';
  readonly txId: string;
}

export interface SyncAdapter {
  push(patches: readonly StatePatch[]): void | Promise<void>;
  subscribe(onRemotePatches: (patches: readonly StatePatch[]) => void): Unsubscribe;
}

export interface SyncBridgeOptions {
  scope?: ReactiveScope;
  atoms?: Record<string, WritableSignal<any>>;
  filter?: (key: string) => boolean;
  createTxId?: () => string;
}

export interface SyncBridgeHandle {
  readonly pendingCount: number;
  flush(): void;
  dispose(): void;
}

export interface WriteTraceEvent {
  readonly type: 'write';
  readonly scope: ReactiveScope;
  readonly target: ReadableSignal<unknown>;
  readonly key: string | undefined;
  readonly prevValue: unknown;
  readonly nextValue: unknown;
  readonly version: number;
}

export interface ComputeTraceEvent {
  readonly type: 'compute';
  readonly scope: ReactiveScope;
  readonly target: ReadableSignal<unknown>;
  readonly value: unknown;
  readonly changed: boolean;
  readonly durationMs: number;
  readonly version: number;
}

export interface FlushTraceEvent {
  readonly type: 'flush';
  readonly scope: ReactiveScope;
  readonly effectCount: number;
}

export interface InspectorHook {
  onWrite?: (event: WriteTraceEvent) => void;
  onCompute?: (event: ComputeTraceEvent) => void;
  onFlush?: (event: FlushTraceEvent) => void;
  onError?: (error: unknown, source: 'compute' | 'effect' | 'flushHook') => void;
}

class ExternalSourceNode<TView> extends AtomNode<TView> {
  declare _src: ExternalSource<TView>;
  declare _lv: boolean;
  declare _in: boolean;

  constructor(
    scope: ScopeImpl,
    source: ExternalSource<TView>,
    equals: EqualityFn<TView> | undefined,
  ) {
    super(scope, undefined as unknown as TView, {
      equals,
      onWatched: () => {
        if (scope.mode === 'ssr') return undefined;
        let active = true;
        this._lv = true;
        const snap = source.getSnapshot();
        const eq = this._eq;
        if (!this._in || !(eq ? eq(this._val, snap) : Object.is(this._val, snap))) {
          this._in = true;
          this._val = snap;
          this._version++;
        }
        const unsub = source.subscribe((nextView) => {
          if (!active) return;
          const eq2 = this._eq;
          if (this._in && (eq2 ? eq2(this._val, nextView) : Object.is(this._val, nextView))) {
            return;
          }
          this._in = true;
          emitAtom(this, nextView);
        });
        return () => {
          active = false;
          this._lv = false;
          unsub();
        };
      },
    });
    this._src = source;
    this._lv = false;
    this._in = false;
    this.flags = (this.flags & ~F_MUTABLE) | F_EXTERNAL;
  }

  override get(): TView {
    const sc = this._scope;
    if (sc._draft) return sc._draft.readAtom(this);
    if (!this._lv) {
      const snap = runUntracked(sc, () => this._src.getSnapshot());
      const eq = this._eq;
      if (!this._in || !(eq ? eq(this._val, snap) : Object.is(this._val, snap))) {
        this._in = true;
        this._val = snap;
        this._version++;
      }
    }
    if (sc._sub) linkDep(this, sc._sub);
    return this._val;
  }
}

export function fromExternalSource<TView>(
  source: ExternalSource<TView>,
  optionsOrScope?: FromExternalSourceOptions<TView> | ReactiveScope,
): Computed<TView> {
  const isScope = optionsOrScope instanceof ScopeImpl;
  const sc = resolveScope(
    isScope
      ? optionsOrScope
      : (optionsOrScope as FromExternalSourceOptions<TView> | undefined)?.scope,
  );
  const eq = isScope
    ? undefined
    : (optionsOrScope as FromExternalSourceOptions<TView> | undefined)?.equals;
  return new ExternalSourceNode<TView>(sc, source, eq);
}

interface InstHub {
  w: ScopeInstrumentation['onWrite'][];
  sw: ScopeInstrumentation['onStoreWrite'][];
  c: ScopeInstrumentation['onCompute'][];
  f: ScopeInstrumentation['onFlush'][];
  e: ScopeInstrumentation['onError'][];
  inst: ScopeInstrumentation;
}

const _hubs = /* @__PURE__ */ new WeakMap<ScopeImpl, InstHub>();
const _keyCache = /* @__PURE__ */ new WeakMap<object, string>();

function findSignalKey(sc: ScopeImpl, target: object): string | undefined {
  if (target instanceof AtomNode) {
    const extKey = target._ext?.key;
    if (extKey !== undefined) return extKey;
  }
  const keyed = sc._keyed;
  if (keyed === undefined) return undefined;
  const cached = _keyCache.get(target);
  if (cached !== undefined && keyed.get(cached) === target) return cached;
  for (const [k, s] of keyed) {
    if (s === target) {
      _keyCache.set(target, k);
      return k;
    }
  }
  return undefined;
}

function syncHub(sc: ScopeImpl, hub: InstHub): void {
  const inst = hub.inst;
  inst.onWrite =
    hub.w.length > 0
      ? (atom, prevBase, nextBase, prevBaseVer) => {
          const list = hub.w.slice();
          for (let i = 0; i < list.length; i++) list[i]!(atom, prevBase, nextBase, prevBaseVer);
        }
      : undefined;
  inst.onStoreWrite =
    hub.sw.length > 0
      ? (store, prevBase, nextBase) => {
          const list = hub.sw.slice();
          for (let i = 0; i < list.length; i++) list[i]!(store, prevBase, nextBase);
        }
      : undefined;
  inst.onCompute =
    hub.c.length > 0
      ? (comp, changed, durationMs) => {
          const list = hub.c.slice();
          for (let i = 0; i < list.length; i++) list[i]!(comp, changed, durationMs);
        }
      : undefined;
  inst.onFlush =
    hub.f.length > 0
      ? (effectCount) => {
          const list = hub.f.slice();
          for (let i = 0; i < list.length; i++) list[i]!(effectCount);
        }
      : undefined;
  inst.onError =
    hub.e.length > 0
      ? (err, source) => {
          const list = hub.e.slice();
          for (let i = 0; i < list.length; i++) list[i]!(err, source);
        }
      : undefined;

  if (!hub.w.length && !hub.sw.length && !hub.c.length && !hub.f.length && !hub.e.length) {
    _hubs.delete(sc);
    setBaseInstrumentation(sc, undefined);
  } else {
    setBaseInstrumentation(sc, inst);
  }
}

function registerInstrumentation(sc: ScopeImpl, hooks: ScopeInstrumentation): Unsubscribe {
  let hub = _hubs.get(sc);
  if (hub === undefined) {
    hub = { w: [], sw: [], c: [], f: [], e: [], inst: {} };
    _hubs.set(sc, hub);
  }
  if (hooks.onWrite !== undefined) hub.w.push(hooks.onWrite);
  if (hooks.onStoreWrite !== undefined) hub.sw.push(hooks.onStoreWrite);
  if (hooks.onCompute !== undefined) hub.c.push(hooks.onCompute);
  if (hooks.onFlush !== undefined) hub.f.push(hooks.onFlush);
  if (hooks.onError !== undefined) hub.e.push(hooks.onError);
  syncHub(sc, hub);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const cur = _hubs.get(sc);
    if (cur === undefined) return;
    if (hooks.onWrite !== undefined) {
      const i = cur.w.indexOf(hooks.onWrite);
      if (i >= 0) cur.w.splice(i, 1);
    }
    if (hooks.onStoreWrite !== undefined) {
      const i = cur.sw.indexOf(hooks.onStoreWrite);
      if (i >= 0) cur.sw.splice(i, 1);
    }
    if (hooks.onCompute !== undefined) {
      const i = cur.c.indexOf(hooks.onCompute);
      if (i >= 0) cur.c.splice(i, 1);
    }
    if (hooks.onFlush !== undefined) {
      const i = cur.f.indexOf(hooks.onFlush);
      if (i >= 0) cur.f.splice(i, 1);
    }
    if (hooks.onError !== undefined) {
      const i = cur.e.indexOf(hooks.onError);
      if (i >= 0) cur.e.splice(i, 1);
    }
    syncHub(sc, cur);
  };
}

export function attachInspector(scope: ReactiveScope, inspector: InspectorHook): Unsubscribe;
export function attachInspector(inspector: InspectorHook): Unsubscribe;
export function attachInspector(
  scopeOrInspector: ReactiveScope | InspectorHook,
  maybeInspector?: InspectorHook,
): Unsubscribe {
  const isScope = scopeOrInspector instanceof ScopeImpl;
  const sc = isScope ? scopeOrInspector : resolveScope();
  const insp = (isScope ? maybeInspector : scopeOrInspector) as InspectorHook;

  const hooks: ScopeInstrumentation = {};
  if (insp.onWrite !== undefined) {
    const fn = insp.onWrite;
    hooks.onWrite = (atom, prevBase, nextBase, prevBaseVer) => {
      fn({
        type: 'write',
        scope: sc,
        target: atom,
        key: findSignalKey(sc, atom),
        prevValue: prevBase,
        nextValue: nextBase,
        version: prevBaseVer + 1,
      });
    };
  }
  if (insp.onCompute !== undefined) {
    const fn = insp.onCompute;
    hooks.onCompute = (comp: ComputedNode<any>, changed, durationMs) => {
      fn({
        type: 'compute',
        scope: sc,
        target: comp,
        value: comp._val,
        changed,
        durationMs,
        version: comp._version,
      });
    };
  }
  if (insp.onFlush !== undefined) {
    const fn = insp.onFlush;
    hooks.onFlush = (effectCount) => {
      fn({
        type: 'flush',
        scope: sc,
        effectCount,
      });
    };
  }
  if (insp.onError !== undefined) {
    const fn = insp.onError;
    hooks.onError = (err, source) => {
      fn(err, source);
    };
  }
  return registerInstrumentation(sc, hooks);
}

export function createSyncBridge(
  scope: ReactiveScope,
  adapter: SyncAdapter,
  options?: Omit<SyncBridgeOptions, 'scope'>,
): SyncBridgeHandle;
export function createSyncBridge(
  adapter: SyncAdapter,
  options?: SyncBridgeOptions,
): SyncBridgeHandle;
export function createSyncBridge(
  scopeOrAdapter: ReactiveScope | SyncAdapter,
  adapterOrOptions?: SyncAdapter | SyncBridgeOptions,
  maybeOptions?: Omit<SyncBridgeOptions, 'scope'>,
): SyncBridgeHandle {
  const hasScope = scopeOrAdapter instanceof ScopeImpl;
  const adapter = (hasScope ? adapterOrOptions : scopeOrAdapter) as SyncAdapter;
  const opts = (hasScope ? maybeOptions : adapterOrOptions) as SyncBridgeOptions | undefined;
  const sc = resolveScope(hasScope ? scopeOrAdapter : opts?.scope);
  const filter = opts?.filter;

  let txSeq = 0;
  const mkTxId = opts?.createTxId ?? (() => `tx_${++txSeq}`);

  let explicitByKey: Map<string, WritableSignal<any>> | undefined;
  let explicitByAtom: Map<AtomNode<any>, string> | undefined;
  let explicitByStore: Map<DraftStoreTarget<any>, string> | undefined;
  let derivedByRoot: Map<object, { key: string; sig: LiftedWritableSignal<any> }[]> | undefined;
  if (opts?.atoms !== undefined) {
    explicitByKey = new Map();
    explicitByAtom = new Map();
    const keys = Object.keys(opts.atoms);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const sig = opts.atoms[k]!;
      explicitByKey.set(k, sig);
      if (sig instanceof AtomNode) {
        explicitByAtom.set(sig, k);
      } else if (isDraftStoreTarget(sig)) {
        (explicitByStore ??= new Map()).set(sig, k);
      } else {
        const lifted = sig as LiftedWritableSignal<any>;
        if (
          typeof lifted._rootSignal === 'function' &&
          typeof lifted._readFromRoot === 'function'
        ) {
          const rootSig = lifted._rootSignal();
          let list = derivedByRoot?.get(rootSig);
          if (list === undefined) {
            list = [];
            (derivedByRoot ??= new Map()).set(rootSig, list);
          }
          list.push({ key: k, sig: lifted });
        }
      }
    }
  }

  const pending = new Map<string, unknown>();
  let applyingRemote = false;
  let disposed = false;

  const flushPending = (): void => {
    if (disposed || pending.size === 0) return;
    const txId = mkTxId();
    const patches: StatePatch[] = [];
    for (const [key, value] of pending) {
      patches.push({ key, value, origin: 'local', txId });
    }
    pending.clear();
    void adapter.push(patches);
  };

  const enqueueKey = (key: string, value: unknown): void => {
    if (filter !== undefined && !filter(key)) return;
    pending.set(key, value);
    scheduleFlushHook(sc, flushPending);
  };

  const emitDerived = (root: object, prevBase: unknown, nextBase: unknown): void => {
    const list = derivedByRoot?.get(root);
    if (list !== undefined) {
      for (let i = 0; i < list.length; i++) {
        const entry = list[i]!;
        const pv = entry.sig._readFromRoot!(prevBase);
        const nv = entry.sig._readFromRoot!(nextBase);
        if (!Object.is(pv, nv)) enqueueKey(entry.key, nv);
      }
    }
    const keyed = sc._keyed;
    if (keyed !== undefined) {
      for (const [k, sig] of keyed) {
        if (sig instanceof AtomNode || isDraftStoreTarget(sig)) continue;
        if (explicitByKey !== undefined && explicitByKey.has(k)) continue;
        const lifted = sig as LiftedWritableSignal<any>;
        if (
          typeof lifted._rootSignal === 'function' &&
          typeof lifted._readFromRoot === 'function' &&
          lifted._rootSignal() === root
        ) {
          const pv = lifted._readFromRoot(prevBase);
          const nv = lifted._readFromRoot(nextBase);
          if (!Object.is(pv, nv)) enqueueKey(k, nv);
        }
      }
    }
  };

  const unsubInst = registerInstrumentation(sc, {
    onWrite(atom, prevBase, nextBase) {
      if (disposed || applyingRemote) return;
      const key = explicitByAtom?.get(atom) ?? findSignalKey(sc, atom);
      if (key !== undefined) enqueueKey(key, nextBase);
      emitDerived(atom, prevBase, nextBase);
    },
    onStoreWrite(store, prevBase, nextBase) {
      if (disposed || applyingRemote) return;
      const key = explicitByStore?.get(store) ?? findSignalKey(sc, store);
      if (key !== undefined) enqueueKey(key, nextBase);
      emitDerived(store, prevBase, nextBase);
    },
  });

  const unsubRemote = adapter.subscribe((patches) => {
    if (disposed || patches.length === 0) return;
    sc._batchDepth++;
    const prevApplying = applyingRemote;
    applyingRemote = true;
    try {
      for (let i = 0; i < patches.length; i++) {
        const patch = patches[i]!;
        const key = patch.key;
        if (filter !== undefined && !filter(key)) continue;
        const target = explicitByKey?.get(key) ?? sc._keyed?.get(key);
        if (target !== undefined) {
          const hyd = sc._hydrated;
          if (hyd !== undefined && hyd.delete(key) && hyd.size === 0) {
            sc._hydrated = undefined;
          }
          writeSignalBase(sc, target, patch.value);
        } else {
          (sc._hydrated ??= new Map()).set(key, patch.value);
        }
      }
    } finally {
      applyingRemote = prevApplying;
      if (
        !--sc._batchDepth &&
        (sc._qh !== undefined || (sc._flushHooks !== undefined && sc._flushHooks.size > 0))
      ) {
        flushScope(sc);
      }
    }
  });

  return {
    get pendingCount(): number {
      return pending.size;
    },
    flush(): void {
      if (disposed) return;
      sc._flushHooks?.delete(flushPending);
      flushPending();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      pending.clear();
      sc._flushHooks?.delete(flushPending);
      unsubInst();
      unsubRemote();
    },
  };
}
