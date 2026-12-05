import { F_EXTERNAL, F_MUTABLE } from '../core/flags.ts';
import {
  AtomNode,
  ComputedNode,
  ScopeImpl,
  emitAtom,
  endBatch,
  isDraftStoreTarget,
  isLiftedSignal,
  linkDep,
  registerScopeCleanup,
  resolveDepNode,
  resolveScope,
  runUntracked,
  scheduleFlushHook,
  setBaseInstrumentation,
  writeSignalBase,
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

export {
  dehydrate,
  hydratable,
  hydrate,
  type HydratableOptions,
  type HydratableSignalOptions,
  type HydratedState,
} from './ssr.ts';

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
  onPushError?: (error: unknown, patches: readonly StatePatch[]) => void;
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
        try {
          this._sync(source.getSnapshot());
          const unsub = source.subscribe((nextView) => {
            if (active) this._sync(nextView, true);
          });
          return () => {
            active = this._lv = false;
            unsub();
          };
        } catch (err) {
          active = this._lv = false;
          throw err;
        }
      },
    });
    this._src = source;
    this._lv = false;
    this._in = false;
    this.flags = (this.flags & ~F_MUTABLE) | F_EXTERNAL;
  }

  _sync(snap: TView, emit?: boolean): void {
    const eq = this._eq;
    if (this._in && (eq ? eq(this._val, snap) : Object.is(this._val, snap))) return;
    this._in = true;
    if (emit) emitAtom(this, snap);
    else {
      this._val = snap;
      this._version++;
    }
  }

  override get(): TView {
    const sc = this._scope;
    if (sc._draft) return sc._draft.readAtom(this);
    if (!this._lv) {
      this._sync(runUntracked(sc, () => this._src.getSnapshot()));
    }
    if (sc._sub) linkDep(this, sc._sub);
    return this._val;
  }

  override set(): void {
    throw new TypeError('Read-only');
  }

  override setValue(): void {
    this.set();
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

const HOOK_KEYS = ['onWrite', 'onStoreWrite', 'onCompute', 'onFlush', 'onError'] as const;
type HookKey = (typeof HOOK_KEYS)[number];
type AnyFn = (...args: any[]) => void;

interface InstHub {
  h: Record<HookKey, AnyFn[]>;
  inst: ScopeInstrumentation;
}

const _hubs = /* @__PURE__ */ new WeakMap<ScopeImpl, InstHub>();
const _revKeyed = /* @__PURE__ */ new WeakMap<
  Map<string, WritableSignal<any>>,
  { r: WeakMap<object, string>; s: number }
>();

function findSignalKey(sc: ScopeImpl, target: object): string | undefined {
  if (target instanceof AtomNode && target._ext?.key !== undefined) return target._ext.key;
  const keyed = sc._keyed;
  if (!keyed) return undefined;
  let c = _revKeyed.get(keyed);
  if (!c || c.s !== keyed.size) {
    const r = new WeakMap<object, string>();
    for (const [k, s] of keyed) r.set(s, k);
    _revKeyed.set(keyed, (c = { r, s: keyed.size }));
  }
  const hit = c.r.get(target);
  return hit !== undefined && keyed.get(hit) === target ? hit : undefined;
}

function syncHub(sc: ScopeImpl, hub: InstHub): void {
  let active = false;
  for (const key of HOOK_KEYS) {
    const fns = hub.h[key];
    if (fns.length > 0) {
      active = true;
      (hub.inst as Record<HookKey, AnyFn | undefined>)[key] = (...args: unknown[]) => {
        for (const fn of fns.slice()) fn(...args);
      };
    } else {
      hub.inst[key] = undefined;
    }
  }
  if (!active) {
    _hubs.delete(sc);
    setBaseInstrumentation(sc, undefined);
  } else {
    setBaseInstrumentation(sc, hub.inst);
  }
}

function registerInstrumentation(sc: ScopeImpl, hooks: ScopeInstrumentation): Unsubscribe {
  let hub = _hubs.get(sc);
  if (!hub) {
    const h = {} as Record<HookKey, AnyFn[]>;
    for (const k of HOOK_KEYS) h[k] = [];
    _hubs.set(sc, (hub = { h, inst: {} }));
  }
  for (const key of HOOK_KEYS) {
    const fn = hooks[key] as AnyFn | undefined;
    if (fn) hub.h[key].push(fn);
  }
  syncHub(sc, hub);

  let active = true;
  const detach = (): void => {
    if (!active) return;
    active = false;
    unregScope();
    const cur = _hubs.get(sc);
    if (!cur) return;
    for (const key of HOOK_KEYS) {
      const fn = hooks[key] as AnyFn | undefined;
      if (fn) {
        const fns = cur.h[key];
        const i = fns.indexOf(fn);
        if (i >= 0) fns.splice(i, 1);
      }
    }
    syncHub(sc, cur);
  };
  const unregScope = registerScopeCleanup(sc, detach);
  return detach;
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
  if (insp.onWrite) {
    const fn = insp.onWrite;
    const emit = (t: object, prevValue: unknown, nextValue: unknown, version: number): void =>
      fn({
        type: 'write',
        scope: sc,
        target: t as ReadableSignal<unknown>,
        key: findSignalKey(sc, t),
        prevValue,
        nextValue,
        version,
      });
    hooks.onWrite = (a, p, n, v) => emit(a, p, n, v + 1);
    hooks.onStoreWrite = (s, p, n) => emit(s, p, n, s._draftVersion('committed'));
  }
  if (insp.onCompute) {
    const fn = insp.onCompute;
    hooks.onCompute = (c: ComputedNode<any>, changed, durationMs) =>
      fn({
        type: 'compute',
        scope: sc,
        target: c,
        value: c._val,
        changed,
        durationMs,
        version: c._version,
      });
  }
  if (insp.onFlush) {
    const fn = insp.onFlush;
    hooks.onFlush = (effectCount) => fn({ type: 'flush', scope: sc, effectCount });
  }
  if (insp.onError) hooks.onError = insp.onError;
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
  let explicitByTarget: Map<object, string> | undefined;
  let derivedByRoot: Map<object, { key: string; sig: LiftedWritableSignal<any> }[]> | undefined;
  if (opts?.atoms) {
    explicitByKey = new Map();
    explicitByTarget = new Map();
    for (const [k, sig] of Object.entries(opts.atoms)) {
      const dep = resolveDepNode(sig);
      if (dep && dep._scope !== sc) throw new Error('different scope');
      explicitByKey.set(k, sig);
      if (sig instanceof AtomNode || isDraftStoreTarget(sig)) {
        explicitByTarget.set(sig, k);
      } else if (isLiftedSignal(sig)) {
        const rootSig = sig._rootSignal();
        let list = derivedByRoot?.get(rootSig);
        if (!list) (derivedByRoot ??= new Map()).set(rootSig, (list = []));
        list.push({ key: k, sig });
      }
    }
  }

  const pending = new Map<string, unknown>();
  const sentTxIds = new Set<string>();
  let applyingRemote = false;
  let disposed = false;

  const flushPending = (): void => {
    if (disposed || pending.size === 0) return;
    const txId = mkTxId();
    if (sentTxIds.size > 63) sentTxIds.delete(sentTxIds.values().next().value!);
    sentTxIds.add(txId);
    const patches: StatePatch[] = [];
    for (const [key, value] of pending) patches.push({ key, value, origin: 'local', txId });
    pending.clear();
    const res = adapter.push(patches);
    if (typeof (res as PromiseLike<void> | undefined)?.then === 'function') {
      void Promise.resolve(res).catch((err: unknown) => {
        try {
          if (opts?.onPushError) opts.onPushError(err, patches);
          else sc._inst?.onError?.(err, 'flushHook');
        } catch {
          // Keep async rejection isolated if an error reporter throws.
        }
      });
    }
  };

  const enqueueKey = (key: string, value: unknown): void => {
    if (filter !== undefined && !filter(key)) return;
    pending.set(key, value);
    scheduleFlushHook(sc, flushPending);
  };

  const emitDerived = (root: object, prevBase: unknown, nextBase: unknown): void => {
    const list = derivedByRoot?.get(root);
    if (list) {
      for (const e of list) {
        const nv = e.sig._readFromRoot!(nextBase);
        if (!Object.is(e.sig._readFromRoot!(prevBase), nv)) enqueueKey(e.key, nv);
      }
    }
    if (sc._keyed) {
      for (const [k, sig] of sc._keyed) {
        if (sig instanceof AtomNode || isDraftStoreTarget(sig) || explicitByKey?.has(k)) continue;
        if (isLiftedSignal(sig) && sig._rootSignal() === root) {
          const nv = sig._readFromRoot(nextBase);
          if (!Object.is(sig._readFromRoot(prevBase), nv)) enqueueKey(k, nv);
        }
      }
    }
  };

  const onLocal = (t: object, p: unknown, n: unknown): void => {
    if (disposed || applyingRemote || sc._hydrating) return;
    const key = explicitByTarget?.get(t) ?? findSignalKey(sc, t);
    if (key !== undefined) enqueueKey(key, n);
    emitDerived(t, p, n);
  };
  const unsubInst = registerInstrumentation(sc, { onWrite: onLocal, onStoreWrite: onLocal });

  let unsubRemote: Unsubscribe;
  try {
    unsubRemote = adapter.subscribe((patches) => {
      if (disposed || !patches.length) return;
      sc._batchDepth++;
      const prevApplying = applyingRemote;
      applyingRemote = true;
      try {
        for (const patch of patches) {
          if (sentTxIds.has(patch.txId)) continue;
          const key = patch.key;
          if (filter && !filter(key)) continue;
          const target = explicitByKey?.get(key) ?? sc._keyed?.get(key);
          if (target) {
            const hyd = sc._hydrated;
            if (hyd?.delete(key) && !hyd.size) sc._hydrated = undefined;
            writeSignalBase(sc, target, patch.value);
          } else {
            (sc._hydrated ??= new Map()).set(key, patch.value);
          }
        }
      } finally {
        applyingRemote = prevApplying;
        endBatch(sc);
      }
    });
  } catch (err) {
    unsubInst();
    throw err;
  }

  const disposeBridge = (): void => {
    if (disposed) return;
    disposed = true;
    unregScope();
    pending.clear();
    sc._flushHooks?.delete(flushPending);
    unsubInst();
    unsubRemote();
  };
  const unregScope = registerScopeCleanup(sc, disposeBridge);

  return {
    get pendingCount(): number {
      return pending.size;
    },
    flush(): void {
      if (disposed) return;
      sc._flushHooks?.delete(flushPending);
      flushPending();
    },
    dispose: disposeBridge,
  };
}
