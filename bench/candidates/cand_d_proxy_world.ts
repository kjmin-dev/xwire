import type {
  BenchScope,
  CandidateModule,
  ObjectStoreHandle,
  ReadableSignal,
  WritableSignal,
} from '../contract.ts';

// ============================================================================
// Candidate D: Immutable World + WeakMap-Cached Auto-Tracking Proxy Store
// - Zero-Global Scoped Iterative Push-Pull Engine (Cursor Link Reuse, 0-Alloc)
// - Bug-Free WeakMap-Cached Auto-Tracking Proxy PathTrie ObjectStore
// - Copy-on-Write Draft Isolation (createDraft: get / set / commit / discard)
// - SSR Isolation + Dehydrate / Hydrate + Exception-Safe Flush + Undefined-Safe
// ============================================================================

const F_MUTABLE = 1 << 0;
const F_DERIVED = 1 << 1;
const F_WATCHING = 1 << 2;
const F_FIELD_WATCH = 1 << 3;
const F_DIRTY = 1 << 4;
const F_PENDING = 1 << 5;
const F_RUNNING = 1 << 6;
const F_DISPOSED = 1 << 7;
const F_QUEUED = 1 << 8;
const F_ERROR = 1 << 9;

const NOOP = (): void => {};
const hasOwn = Object.prototype.hasOwnProperty;

/**
 * Only plain objects (Object.prototype or null prototype) and Arrays are wrapped
 * in tracking Proxies. All built-ins (Date, Map, Set, RegExp, TypedArrays,
 * ArrayBuffer, DataView, WeakMap, WeakSet, Promise, Error, class instances)
 * are bypassed directly without TypeError.
 */
