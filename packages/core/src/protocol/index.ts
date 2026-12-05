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
  dedupeTxIds?: boolean;
  onPushError?: (error: unknown, patches: readonly StatePatch[], retry: () => void) => void;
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

export interface LayerTraceEvent {
  readonly type: 'layer';
  readonly scope: ReactiveScope;
  readonly action: 'update' | 'revert' | 'settle';
  readonly targetCount: number;
}

export interface InspectorHook {
  onWrite?: (event: WriteTraceEvent) => void;
  onCompute?: (event: ComputeTraceEvent) => void;
  onFlush?: (event: FlushTraceEvent) => void;
  onLayerEvent?: (event: LayerTraceEvent) => void;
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
        } catch (err) {
          active = false;
          this._lv = false;
          throw err;
        }
      },
    });
    this._src = source;
    this._lv = false;
    this._in = false;
    this.flags = (this.flags & ~F_MUTABLE) | F_EXTERNAL;
  }

  _sync(snap: TView): void {
    const eq = this._eq;
    if (!this._in || !(eq ? eq(this._val, snap) : Object.is(this._val, snap))) {
      this._in = true;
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

const HOOK_KEYS = [
  'onWrite',
  'onStoreWrite',
  'onCompute',
  'onFlush',
  'onError',
  'onLayerEvent',
] as const;
type HookKey = (typeof HOOK_KEYS)[number];
type AnyFn = (...args: any[]) => void;

interface InstHub {
  h: Record<HookKey, AnyFn[]>;
  inst: ScopeInstrumentation;
}

const _hubs = /* @__PURE__ */ new WeakMap<ScopeImpl, InstHub>();
const _revKeyed = /* @__PURE__ */ new WeakMap<
  Map<string, WritableSignal<any>>,
  { rev: WeakMap<object, string>; size: number }
>();

function findSignalKey(sc: ScopeImpl, target: object): string | undefined {
  if (target instanceof AtomNode && target._ext?.key !== undefined) {
    return target._ext.key;
  }
  const keyed = sc._keyed;
  if (keyed === undefined) return undefined;
  let cache = _revKeyed.get(keyed);
  if (cache === undefined || cache.size !== keyed.size) {
    const rev = new WeakMap<object, string>();
    for (const [k, s] of keyed) rev.set(s, k);
    cache = { rev, size: keyed.size };
    _revKeyed.set(keyed, cache);
  }
  const hit = cache.rev.get(target);
  if (hit !== undefined && keyed.get(hit) === target) return hit;
  return undefined;
}

function syncHub(sc: ScopeImpl, hub: InstHub): void {
  let active = false;
  for (let k = 0; k < HOOK_KEYS.length; k++) {
    const key = HOOK_KEYS[k]!;
    const fns = hub.h[key];
    if (fns.length > 0) {
      active = true;
      (hub.inst as Record<HookKey, AnyFn | undefined>)[key] = (...args: unknown[]) => {
        const list = fns.slice();
        for (let i = 0; i < list.length; i++) list[i]!(...args);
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
  if (hub === undefined) {
    hub = {
      h: {
        onWrite: [],
        onStoreWrite: [],
        onCompute: [],
        onFlush: [],
        onError: [],
        onLayerEvent: [],
      },
      inst: {},
    };
    _hubs.set(sc, hub);
  }
  for (let k = 0; k < HOOK_KEYS.length; k++) {
    const key = HOOK_KEYS[k]!;
    const fn = hooks[key] as AnyFn | undefined;
    if (fn !== undefined) hub.h[key].push(fn);
  }
  syncHub(sc, hub);

  let active = true;
  const detach = (): void => {
    if (!active) return;
    active = false;
    unregScope();
    const cur = _hubs.get(sc);
    if (cur === undefined) return;
    for (let k = 0; k < HOOK_KEYS.length; k++) {
      const key = HOOK_KEYS[k]!;
      const fn = hooks[key] as AnyFn | undefined;
      if (fn !== undefined) {
        const i = cur.h[key].indexOf(fn);
        if (i >= 0) cur.h[key].splice(i, 1);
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
    hooks.onStoreWrite = (store, prevBase, nextBase) => {
      fn({
        type: 'write',
        scope: sc,
        target: store as unknown as ReadableSignal<unknown>,
        key: findSignalKey(sc, store),
        prevValue: prevBase,
        nextValue: nextBase,
        version: store._draftVersion('committed'),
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
  if (insp.onLayerEvent !== undefined) {
    const fn = insp.onLayerEvent;
    hooks.onLayerEvent = (action, targetCount) => {
      fn({
        type: 'layer',
        scope: sc,
        action,
        targetCount,
      });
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
      const dep = resolveDepNode(sig);
      if (dep !== undefined && dep._scope !== sc) {
        throw new Error('[@xwire/core/protocol] Signal belongs to a different scope');
      }
      explicitByKey.set(k, sig);
      if (sig instanceof AtomNode) {
        explicitByAtom.set(sig, k);
      } else if (isDraftStoreTarget(sig)) {
        (explicitByStore ??= new Map()).set(sig, k);
      } else if (isLiftedSignal(sig)) {
        const rootSig = sig._rootSignal();
        let list = derivedByRoot?.get(rootSig);
        if (list === undefined) {
          list = [];
          (derivedByRoot ??= new Map()).set(rootSig, list);
        }
        list.push({ key: k, sig });
      }
    }
  }

  const pending = new Map<string, unknown>();
  const dedupe = opts?.dedupeTxIds !== false;
  const onPushError = opts?.onPushError;
  const sentTxSet = dedupe ? new Set<string>() : undefined;
  const sentTxRing: string[] | undefined = dedupe ? [] : undefined;
  let applyingRemote = false;
  let disposed = false;

  const recordTxId = (txId: string): void => {
    if (sentTxSet === undefined || sentTxRing === undefined) return;
    if (sentTxSet.has(txId)) return;
    sentTxSet.add(txId);
    sentTxRing.push(txId);
    if (sentTxRing.length > 256) {
      const oldest = sentTxRing.shift();
      if (oldest !== undefined) sentTxSet.delete(oldest);
    }
  };

  const reportError = (err: unknown): void => {
    try {
      sc._inst?.onError?.(err, 'flushHook');
    } catch {
      // Keep error reporting isolated if a reporter throws.
    }
  };

  const dispatchPush = (patches: readonly StatePatch[]): void => {
    if (disposed) return;
    const retry = (): void => {
      dispatchPush(patches);
    };
    let res: void | Promise<void>;
    try {
      res = adapter.push(patches);
    } catch (err) {
      if (onPushError !== undefined) {
        onPushError(err, patches, retry);
        reportError(err);
        return;
      }
      throw err;
    }
    if (res !== undefined && typeof (res as PromiseLike<void>).then === 'function') {
      void Promise.resolve(res).catch((err: unknown) => {
        if (onPushError !== undefined) {
          try {
            onPushError(err, patches, retry);
          } catch {
            // Isolate user error handler exceptions.
          }
        }
        reportError(err);
      });
    }
  };

  const flushPending = (): void => {
    if (disposed || pending.size === 0) return;
    const txId = mkTxId();
    recordTxId(txId);
    const patches: StatePatch[] = [];
    for (const [key, value] of pending) {
      patches.push({ key, value, origin: 'local', txId });
    }
    pending.clear();
    dispatchPush(patches);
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
        if (isLiftedSignal(sig) && sig._rootSignal() === root) {
          const nv = sig._readFromRoot(nextBase);
          if (!Object.is(sig._readFromRoot(prevBase), nv)) enqueueKey(k, nv);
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
        if (sentTxSet !== undefined && sentTxSet.has(patch.txId)) continue;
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
      endBatch(sc);
    }
  });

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

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  close(): void;
}

export interface BroadcastAdapterOptions {
  createChannel?: (name: string) => BroadcastChannelLike;
}

export function createBroadcastAdapter(
  channelName: string,
  options?: BroadcastAdapterOptions,
): SyncAdapter {
  const open = (): BroadcastChannelLike | undefined => {
    if (options?.createChannel !== undefined) return options.createChannel(channelName);
    const BC = (globalThis as { BroadcastChannel?: new (n: string) => BroadcastChannelLike })
      .BroadcastChannel;
    return typeof BC === 'function' ? new BC(channelName) : undefined;
  };
  let ch: BroadcastChannelLike | undefined;
  let subs = 0;
  const ensure = (): BroadcastChannelLike | undefined => (ch ??= open());

  return {
    push(patches: readonly StatePatch[]): void {
      ensure()?.postMessage(patches);
    },
    subscribe(onRemote: (patches: readonly StatePatch[]) => void): Unsubscribe {
      const c = ensure();
      if (c === undefined) return () => {};
      subs++;
      const handler = (ev: { data: unknown }): void => {
        if (!Array.isArray(ev.data)) return;
        const out: StatePatch[] = [];
        for (let i = 0; i < ev.data.length; i++) {
          const p = ev.data[i] as Partial<StatePatch> | null;
          if (
            p !== null &&
            typeof p === 'object' &&
            typeof p.key === 'string' &&
            typeof p.txId === 'string'
          ) {
            out.push({ key: p.key, value: p.value, origin: 'remote', txId: p.txId });
          }
        }
        if (out.length > 0) onRemote(out);
      };
      c.addEventListener('message', handler);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        c.removeEventListener('message', handler);
        if (--subs === 0 && ch === c) {
          ch = undefined;
          c.close();
        }
      };
    },
  };
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface StorageEventTargetLike {
  addEventListener(
    type: 'storage',
    listener: (ev: { key?: string | null; newValue?: string | null }) => void,
  ): void;
  removeEventListener(
    type: 'storage',
    listener: (ev: { key?: string | null; newValue?: string | null }) => void,
  ): void;
}

export interface StorageAdapterOptions {
  serialize?: (value: unknown) => string;
  deserialize?: (raw: string) => unknown;
  eventTarget?: StorageEventTargetLike;
  hydrateOnSubscribe?: boolean;
}

function parseStorageEnvelope(
  raw: string,
  deserialize: (s: string) => unknown,
): { txId: string; data: Record<string, unknown> } | undefined {
  try {
    const parsed = deserialize(raw) as { __txId?: unknown; data?: unknown } | null;
    if (parsed !== null && typeof parsed === 'object') {
      if (
        typeof parsed.__txId === 'string' &&
        parsed.data !== null &&
        typeof parsed.data === 'object' &&
        !Array.isArray(parsed.data)
      ) {
        return { txId: parsed.__txId, data: parsed.data as Record<string, unknown> };
      }
      if (!Array.isArray(parsed)) {
        return { txId: 'storage_init', data: parsed };
      }
    }
  } catch {
    // Ignore malformed persisted payloads.
  }
  return undefined;
}

export function createStorageAdapter(
  storage: StorageLike | undefined,
  key: string,
  options?: StorageAdapterOptions,
): SyncAdapter {
  const ser = options?.serialize ?? JSON.stringify;
  const deser = options?.deserialize ?? JSON.parse;
  const hydrate = options?.hydrateOnSubscribe !== false;

  return {
    push(patches: readonly StatePatch[]): void {
      if (storage === undefined || patches.length === 0) return;
      const existing = storage.getItem(key);
      const env = existing !== null ? parseStorageEnvelope(existing, deser) : undefined;
      const data: Record<string, unknown> = env !== undefined ? { ...env.data } : {};
      let txId = patches[0]!.txId;
      for (let i = 0; i < patches.length; i++) {
        const p = patches[i]!;
        data[p.key] = p.value;
        txId = p.txId;
      }
      storage.setItem(key, ser({ __txId: txId, data }));
    },
    subscribe(onRemote: (patches: readonly StatePatch[]) => void): Unsubscribe {
      const emitFromRaw = (raw: string | null | undefined): void => {
        if (raw == null) return;
        const env = parseStorageEnvelope(raw, deser);
        if (env === undefined) return;
        const keys = Object.keys(env.data);
        if (keys.length === 0) return;
        const patches: StatePatch[] = [];
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          patches.push({ key: k, value: env.data[k], origin: 'remote', txId: env.txId });
        }
        onRemote(patches);
      };

      if (hydrate && storage !== undefined) {
        emitFromRaw(storage.getItem(key));
      }

      const maybeTarget = globalThis as {
        addEventListener?: StorageEventTargetLike['addEventListener'];
        removeEventListener?: StorageEventTargetLike['removeEventListener'];
      };
      const target: StorageEventTargetLike | undefined =
        options?.eventTarget ??
        (typeof maybeTarget.addEventListener === 'function' &&
        typeof maybeTarget.removeEventListener === 'function'
          ? (maybeTarget as StorageEventTargetLike)
          : undefined);
      if (target === undefined) return () => {};

      const handler = (ev: { key?: string | null; newValue?: string | null }): void => {
        if (ev.key === key) emitFromRaw(ev.newValue);
      };
      target.addEventListener('storage', handler);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        target.removeEventListener('storage', handler);
      };
    },
  };
}