function isTrackableObject(val: unknown): val is Record<string | symbol, any> {
  if (typeof val !== 'object' || val === null) return false;
  if (Array.isArray(val)) return true;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function keysChanged(prevObj: Record<string | symbol, any>, nextObj: Record<string | symbol, any>): boolean {
  if (Array.isArray(prevObj) && Array.isArray(nextObj)) {
    return prevObj.length !== nextObj.length;
  }
  const prevKeys = Object.keys(prevObj);
  const nextKeys = Object.keys(nextObj);
  if (prevKeys.length !== nextKeys.length) return true;
  for (let i = 0; i < prevKeys.length; i++) {
    if (!hasOwn.call(nextObj, prevKeys[i]!)) return true;
  }
  return false;
}

// ============================================================================
// Core Reactive Graph Primitives (Monomorphic V8 Shapes)
// ============================================================================

class Link {
  version: number;
  evalEpoch: number;
  dep: ReactiveNode<any>;
  sub: ReactiveNode<any>;
  prevSub: Link | undefined;
  nextSub: Link | undefined;
  prevDep: Link | undefined;
  nextDep: Link | undefined;

  constructor(
    version: number,
    evalEpoch: number,
    dep: ReactiveNode<any>,
    sub: ReactiveNode<any>,
    prevSub: Link | undefined,
    nextSub: Link | undefined,
    prevDep: Link | undefined,
    nextDep: Link | undefined,
  ) {
    this.version = version;
    this.evalEpoch = evalEpoch;
    this.dep = dep;
    this.sub = sub;
    this.prevSub = prevSub;
    this.nextSub = nextSub;
    this.prevDep = prevDep;
    this.nextDep = nextDep;
  }
}

class ReactiveNode<T> {
  flags: number;
  version: number;
  evalEpoch: number;
  value: T;
  compute: ((prev?: T) => T) | undefined;
  equals: (a: T, b: T) => boolean;
  deps: Link | undefined;
  depsTail: Link | undefined;
  subs: Link | undefined;
  subsTail: Link | undefined;
  trieNode: PathTrieNode | undefined;
  target: ReactiveNode<any> | undefined;
  listener: ((val: any) => void) | undefined;

  constructor(
    flags: number,
    version: number,
    value: T,
    compute: ((prev?: T) => T) | undefined,
    equals: (a: T, b: T) => boolean,
  ) {
    this.flags = flags;
    this.version = version;
    this.evalEpoch = 0;
    this.value = value;
    this.compute = compute;
    this.equals = equals;
    this.deps = undefined;
    this.depsTail = undefined;
    this.subs = undefined;
    this.subsTail = undefined;
    this.trieNode = undefined;
    this.target = undefined;
    this.listener = undefined;
  }
}

class AtomSignal<T> implements WritableSignal<T> {
  readonly _scope: ProxyWorldScope;
  readonly _node: ReactiveNode<T>;

  constructor(scope: ProxyWorldScope, node: ReactiveNode<T>) {
    this._scope = scope;
    this._node = node;
  }

  get(): T {
    const scope = this._scope;
    const node = this._node;
    if (scope._activeDraft !== undefined) {
      return scope._readInDraft(node);
    }
    const sub = scope._activeSub;
    if (sub !== undefined) {
      scope._link(node, sub);
    }
    return node.value;
  }

  set(next: T | ((prev: T) => T)): void {
    const scope = this._scope;
    const node = this._node;
    if (typeof next === 'function') {
      const draft = scope._activeDraft;
      const curr =
        draft !== undefined && draft.overrides.has(node)
          ? (draft.overrides.get(node) as T)
          : node.value;
      scope._write(node, (next as (prev: T) => T)(curr));
    } else {
      scope._write(node, next);
    }
  }
}

class ComputedSignal<T> implements ReadableSignal<T> {
  readonly _scope: ProxyWorldScope;
  readonly _node: ReactiveNode<T>;

  constructor(scope: ProxyWorldScope, node: ReactiveNode<T>) {
    this._scope = scope;
    this._node = node;
  }

  get(): T {
    const scope = this._scope;
    const node = this._node;
    if (scope._activeDraft !== undefined) {
      return scope._readInDraft(node);
    }
    if ((node.flags & (F_DIRTY | F_PENDING | F_RUNNING)) !== 0) {
      scope._syncDerived(node);
    }
    const sub = scope._activeSub;
    if (sub !== undefined) {
      scope._link(node, sub);
    }
    return node.value;
  }
}

// ============================================================================
// Immutable World Snapshot Draft (Copy-on-Write Isolation)
// ============================================================================

class DraftCacheEntry {
  draftVersion: number;
  worldEpoch: number;
  value: any;

  constructor(draftVersion: number, worldEpoch: number, value: any) {
    this.draftVersion = draftVersion;
    this.worldEpoch = worldEpoch;
    this.value = value;
  }
}

class DraftState {
  readonly overrides: Map<ReactiveNode<any>, any>;
  readonly derivedCache: Map<ReactiveNode<any>, DraftCacheEntry>;
  draftVersion: number;
  closed: boolean;

  constructor() {
    this.overrides = new Map();
    this.derivedCache = new Map();
    this.draftVersion = 1;
    this.closed = false;
  }
}

class DraftHandle {
  readonly _scope: ProxyWorldScope;
  readonly _state: DraftState;

  constructor(scope: ProxyWorldScope) {
    this._scope = scope;
    this._state = new DraftState();
  }

  get<T>(sig: ReadableSignal<T>): T {
    const state = this._state;
    if (state.closed) {
      throw new Error('[cand-d-proxy] Cannot read from a closed draft.');
    }
    const scope = this._scope;
    const prevDraft = scope._activeDraft;
    scope._activeDraft = state;
    try {
      const node = (sig as AtomSignal<T> | ComputedSignal<T>)._node;
      if (node !== undefined) {
        return scope._readInDraft(node);
      }
      return sig.get();
    } finally {
      scope._activeDraft = prevDraft;
    }
  }

  set<T>(sig: WritableSignal<T>, next: T | ((prev: T) => T)): void {
    const state = this._state;
    if (state.closed) {
      throw new Error('[cand-d-proxy] Cannot write to a closed draft.');
    }
    const node = (sig as AtomSignal<T>)._node;
    if (node === undefined) {
      const scope = this._scope;
      const prevDraft = scope._activeDraft;
      scope._activeDraft = state;
      try {
        sig.set(next);
      } finally {
        scope._activeDraft = prevDraft;
      }
      return;
    }
    const curr = state.overrides.has(node)
      ? (state.overrides.get(node) as T)
      : node.value;
    const resolved =
      typeof next === 'function' ? (next as (prev: T) => T)(curr) : next;
    if (!node.equals(curr, resolved)) {
      state.overrides.set(node, resolved);
      state.draftVersion++;
    }
  }

  commit(_options?: { verifyReads?: boolean }): void {
    const state = this._state;
    if (state.closed) {
      throw new Error('[cand-d-proxy] Cannot commit a closed draft.');
    }
    state.closed = true;
    const overrides = state.overrides;
    if (overrides.size === 0) {
      state.derivedCache.clear();
      return;
    }
    const scope = this._scope;
    const prevDraft = scope._activeDraft;
    scope._activeDraft = undefined;
    scope._beginBatch();
    try {
      for (const [node, val] of overrides) {
        scope._writeCommitted(node, val);
      }
    } finally {
      overrides.clear();
      state.derivedCache.clear();
      scope._activeDraft = prevDraft;
      scope._endBatch();
    }
  }

  discard(): void {
    const state = this._state;
    state.closed = true;
    state.overrides.clear();
    state.derivedCache.clear();
  }
}

// ============================================================================
// WeakMap-Cached Auto-Tracking Proxy PathTrie ObjectStore
// ============================================================================

class ProxyMeta {
  readonly raw: Record<string | symbol, any>;
  readonly node: PathTrieNode;

  constructor(raw: Record<string | symbol, any>, node: PathTrieNode) {
    this.raw = raw;
    this.node = node;
  }
}

/**
 * Maps any created tracking Proxy back to its original raw object & PathTrieNode.
 * Pure identity lookup (no cross-scope mutable state, GC-safe via WeakMap).
 */
const proxyMetaMap = new WeakMap<object, ProxyMeta>();

/**
 * Lazy PathTrieNode that also serves directly as the ProxyHandler on its
 * prototype: ZERO per-node closure allocations, ZERO child Map allocated until
 * a child path is actually subscribed, and lazy WeakMap Proxy cache per node.
 */
class PathTrieNode {
  readonly store: ProxyObjectStore<any>;
  parent: PathTrieNode | undefined;
  readonly key: string | symbol | undefined;
  children: Map<string | symbol, PathTrieNode> | undefined;
  readonly signal: ReactiveNode<number>;
  keysSignal: ReactiveNode<number> | undefined;
  proxyCache: WeakMap<object, object> | undefined;
  traversedEpoch: number;
  pushedEpoch: number;

  constructor(
    store: ProxyObjectStore<any>,
    parent: PathTrieNode | undefined,
    key: string | symbol | undefined,
  ) {
    this.store = store;
    this.parent = parent;
    this.key = key;
    this.children = undefined;
    const sig = new ReactiveNode<number>(F_MUTABLE, 1, 0, undefined, Object.is);
    sig.trieNode = this;
    this.signal = sig;
    this.keysSignal = undefined;
    this.proxyCache = undefined;
    this.traversedEpoch = 0;
    this.pushedEpoch = 0;
  }

  getChild(prop: string | symbol): PathTrieNode {
    let children = this.children;
    if (children === undefined) {
      children = new Map();
      this.children = children;
    }
    let child = children.get(prop);
    if (child === undefined) {
      child = new PathTrieNode(this.store, this, prop);
      children.set(prop, child);
    }
    return child;
  }

  getKeysSignal(): ReactiveNode<number> {
    let sig = this.keysSignal;
    if (sig === undefined) {
      sig = new ReactiveNode<number>(F_MUTABLE, 1, 0, undefined, Object.is);
      sig.trieNode = this;
      this.keysSignal = sig;
    }
    return sig;
  }

  hasActiveSubscriptions(): boolean {
    return (
      this.signal.subs !== undefined ||
      (this.keysSignal !== undefined && this.keysSignal.subs !== undefined) ||
      (this.children !== undefined && this.children.size > 0)
    );
  }

  pruneIfEmpty(): void {
    let node: PathTrieNode | undefined = this;
    while (node !== undefined && node.parent !== undefined) {
      if (
        node.signal.subs !== undefined ||
        (node.keysSignal !== undefined && node.keysSignal.subs !== undefined) ||
        (node.children !== undefined && node.children.size > 0)
      ) {
        break;
      }
      const parent: PathTrieNode = node.parent;
      const children = parent.children;
      if (children !== undefined) {
        children.delete(node.key!);
        if (children.size === 0) {
          parent.children = undefined;
        }
      }
      node.parent = undefined;
      node = parent;
    }
  }

  // ---- ProxyHandler Traps (Prototype Methods — Zero Per-Node Closures) ----

  get(target: Record<string | symbol, any>, prop: string | symbol, receiver: any): any {
    const val = Reflect.get(target, prop, receiver);
    const store = this.store;
    const evalId = store._evalId;
    if (evalId === 0) return val;

    const scope = store._scope;
    const activeSub = scope._activeSub;
    if (activeSub === undefined) return val;

    // Do not pollute PathTrie with prototype methods (e.g. Array.prototype.map)
    // or non-own symbols (e.g. Symbol.iterator, Symbol.toPrimitive).
    if (
      (typeof val === 'function' || typeof prop === 'symbol') &&
      !hasOwn.call(target, prop)
    ) {
      return val;
    }

    this.traversedEpoch = evalId;
    const child = this.getChild(prop);

    if (isTrackableObject(val)) {
      if (child.pushedEpoch !== evalId) {
        child.pushedEpoch = evalId;
        store._touchedObjects.push(child);
      }
      return store._getProxy(val, child);
    }

    // Leaf value (primitive, null, undefined, Date, Map, Set, RegExp, TypedArray, etc.)
    scope._link(child.signal, activeSub);
    return val;
  }

  has(target: Record<string | symbol, any>, prop: string | symbol): boolean {
    const store = this.store;
    const evalId = store._evalId;
    if (evalId !== 0) {
      const scope = store._scope;
      const activeSub = scope._activeSub;
      if (activeSub !== undefined) {
        this.traversedEpoch = evalId;
        scope._link(this.getKeysSignal(), activeSub);
      }
    }
    return prop in target;
  }

  ownKeys(target: Record<string | symbol, any>): ArrayLike<string | symbol> {
    const store = this.store;
    const evalId = store._evalId;
    if (evalId !== 0) {
      const scope = store._scope;
      const activeSub = scope._activeSub;
      if (activeSub !== undefined) {
        this.traversedEpoch = evalId;
        scope._link(this.getKeysSignal(), activeSub);
      }
    }
    return Reflect.ownKeys(target);
  }
}

class ProxyObjectStore<T extends Record<string, any>> implements ObjectStoreHandle<T> {
  readonly _scope: ProxyWorldScope;
  _state: T;
  readonly _root: PathTrieNode;
  _rootProxy: any;

  // Selector auto-tracking evaluation state (re-entrant safe via saved stack bases)
  _evalCounter: number;
  _evalId: number;
  readonly _touchedObjects: PathTrieNode[];

  // Reusable iterative diff stacks (steady-state 0-alloc)
  readonly _diffNodes: PathTrieNode[];
  readonly _diffPrev: any[];
  readonly _diffNext: any[];
  readonly _forceStack: PathTrieNode[];

  constructor(scope: ProxyWorldScope, initial: T) {
    this._scope = scope;
    this._state = initial;
    this._root = new PathTrieNode(this, undefined, undefined);
    this._rootProxy = undefined;
    this._evalCounter = 0;
    this._evalId = 0;
    this._touchedObjects = [];
    this._diffNodes = [];
    this._diffPrev = [];
    this._diffNext = [];
    this._forceStack = [];
  }

  get(): T {
    const scope = this._scope;
    const sub = scope._activeSub;
    if (sub !== undefined) {
      scope._link(this._root.signal, sub);
    }
    return this._state;
  }

  set(updater: (prev: T) => T): void {
    const prev = this._state;
    const next = updater(prev);
    if (Object.is(prev, next)) return;
    this._state = next;
    this._rootProxy = undefined;

    const root = this._root;
    if (!root.hasActiveSubscriptions()) return;

    const scope = this._scope;
    scope._beginBatch();
    try {
      this._diffAndNotify(root, prev, next);
    } finally {
      scope._endBatch();
    }
  }

  setKey<K extends keyof T>(key: K, value: T[K]): void {
    const prev = this._state;
    const prevVal = prev[key];
    const hadKey = hasOwn.call(prev, key);
    if (hadKey && Object.is(prevVal, value)) return;

    const next = Array.isArray(prev)
      ? (prev.slice() as unknown as T)
      : ({ ...prev } as T);
    next[key] = value;
    this._state = next;
    this._rootProxy = undefined;

    const root = this._root;
    const rootHasSub = root.signal.subs !== undefined;
    const keysHasSub =
      !hadKey && root.keysSignal !== undefined && root.keysSignal.subs !== undefined;
    const children = root.children;
    const child = children !== undefined ? children.get(key as string | symbol) : undefined;

    if (!rootHasSub && !keysHasSub && child === undefined) return;

    const scope = this._scope;
    scope._beginBatch();
    try {
      if (rootHasSub) {
        scope._bumpSignal(root.signal);
      }
      if (keysHasSub) {
        scope._bumpSignal(root.keysSignal!);
      }
      if (child !== undefined) {
        if (child.children === undefined && child.keysSignal === undefined) {
          // O(1) direct leaf path notify!
          if (child.signal.subs !== undefined) {
            scope._bumpSignal(child.signal);
          }
        } else {
          // Only diff the single updated key's subscribed subtree
          this._diffAndNotify(child, prevVal, value);
        }
      }
    } finally {
      scope._endBatch();
    }
  }

  subscribeField<R>(selector: (s: T) => R, listener: (val: R) => void): () => void {
    const scope = this._scope;
    if (scope._isSSR) return NOOP;

    const watcher = new ReactiveNode<R>(
      F_WATCHING | F_FIELD_WATCH,
      0,
      undefined as unknown as R,
      selector as unknown as (prev?: R) => R,
      Object.is,
    );
    watcher.trieNode = this._root;
    watcher.listener = listener;

    this._evaluateFieldWatcher(watcher, true);

    return () => {
      scope._disposeWatcher(watcher);
    };
  }

  _getProxy(targetObj: Record<string | symbol, any>, trieNode: PathTrieNode): any {
    let cache = trieNode.proxyCache;
    if (cache === undefined) {
      cache = new WeakMap();
      trieNode.proxyCache = cache;
    }
    let proxy = cache.get(targetObj);
    if (proxy === undefined) {
      // Guard against ES Proxy invariant TypeError on frozen objects
      const proxyTarget = Object.isFrozen(targetObj)
        ? Array.isArray(targetObj)
          ? targetObj.slice()
          : Object.assign(Object.create(Object.getPrototypeOf(targetObj)), targetObj)
        : targetObj;
      const created: object = new Proxy(proxyTarget, trieNode);
      proxy = created;
      cache.set(targetObj, created);
      proxyMetaMap.set(created, new ProxyMeta(targetObj, trieNode));
    }
    return proxy;
  }

  _evaluateFieldWatcher(watcher: ReactiveNode<any>, isInitial: boolean): void {
    const scope = this._scope;
    const prevSub = scope._activeSub;
    const prevEvalId = this._evalId;
    const touched = this._touchedObjects;
    const prevTouchedBase = touched.length;

    const evalId = ++this._evalCounter;
    this._evalId = evalId;
    scope._activeSub = watcher;
    watcher.evalEpoch++;
    watcher.depsTail = undefined;

    let rawResult: any;
    let succeeded = false;
    try {
      let rootArg = this._rootProxy;
      if (rootArg === undefined) {
        const state = this._state;
        rootArg = isTrackableObject(state)
          ? this._getProxy(state, this._root)
          : state;
        this._rootProxy = rootArg;
      }
      const rawOrProxy = (watcher.compute as (s: any) => any)(rootArg);

      // Subscribe to any object proxies that were read as values (never traversed into)
      for (let i = prevTouchedBase; i < touched.length; i++) {
        const node = touched[i]!;
        if (node.traversedEpoch !== evalId) {
          scope._link(node.signal, watcher);
        }
      }

      // Unwrap returned Proxy (and ensure subscription to the returned object node)
      if (typeof rawOrProxy === 'object' && rawOrProxy !== null) {
        const meta = proxyMetaMap.get(rawOrProxy);
        if (meta !== undefined) {
          scope._link(meta.node.signal, watcher);
          rawResult = meta.raw;
        } else if (
          Array.isArray(rawOrProxy) &&
          touched.length > prevTouchedBase &&
          !Object.isFrozen(rawOrProxy)
        ) {
          for (let i = 0; i < rawOrProxy.length; i++) {
            const el = rawOrProxy[i];
            if (typeof el === 'object' && el !== null) {
              const elMeta = proxyMetaMap.get(el);
              if (elMeta !== undefined) {
                scope._link(elMeta.node.signal, watcher);
                rawOrProxy[i] = elMeta.raw;
              }
            }
          }
          rawResult = rawOrProxy;
        } else {
          rawResult = rawOrProxy;
        }
      } else {
        rawResult = rawOrProxy;
      }
      succeeded = true;
    } finally {
      touched.length = prevTouchedBase;
      this._evalId = prevEvalId;
      scope._activeSub = prevSub;
      scope._endTracking(watcher);
    }

    if (succeeded) {
      if (isInitial) {
        watcher.value = rawResult;
      } else if (!Object.is(watcher.value, rawResult)) {
        watcher.value = rawResult;
        const savedSub = scope._activeSub;
        scope._activeSub = undefined;
        try {
          watcher.listener!(rawResult);
        } finally {
          scope._activeSub = savedSub;
        }
      }
    }
  }

  /**
   * Iterative, subtree-pruned diff restricted strictly to currently-subscribed
   * PathTrie branches. Skips unchanged subtrees in O(1) via Object.is.
   */
  _diffAndNotify(startNode: PathTrieNode, startPrev: any, startNext: any): void {
    const scope = this._scope;
    const nodes = this._diffNodes;
    const prevs = this._diffPrev;
    const nexts = this._diffNext;
    const base = nodes.length;

    nodes.push(startNode);
    prevs.push(startPrev);
    nexts.push(startNext);

    try {
      while (nodes.length > base) {
        const node = nodes.pop()!;
        const prevVal = prevs.pop();
        const nextVal = nexts.pop();

        // Structural sharing prune: identical references skip entire subtree in O(1)
        if (Object.is(prevVal, nextVal)) continue;

        if (node.signal.subs !== undefined) {
          scope._bumpSignal(node.signal);
        }

        const prevIsObj = prevVal !== null && typeof prevVal === 'object';
        const nextIsObj = nextVal !== null && typeof nextVal === 'object';

        if (node.keysSignal !== undefined && node.keysSignal.subs !== undefined) {
          if (!prevIsObj || !nextIsObj || keysChanged(prevVal, nextVal)) {
            scope._bumpSignal(node.keysSignal);
          }
        }

        const children = node.children;
        if (children === undefined) continue;

        if (prevIsObj && nextIsObj) {
          for (const [key, child] of children) {
            const cPrev = prevVal[key];
            const cNext = nextVal[key];
            if (Object.is(cPrev, cNext)) continue;

            // Leaf fast-path: avoid stack push/pop for leaf trie nodes
            if (child.children === undefined && child.keysSignal === undefined) {
              if (child.signal.subs !== undefined) {
                scope._bumpSignal(child.signal);
              }
            } else {
              nodes.push(child);
              prevs.push(cPrev);
              nexts.push(cNext);
            }
          }
        } else {
          // Container collapsed (object -> primitive/null) or appeared (null -> object):
          // force-notify subscribed descendants so null-guarded selectors re-evaluate.
          this._forceNotifyChildren(children);
        }
      }
    } finally {
      nodes.length = base;
      prevs.length = base;
      nexts.length = base;
    }
  }

  _forceNotifyChildren(rootChildren: Map<string | symbol, PathTrieNode>): void {
    const scope = this._scope;
    const stack = this._forceStack;
    const base = stack.length;

    for (const child of rootChildren.values()) {
      stack.push(child);
    }

    try {
      while (stack.length > base) {
        const node = stack.pop()!;
        if (node.signal.subs !== undefined) {
          scope._bumpSignal(node.signal);
        }
        if (node.keysSignal !== undefined && node.keysSignal.subs !== undefined) {
          scope._bumpSignal(node.keysSignal);
        }
        const children = node.children;
        if (children !== undefined) {
          for (const child of children.values()) {
            stack.push(child);
          }
        }
      }
    } finally {
      stack.length = base;
    }
  }
}

// ============================================================================
// Scoped Iterative Push-Pull Reactive Engine
// ============================================================================

class ProxyWorldScope implements BenchScope {
  readonly _isSSR: boolean;
  _activeSub: ReactiveNode<any> | undefined;
  _activeDraft: DraftState | undefined;
  _batchDepth: number;
  _isFlushing: boolean;
  _writeEpoch: number;

  readonly _syncQueue: ReactiveNode<any>[];
  readonly _propNodes: ReactiveNode<any>[];
  readonly _propFlags: number[];
  readonly _checkStack: Link[];
  readonly _unwatchedStack: ReactiveNode<any>[];
  readonly _hydratables: Map<string, ReactiveNode<any>>;

  constructor(mode: 'client' | 'ssr') {
    this._isSSR = mode === 'ssr';
    this._activeSub = undefined;
    this._activeDraft = undefined;
    this._batchDepth = 0;
    this._isFlushing = false;
    this._writeEpoch = 1;

    this._syncQueue = [];
    this._propNodes = [];
    this._propFlags = [];
    this._checkStack = [];
    this._unwatchedStack = [];
    this._hydratables = new Map();
  }

  // ---- Public BenchScope API ----

  atom<T>(
    initial: T,
    options?: { equals?: (a: T, b: T) => boolean; key?: string },
  ): WritableSignal<T> {
    const equals = options?.equals ?? Object.is;
    const node = new ReactiveNode<T>(F_MUTABLE, 1, initial, undefined, equals);
    if (options?.key !== undefined) {
      this._hydratables.set(options.key, node);
    }
    return new AtomSignal<T>(this, node);
  }

  computed<T>(
    fn: (prev?: T) => T,
    options?: { equals?: (a: T, b: T) => boolean },
  ): ReadableSignal<T> {
    const equals = options?.equals ?? Object.is;
    const node = new ReactiveNode<T>(
      F_DERIVED | F_DIRTY,
      0,
      undefined as unknown as T,
      fn,
      equals,
    );
    return new ComputedSignal<T>(this, node);
  }

  subscribe<T>(sig: ReadableSignal<T>, listener: (val: T) => void): () => void {
    if (this._isSSR) return NOOP;

    const sigNode = (sig as AtomSignal<T> | ComputedSignal<T>)._node;
    if (sigNode !== undefined) {
      const watcher = new ReactiveNode<T>(
        F_WATCHING,
        0,
        undefined as unknown as T,
        undefined,
        Object.is,
      );
      watcher.target = sigNode;
      watcher.listener = listener;

      // Evaluate target if dirty/pending and attach single link (initial listener NOT called)
      if ((sigNode.flags & F_DERIVED) !== 0) {
        if ((sigNode.flags & (F_DIRTY | F_PENDING | F_RUNNING)) !== 0) {
          this._syncDerived(sigNode);
        }
      }
      watcher.evalEpoch = 1;
      watcher.value = sigNode.value;
      this._link(sigNode, watcher);

      return () => {
        this._disposeWatcher(watcher);
      };
    }

    // Fallback for custom ReadableSignal implementations
    const watcher = new ReactiveNode<T>(
      F_WATCHING,
      0,
      undefined as unknown as T,
      () => sig.get(),
      Object.is,
    );
    watcher.listener = listener;
    const prevSub = this._activeSub;
    this._activeSub = watcher;
    watcher.evalEpoch = 1;
    watcher.depsTail = undefined;
    try {
      watcher.value = sig.get();
    } finally {
      this._activeSub = prevSub;
      this._endTracking(watcher);
    }
    return () => {
      this._disposeWatcher(watcher);
    };
  }

  batch<R>(fn: () => R): R {
    this._batchDepth++;
    try {
      return fn();
    } finally {
      if (--this._batchDepth === 0 && this._syncQueue.length > 0) {
        this._flushSyncQueue();
      }
    }
  }

  createObjectStore<T extends Record<string, any>>(initial: T): ObjectStoreHandle<T> {
    return new ProxyObjectStore<T>(this, initial);
  }

  createDraft(): DraftHandle {
    return new DraftHandle(this);
  }

  dehydrate(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, node] of this._hydratables) {
      out[key] = node.value;
    }
    return out;
  }

  hydrate(data: Record<string, unknown>): void {
    const keys = Object.keys(data);
    if (keys.length === 0) return;
    this._beginBatch();
    try {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        const node = this._hydratables.get(key);
        if (node !== undefined) {
          this._writeCommitted(node, data[key]);
        }
      }
    } finally {
      this._endBatch();
    }
  }

  // ---- Internal Core Engine Operations ----

  _beginBatch(): void {
    this._batchDepth++;
  }

  _endBatch(): void {
    if (--this._batchDepth === 0 && this._syncQueue.length > 0) {
      this._flushSyncQueue();
    }
  }

  _readInDraft<T>(node: ReactiveNode<T>): T {
    const draft = this._activeDraft!;
    if ((node.flags & F_MUTABLE) !== 0) {
      return draft.overrides.has(node)
        ? (draft.overrides.get(node) as T)
        : node.value;
    }
    if ((node.flags & F_RUNNING) !== 0) {
      throw new Error('[cand-d-proxy] Circular dependency detected in derived signal.');
    }
    const cached = draft.derivedCache.get(node);
    if (
      cached !== undefined &&
      cached.draftVersion === draft.draftVersion &&
      cached.worldEpoch === this._writeEpoch
    ) {
      return cached.value as T;
    }

    const prevSub = this._activeSub;
    this._activeSub = undefined; // Never attach links to committed graph during draft read
    node.flags |= F_RUNNING;
    try {
      const val = node.compute!(cached !== undefined ? cached.value : node.value);
      if (cached !== undefined) {
        cached.draftVersion = draft.draftVersion;
        cached.worldEpoch = this._writeEpoch;
        cached.value = val;
      } else {
        draft.derivedCache.set(
          node,
          new DraftCacheEntry(draft.draftVersion, this._writeEpoch, val),
        );
      }
      return val;
    } finally {
      node.flags &= ~F_RUNNING;
      this._activeSub = prevSub;
    }
  }

  _write<T>(node: ReactiveNode<T>, next: T): void {
    const draft = this._activeDraft;
    if (draft !== undefined) {
      const curr = draft.overrides.has(node)
        ? (draft.overrides.get(node) as T)
        : node.value;
      if (!node.equals(curr, next)) {
        draft.overrides.set(node, next);
        draft.draftVersion++;
      }
      return;
    }
    this._writeCommitted(node, next);
  }

  _writeCommitted<T>(node: ReactiveNode<T>, next: T): void {
    if (node.equals(node.value, next)) return;
    node.value = next;
    node.version++;
    this._writeEpoch++;
    if (node.subs !== undefined) {
      this._propagate(node);
      if (this._batchDepth === 0 && this._syncQueue.length > 0) {
        this._flushSyncQueue();
      }
    }
  }

  /**
   * Fast version bump for PathTrieNode reactive signals whose change was already
   * verified via Object.is in ProxyObjectStore.
   */
  _bumpSignal(node: ReactiveNode<number>): void {
    node.version++;
    this._writeEpoch++;
    if (node.subs !== undefined) {
      this._propagate(node);
    }
  }

  _syncDerived<T>(node: ReactiveNode<T>): void {
    const flags = node.flags;
    if ((flags & F_RUNNING) !== 0) {
      throw new Error('[cand-d-proxy] Circular dependency detected in derived signal.');
    }
    if ((flags & F_DIRTY) !== 0) {
      this._updateDerived(node);
    } else if ((flags & F_PENDING) !== 0) {
      if (this._checkDirty(node)) {
        this._updateDerived(node);
      } else {
        node.flags &= ~F_PENDING;
      }
    }
  }

  /**
   * Cursor-Based Link Reuse with O(1) Fast Paths & Lockstep Dedup/Swap:
   * - Consecutive duplicate read: O(1)
   * - Same-order re-evaluation (99% steady state): O(1), 0-Alloc, 0-Unlink
   * - Out-of-order / duplicate reads: bidirectional lockstep scan in
   *   O(min(|dep.subs|, |sub.deps|)) with existing Link reuse
   */
  _link(dep: ReactiveNode<any>, sub: ReactiveNode<any>): void {
    const prevDep = sub.depsTail;

    // Fast-path 1: consecutive duplicate read
    if (prevDep !== undefined && prevDep.dep === dep) {
      prevDep.version = dep.version;
      return;
    }

    // Fast-path 2: identical dependency order as previous run (99% steady-state hit)
    const nextDep = prevDep !== undefined ? prevDep.nextDep : sub.deps;
    const subEpoch = sub.evalEpoch;
    if (nextDep !== undefined && nextDep.dep === dep) {
      nextDep.version = dep.version;
      nextDep.evalEpoch = subEpoch;
      sub.depsTail = nextDep;
      return;
    }

    // Fast-path 3: dep has no subscribers yet -> cannot already be linked to sub
    if (dep.subs !== undefined) {
      // Lockstep bidirectional search: finishes in O(min(|dep.subs|, |sub.deps|))
      let sLink: Link | undefined = dep.subsTail;
      let dPrev: Link | undefined = prevDep !== undefined ? prevDep.prevDep : undefined;
      let dNext: Link | undefined = nextDep !== undefined ? nextDep.nextDep : undefined;

      while (sLink !== undefined && (dPrev !== undefined || dNext !== undefined)) {
        if (sLink.sub === sub) {
          if (sLink.evalEpoch === subEpoch) {
            // Already linked earlier in this evaluation (duplicate read)
            sLink.version = dep.version;
            return;
          }
          // Existing stale link -> reuse by moving right after prevDep
          this._moveLinkAfterPrev(sLink, dep, sub, prevDep, nextDep, subEpoch);
          return;
        }
        if (dPrev !== undefined) {
          if (dPrev.dep === dep) {
            dPrev.version = dep.version;
            return;
          }
          dPrev = dPrev.prevDep;
        }
        if (dNext !== undefined) {
          if (dNext.dep === dep) {
            this._moveLinkAfterPrev(dNext, dep, sub, prevDep, nextDep, subEpoch);
            return;
          }
          dNext = dNext.nextDep;
        }
        sLink = sLink.prevSub;
      }
    }

    // Allocate new bidirectional Link
    const newLink = new Link(
      dep.version,
      subEpoch,
      dep,
      sub,
      dep.subsTail,
      undefined,
      prevDep,
      nextDep,
    );

    if (prevDep !== undefined) prevDep.nextDep = newLink;
    else sub.deps = newLink;
    if (nextDep !== undefined) nextDep.prevDep = newLink;
    sub.depsTail = newLink;

    if (dep.subsTail !== undefined) dep.subsTail.nextSub = newLink;
    else dep.subs = newLink;
    dep.subsTail = newLink;
  }

  _moveLinkAfterPrev(
    reuse: Link,
    dep: ReactiveNode<any>,
    sub: ReactiveNode<any>,
    prevDep: Link | undefined,
    nextDep: Link | undefined,
    subEpoch: number,
  ): void {
    if (reuse.prevDep !== undefined) reuse.prevDep.nextDep = reuse.nextDep;
    if (reuse.nextDep !== undefined) reuse.nextDep.prevDep = reuse.prevDep;

    reuse.prevDep = prevDep;
    reuse.nextDep = nextDep;
    if (prevDep !== undefined) prevDep.nextDep = reuse;
    else sub.deps = reuse;
    if (nextDep !== undefined) nextDep.prevDep = reuse;

    reuse.version = dep.version;
    reuse.evalEpoch = subEpoch;
    sub.depsTail = reuse;
  }

  /**
   * Post-Compute Stale Pruning with Iterative Unwatched Cascade:
   * Only unlinks dependencies genuinely dropped after evaluation completes,
   * eliminating PathTrie and computed thrashing on updates.
   */
  _endTracking(sub: ReactiveNode<any>): void {
    const tail = sub.depsTail;
    let stale = tail !== undefined ? tail.nextDep : sub.deps;
    if (stale === undefined) return;

    if (tail !== undefined) {
      tail.nextDep = undefined;
    } else {
      sub.deps = undefined;
    }

    const unwatchedStack = this._unwatchedStack;
    const base = unwatchedStack.length;

    while (true) {
      while (stale !== undefined) {
        const next = stale.nextDep;
        const dep = stale.dep;
        const prevSub = stale.prevSub;
        const nextSub = stale.nextSub;

        if (prevSub !== undefined) prevSub.nextSub = nextSub;
        else dep.subs = nextSub;
        if (nextSub !== undefined) nextSub.prevSub = prevSub;
        else dep.subsTail = prevSub;

        stale.prevDep = undefined;
        stale.nextDep = undefined;
        stale.prevSub = undefined;
        stale.nextSub = undefined;

        if (dep.subs === undefined) {
          if (dep.trieNode !== undefined) {
            dep.trieNode.pruneIfEmpty();
          } else if (
            (dep.flags & (F_DERIVED | F_RUNNING)) === F_DERIVED &&
            dep.deps !== undefined
          ) {
            dep.flags = (dep.flags & ~F_PENDING) | F_DIRTY;
            dep.depsTail = undefined;
            unwatchedStack.push(dep);
          }
        }
        stale = next;
      }

      if (unwatchedStack.length === base) break;
      const unwatched = unwatchedStack.pop()!;
      stale = unwatched.deps;
      unwatched.deps = undefined;
    }
  }

  _disposeWatcher(watcher: ReactiveNode<any>): void {
    if ((watcher.flags & F_DISPOSED) !== 0) return;
    watcher.flags |= F_DISPOSED;
    watcher.depsTail = undefined;
    this._endTracking(watcher);
    watcher.listener = undefined;
    watcher.compute = undefined;
    watcher.target = undefined;
    watcher.trieNode = undefined;
  }

  /**
   * Iterative Push Propagation (zero recursion, reusable flat stacks).
   */
  _propagate(source: ReactiveNode<any>): void {
    const nodes = this._propNodes;
    const flags = this._propFlags;
    nodes.length = 0;
    flags.length = 0;

    nodes.push(source);
    flags.push(F_DIRTY);

    while (nodes.length > 0) {
      const curr = nodes.pop()!;
      const mark = flags.pop()!;
      let link = curr.subs;

      while (link !== undefined) {
        const sub = link.sub;
        const prev = sub.flags;
        if ((prev & F_DISPOSED) === 0) {
          const alreadyMarked = (prev & (F_DIRTY | F_PENDING)) !== 0;
          sub.flags = prev | mark;

          if ((prev & F_WATCHING) !== 0) {
            if ((prev & F_QUEUED) === 0) {
              sub.flags |= F_QUEUED;
              this._syncQueue.push(sub);
            }
          } else if ((prev & F_DERIVED) !== 0) {
            if (!alreadyMarked || (prev & F_ERROR) !== 0) {
              if ((prev & F_ERROR) !== 0) {
                sub.flags &= ~F_ERROR;
              }
              nodes.push(sub);
              flags.push(F_PENDING);
            }
          }
        }
        link = link.nextSub;
      }
    }
  }

  /**
   * Iterative, Re-Entrant-Safe Pull Verification with Edge-Versioned Early Cutoff.
   */
  _checkDirty(root: ReactiveNode<any>): boolean {
    const stack = this._checkStack;
    const base = stack.length;
    let currLink = root.deps;

    try {
      while (currLink !== undefined) {
        const dep = currLink.dep;
        const depFlags = dep.flags;

        if ((depFlags & F_DERIVED) !== 0) {
          if ((depFlags & F_RUNNING) !== 0) {
            throw new Error('[cand-d-proxy] Circular dependency detected during verification.');
          }
          if ((depFlags & F_DIRTY) !== 0) {
            this._updateDerived(dep);
          } else if ((depFlags & F_PENDING) !== 0) {
            if (dep.deps !== undefined) {
              stack.push(currLink);
              currLink = dep.deps;
              continue;
            }
            dep.flags &= ~F_PENDING;
          }
        }

        if (dep.version !== currLink.version) {
          if (stack.length === base) return true;
          let earlyCutoff = false;
          while (stack.length > base) {
            const parentLink = stack.pop()!;
            const parentDep = parentLink.dep;
            this._updateDerived(parentDep);
            if (parentDep.version === parentLink.version) {
              // Intermediate derived value unchanged -> Early Cutoff!
              currLink = parentLink.nextDep;
              earlyCutoff = true;
              break;
            }
          }
          if (!earlyCutoff) return true;
          while (currLink === undefined && stack.length > base) {
            const parentLink = stack.pop()!;
            parentLink.dep.flags &= ~F_PENDING;
            currLink = parentLink.nextDep;
          }
          continue;
        }

        currLink = currLink.nextDep;
        while (currLink === undefined && stack.length > base) {
          const parentLink = stack.pop()!;
          parentLink.dep.flags &= ~F_PENDING;
          currLink = parentLink.nextDep;
        }
      }
      return false;
    } finally {
      stack.length = base;
    }
  }

  _updateDerived<T>(node: ReactiveNode<T>): void {
    const prevSub = this._activeSub;
    this._activeSub = node;
    node.flags |= F_RUNNING;
    node.evalEpoch++;
    node.depsTail = undefined;

    try {
      const next = node.compute!(node.value);
      node.flags &= ~(F_DIRTY | F_PENDING | F_ERROR);
      if (node.version === 0 || !node.equals(node.value, next)) {
        node.value = next;
        node.version++;
      }
    } catch (err) {
      node.flags |= F_ERROR;
      throw err;
    } finally {
      node.flags &= ~F_RUNNING;
      this._activeSub = prevSub;
      this._endTracking(node);
    }
  }

  _runWatcher(watcher: ReactiveNode<any>): void {
    if ((watcher.flags & F_DISPOSED) !== 0) return;

    // 1. Auto-Tracking Proxy ObjectStore field subscription
    if ((watcher.flags & F_FIELD_WATCH) !== 0) {
      const needsRun =
        (watcher.flags & F_DIRTY) !== 0 ||
        ((watcher.flags & F_PENDING) !== 0 && this._checkDirty(watcher));
      watcher.flags &= ~(F_DIRTY | F_PENDING);
      if (!needsRun) return;
      watcher.trieNode!.store._evaluateFieldWatcher(watcher, false);
      return;
    }

    // 2. Direct signal subscription (O(1) single-dep fast path)
    const target = watcher.target;
    if (target !== undefined) {
      watcher.flags &= ~(F_DIRTY | F_PENDING);
      if ((target.flags & F_DERIVED) !== 0) {
        if ((target.flags & (F_DIRTY | F_PENDING | F_RUNNING)) !== 0) {
          this._syncDerived(target);
        }
      }
      const link = watcher.deps;
      if (link === undefined || target.version === link.version) return;
      link.version = target.version;

      const nextVal = target.value;
      if (!target.equals(watcher.value, nextVal)) {
        watcher.value = nextVal;
        const prevSub = this._activeSub;
        this._activeSub = undefined;
        try {
          watcher.listener!(nextVal);
        } finally {
          this._activeSub = prevSub;
        }
      }
      return;
    }

    // 3. Fallback custom ReadableSignal watcher
    const needsRun =
      (watcher.flags & F_DIRTY) !== 0 ||
      ((watcher.flags & F_PENDING) !== 0 && this._checkDirty(watcher));
    watcher.flags &= ~(F_DIRTY | F_PENDING);
    if (!needsRun) return;

    const prevSub = this._activeSub;
    this._activeSub = watcher;
    watcher.evalEpoch++;
    watcher.depsTail = undefined;
    let nextVal: any;
    let succeeded = false;
    try {
      nextVal = watcher.compute!(watcher.value);
      succeeded = true;
    } finally {
      this._activeSub = prevSub;
      this._endTracking(watcher);
    }
    if (succeeded && !Object.is(watcher.value, nextVal)) {
      watcher.value = nextVal;
      const savedSub = this._activeSub;
      this._activeSub = undefined;
      try {
        watcher.listener!(nextVal);
      } finally {
        this._activeSub = savedSub;
      }
    }
  }

  /**
   * Exception-Safe Synchronous Queue Drain:
   * - Re-entrancy guarded (nested writes append to the active drain loop)
   * - If a subscriber throws, remaining queued subscribers still flush and
   *   all queue/flag invariants are guaranteed clean before rethrowing.
   */
  _flushSyncQueue(): void {
    if (this._isFlushing) return;
    this._isFlushing = true;
    const queue = this._syncQueue;
    let idx = 0;
    let hasError = false;
    let firstError: unknown = undefined;

    try {
      while (idx < queue.length) {
        const watcher = queue[idx]!;
        queue[idx] = undefined as unknown as ReactiveNode<any>;
        idx++;
        watcher.flags &= ~F_QUEUED;
        try {
          this._runWatcher(watcher);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }
    } finally {
      while (idx < queue.length) {
        const w = queue[idx];
        if (w !== undefined) {
          w.flags &= ~F_QUEUED;
          queue[idx] = undefined as unknown as ReactiveNode<any>;
        }
        idx++;
      }
      queue.length = 0;
      this._isFlushing = false;
    }

    if (hasError) {
      throw firstError;
    }
  }
}

// ============================================================================
// Candidate Module Export
// ============================================================================

export const candidate: CandidateModule = {
  id: 'cand-d-proxy',
  name: 'Cand D: Proxy-Tracked Immutable World',
  architecture:
    'Immutable World Snapshot + WeakMap-Cached Auto-Tracking Proxy PathTrie + Iterative Push-Pull',
  coreEntryFile: 'candidates/cand_d_proxy_world.ts',
  capabilities: {
    ssrIsolated: true,
    exceptionSafeFlush: true,
    undefinedSetSafe: true,
    fineGrainedObjectStore: true,
    optimisticRebase: false,
    stmReadVerify: false,
    incrementalCollection: false,
    tc39Aligned: false,
  },
  createScope(options?: { mode?: 'client' | 'ssr' }): BenchScope {
    return new ProxyWorldScope(options?.mode ?? 'client');
  },
};
