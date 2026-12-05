import type {
  BenchScope,
  CandidateModule,
  ObjectStoreHandle,
  ReadableSignal,
  WritableSignal,
} from '../contract.ts';

// ============================================================================
// Candidate C: Data-Oriented Flat TypedArray SoA Indexed Signal Kernel
// - Zero JS `Link` heap objects; integer node/edge IDs with O(1) free-lists
// - Contiguous resizable TypedArray SoA tables for V8 TurboFan & cache locality
// - Iterative push-pull with cursor-based edge reuse & edge-version early cutoff
// - Cycle detection, exception-safe flush, undefined-safe, SSR isolated
// - SoA key-atom backed `createObjectStore` for O(1) fine-grained field updates
// ============================================================================

const NIL = -1;

// Node flags (Uint8Array)
const F_MUTABLE = 1 << 0; // Atom source node
const F_COMPUTED = 1 << 1; // Derived lazy push-pull node
const F_EFFECT = 1 << 2; // Subscriber watcher node
const F_DIRTY = 1 << 3; // Computed: definitely needs recompute
const F_PENDING = 1 << 4; // Computed: may need recompute (verify via checkDirty)
const F_RUNNING = 1 << 5; // Computed: currently evaluating (cycle guard)
const F_QUEUED = 1 << 6; // Effect: currently queued in syncQueue
const F_INIT = 1 << 7; // Computed: evaluated at least once (undefined-safe)
const F_DISPOSED = 1 << 7; // Effect: unsubscribed while still in syncQueue

const F_NEEDS_CHECK = F_DIRTY | F_PENDING | F_RUNNING;
const F_DIRTY_OR_PENDING = F_DIRTY | F_PENDING;
const F_COMPUTED_OR_RUNNING = F_COMPUTED | F_RUNNING;
const F_QUEUED_OR_DISPOSED = F_QUEUED | F_DISPOSED;

const INIT_NODE_CAP = 16;
const INIT_EDGE_CAP = 16;
const INIT_STACK_CAP = 16;

const EMPTY_I32 = new Int32Array(0);
const NOOP = (): void => {};

function growI32(src: Int32Array, cap: number): Int32Array {
  const dst = new Int32Array(cap);
  dst.set(src);
  return dst;
}

function growU32(src: Uint32Array, cap: number): Uint32Array {
  const dst = new Uint32Array(cap);
  dst.set(src);
  return dst;
}

/**
 * Thin monomorphic handle (2 fields only: scope + integer node ID).
 * Both atoms and computeds share this exact V8 hidden class for monomorphic `.get()`.
 */
class SoaSignal<T> implements WritableSignal<T> {
  readonly scope: SoaScope;
  readonly id: number;

  constructor(scope: SoaScope, id: number) {
    this.scope = scope;
    this.id = id;
  }

  get(): T {
    return this.scope.readNode(this.id) as T;
  }

  set(next: T | ((prev: T) => T)): void {
    this.scope.setAtom(this.id, next);
  }
}

/**
 * Data-Oriented Flat SoA Reactive Scope (Zero module-level mutable globals).
 */
class SoaScope implements BenchScope {
  readonly mode: 'client' | 'ssr';

  // ---- Node SoA Tables ----
  nodeCap: number;
  nodeCount: number;
  nodeFreeHead: number;
  nodeFlags: Uint8Array;
  nodeVersion: Uint32Array;
  nodeDepsHead: Int32Array;
  nodeDepsTail: Int32Array;
  nodeSubsHead: Int32Array;
  nodeSubsTail: Int32Array;

  // Parallel dense JS arrays (kept PACKED_ELEMENTS by sequential append)
  nodeValues: any[];
  nodeFns: any[];
  nodeEquals: any[];

  // ---- Edge (Link) SoA Tables ----
  edgeCap: number;
  edgeCount: number;
  edgeFreeHead: number;
  edgeDep: Int32Array;
  edgeSub: Int32Array;
  edgeVer: Uint32Array;
  edgePrevDep: Int32Array;
  edgeNextDep: Int32Array;
  edgePrevSub: Int32Array;
  edgeNextSub: Int32Array;

  // ---- Execution & Traversal State (Reusable TypedArray Stacks/Queues) ----
  activeSub: number;
  batchDepth: number;
  isFlushing: boolean;
  hasAbortedFlush: boolean;

  propStack: Int32Array;
  checkStack: Int32Array;
  checkStackTop: number;
  syncQueue: Int32Array;
  syncQueueLen: number;

  // Lazy SSR hydration registry (allocated only if keyed atoms are registered)
  hydratables: Map<string, number> | undefined;

  constructor(mode: 'client' | 'ssr') {
    this.mode = mode;

    this.nodeCap = INIT_NODE_CAP;
    this.nodeCount = 0;
    this.nodeFreeHead = NIL;
    this.nodeFlags = new Uint8Array(INIT_NODE_CAP);
    this.nodeVersion = new Uint32Array(INIT_NODE_CAP);
    this.nodeDepsHead = new Int32Array(INIT_NODE_CAP);
    this.nodeDepsTail = new Int32Array(INIT_NODE_CAP);
    this.nodeSubsHead = new Int32Array(INIT_NODE_CAP);
    this.nodeSubsTail = new Int32Array(INIT_NODE_CAP);

    this.nodeValues = [];
    this.nodeFns = [];
    this.nodeEquals = [];

    this.edgeCap = INIT_EDGE_CAP;
    this.edgeCount = 0;
    this.edgeFreeHead = NIL;
    this.edgeDep = new Int32Array(INIT_EDGE_CAP);
    this.edgeSub = new Int32Array(INIT_EDGE_CAP);
    this.edgeVer = new Uint32Array(INIT_EDGE_CAP);
    this.edgePrevDep = new Int32Array(INIT_EDGE_CAP);
    this.edgeNextDep = new Int32Array(INIT_EDGE_CAP);
    this.edgePrevSub = new Int32Array(INIT_EDGE_CAP);
    this.edgeNextSub = new Int32Array(INIT_EDGE_CAP);

    this.activeSub = NIL;
    this.batchDepth = 0;
    this.isFlushing = false;
    this.hasAbortedFlush = false;

    this.propStack = new Int32Array(INIT_STACK_CAP);
    this.checkStack = new Int32Array(INIT_STACK_CAP);
    this.checkStackTop = 0;
    this.syncQueue = mode === 'ssr' ? EMPTY_I32 : new Int32Array(INIT_STACK_CAP);
    this.syncQueueLen = 0;

    this.hydratables = undefined;
  }

  // --------------------------------------------------------------------------
  // BenchScope Public API
  // --------------------------------------------------------------------------

  atom<T>(
    initial: T,
    options?: { equals?: (a: T, b: T) => boolean; key?: string },
  ): WritableSignal<T> {
    const eq = options !== undefined ? options.equals : undefined;
    const id = this.allocNode(F_MUTABLE, initial, undefined, eq);
    if (options !== undefined && options.key !== undefined) {
      if (this.hydratables === undefined) {
        this.hydratables = new Map<string, number>();
      }
      this.hydratables.set(options.key, id);
    }
    return new SoaSignal<T>(this, id);
  }

  computed<T>(
    fn: (prev?: T) => T,
    options?: { equals?: (a: T, b: T) => boolean },
  ): ReadableSignal<T> {
    const eq = options !== undefined ? options.equals : undefined;
    const id = this.allocNode(F_COMPUTED | F_DIRTY, undefined, fn, eq);
    return new SoaSignal<T>(this, id);
  }

  subscribe<T>(sig: ReadableSignal<T>, listener: (val: T) => void): () => void {
    if (this.mode === 'ssr') return NOOP;
    const targetId = (sig as SoaSignal<T>).id;
    return this.subscribeNode(targetId, listener);
  }

  batch<R>(fn: () => R): R {
    this.batchDepth++;
    let result: R;
    try {
      result = fn();
    } finally {
      if (--this.batchDepth === 0 && this.syncQueueLen > 0) {
        this.flush();
      }
    }
    return result;
  }

  dehydrate(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const hyd = this.hydratables;
    if (hyd !== undefined) {
      const vals = this.nodeValues;
      for (const [key, id] of hyd) {
        out[key] = vals[id];
      }
    }
    return out;
  }

  hydrate(data: Record<string, unknown>): void {
    const hyd = this.hydratables;
    if (hyd === undefined) return;
    const keys = Object.keys(data);
    const len = keys.length;
    if (len === 0) return;

    this.batchDepth++;
    try {
      for (let i = 0; i < len; i++) {
        const k = keys[i];
        const id = hyd.get(k);
        if (id !== undefined) {
          this.writeNode(id, data[k]);
        }
      }
    } finally {
      if (--this.batchDepth === 0 && this.syncQueueLen > 0) {
        this.flush();
      }
    }
  }

  createObjectStore<T extends Record<string, any>>(initial: T): ObjectStoreHandle<T> {
    const scope = this;
    const keyAtoms = new Map<string, number>();
    const keyNames: string[] = [];
    const keyIds: number[] = [];

    const initKeys = Object.keys(initial);
    for (let i = 0; i < initKeys.length; i++) {
      const k = initKeys[i];
      const id = scope.allocNode(F_MUTABLE, initial[k], undefined, undefined);
      keyAtoms.set(k, id);
      keyNames.push(k);
      keyIds.push(id);
    }

    // Track structural key additions/deletions and whole-store reads lazily
    const shapeAtomId = scope.allocNode(F_MUTABLE, 0, undefined, undefined);
    const versionAtomId = scope.allocNode(F_MUTABLE, 0, undefined, undefined);
    let shapeVer = 0;
    let storeVer = 0;
    let snapshot: T | undefined = undefined;

    const buildSnapshot = (): T => {
      const obj: Record<string, any> = {};
      const vals = scope.nodeValues;
      const len = keyNames.length;
      for (let i = 0; i < len; i++) {
        obj[keyNames[i]] = vals[keyIds[i]];
      }
      snapshot = obj as T;
      return snapshot;
    };

    // Single shared tracking Proxy for all `subscribeField` selectors (O(1) memory)
    const proxyTarget: Record<string, any> = Object.create(null);
    const trackedProxy = new Proxy(proxyTarget, {
      get(_target, prop) {
        if (typeof prop === 'string') {
          const id = keyAtoms.get(prop);
          if (id !== undefined) {
            return scope.readNode(id);
          }
          // Non-existent key: depend on shapeAtomId so later key addition re-triggers
          scope.readNode(shapeAtomId);
          return undefined;
        }
        return undefined;
      },
      has(_target, prop) {
        if (typeof prop === 'string') {
          const id = keyAtoms.get(prop);
          if (id !== undefined) {
            scope.readNode(id);
            return true;
          }
          scope.readNode(shapeAtomId);
        }
        return false;
      },
      ownKeys() {
        scope.readNode(shapeAtomId);
        return keyNames.slice();
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === 'string') {
          const id = keyAtoms.get(prop);
          if (id !== undefined) {
            return {
              configurable: true,
              enumerable: true,
              value: scope.readNode(id),
            };
          }
        }
        return undefined;
      },
    }) as T;

    return {
      get(): T {
        if (scope.activeSub !== NIL) {
          scope.readNode(versionAtomId);
        }
        return snapshot !== undefined ? snapshot : buildSnapshot();
      },

      setKey<K extends keyof T>(key: K, value: T[K]): void {
        const k = key as string;
        const id = keyAtoms.get(k);
        if (id === undefined) {
          const newId = scope.allocNode(F_MUTABLE, value, undefined, undefined);
          keyAtoms.set(k, newId);
          keyNames.push(k);
          keyIds.push(newId);
          snapshot = undefined;
          const notifyShape = scope.nodeSubsHead[shapeAtomId] !== NIL;
          const notifyVer = scope.nodeSubsHead[versionAtomId] !== NIL;
          if (notifyShape || notifyVer) {
            scope.batchDepth++;
            try {
              if (notifyShape) scope.writeNode(shapeAtomId, ++shapeVer);
              if (notifyVer) scope.writeNode(versionAtomId, ++storeVer);
            } finally {
              if (--scope.batchDepth === 0 && scope.syncQueueLen > 0) {
                scope.flush();
              }
            }
          }
          return;
        }

        if (Object.is(scope.nodeValues[id], value)) return;
        snapshot = undefined;

        if (scope.nodeSubsHead[versionAtomId] === NIL) {
          scope.writeNode(id, value);
        } else {
          scope.batchDepth++;
          try {
            scope.writeNode(id, value);
            scope.writeNode(versionAtomId, ++storeVer);
          } finally {
            if (--scope.batchDepth === 0 && scope.syncQueueLen > 0) {
              scope.flush();
            }
          }
        }
      },

      set(updater: (prev: T) => T): void {
        const prev = snapshot !== undefined ? snapshot : buildSnapshot();
        const next = updater(prev);
        if (Object.is(prev, next)) return;

        let changed = false;
        let shapeChanged = false;
        let seen = 0;

        scope.batchDepth++;
        try {
          for (const k in next) {
            if (!Object.hasOwn(next, k)) continue;
            seen++;
            const nextVal = next[k];
            const id = keyAtoms.get(k);
            if (id !== undefined) {
              if (!Object.is(scope.nodeValues[id], nextVal)) {
                changed = true;
                scope.writeNode(id, nextVal);
              }
            } else {
              const newId = scope.allocNode(F_MUTABLE, nextVal, undefined, undefined);
              keyAtoms.set(k, newId);
              keyNames.push(k);
              keyIds.push(newId);
              changed = true;
              shapeChanged = true;
            }
          }

          if (seen < keyNames.length) {
            for (let i = 0; i < keyNames.length; i++) {
              const k = keyNames[i];
              if (!Object.hasOwn(next, k)) {
                const id = keyIds[i];
                if (!Object.is(scope.nodeValues[id], undefined)) {
                  changed = true;
                  scope.writeNode(id, undefined);
                }
              }
            }
          }

          if (changed) {
            snapshot = next;
            if (shapeChanged && scope.nodeSubsHead[shapeAtomId] !== NIL) {
              scope.writeNode(shapeAtomId, ++shapeVer);
            }
            if (scope.nodeSubsHead[versionAtomId] !== NIL) {
              scope.writeNode(versionAtomId, ++storeVer);
            }
          }
        } finally {
          if (--scope.batchDepth === 0 && scope.syncQueueLen > 0) {
            scope.flush();
          }
        }
      },

      subscribeField<R>(selector: (s: T) => R, listener: (val: R) => void): () => void {
        if (scope.mode === 'ssr') return NOOP;
        const selId = scope.allocNode(
          F_COMPUTED | F_DIRTY,
          undefined,
          () => selector(trackedProxy),
          undefined,
        );
        const unsub = scope.subscribeNode(selId, listener);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          unsub();
          if ((scope.nodeFlags[selId] & F_RUNNING) === 0 && scope.nodeSubsHead[selId] === NIL) {
            scope.freeNode(selId);
          }
        };
      },
    };
  }

  // --------------------------------------------------------------------------
  // Node & Edge Pool Management (O(1) Free-Lists + Doubling Growth)
  // --------------------------------------------------------------------------

  allocNode(flags: number, value: any, fn: any, equals: any): number {
    let id: number;
    if (this.nodeFreeHead !== NIL) {
      id = this.nodeFreeHead;
      this.nodeFreeHead = this.nodeSubsHead[id];
    } else {
      id = this.nodeCount++;
      if (id >= this.nodeCap) {
        this.growNodes();
      }
    }
    this.nodeFlags[id] = flags;
    this.nodeVersion[id] = (flags & F_MUTABLE) !== 0 ? 1 : 0;
    this.nodeDepsHead[id] = NIL;
    this.nodeDepsTail[id] = NIL;
    this.nodeSubsHead[id] = NIL;
    this.nodeSubsTail[id] = NIL;
    this.nodeValues[id] = value;
    this.nodeFns[id] = fn;
    this.nodeEquals[id] = equals;
    return id;
  }

  freeNode(id: number): void {
    this.nodeFlags[id] = 0;
    this.nodeValues[id] = undefined;
    this.nodeFns[id] = undefined;
    this.nodeEquals[id] = undefined;
    this.nodeDepsHead[id] = NIL;
    this.nodeDepsTail[id] = NIL;
    this.nodeSubsTail[id] = NIL;
    this.nodeSubsHead[id] = this.nodeFreeHead;
    this.nodeFreeHead = id;
  }

  private growNodes(): void {
    const cap = this.nodeCap << 1;
    const nextFlags = new Uint8Array(cap);
    nextFlags.set(this.nodeFlags);
    this.nodeFlags = nextFlags;
    this.nodeVersion = growU32(this.nodeVersion, cap);
    this.nodeDepsHead = growI32(this.nodeDepsHead, cap);
    this.nodeDepsTail = growI32(this.nodeDepsTail, cap);
    this.nodeSubsHead = growI32(this.nodeSubsHead, cap);
    this.nodeSubsTail = growI32(this.nodeSubsTail, cap);
    this.nodeCap = cap;
  }

  private allocEdge(): number {
    if (this.edgeFreeHead !== NIL) {
      const e = this.edgeFreeHead;
      this.edgeFreeHead = this.edgeNextDep[e];
      return e;
    }
    const e = this.edgeCount++;
    if (e >= this.edgeCap) {
      this.growEdges();
    }
    return e;
  }

  private growEdges(): void {
    const cap = this.edgeCap << 1;
    this.edgeDep = growI32(this.edgeDep, cap);
    this.edgeSub = growI32(this.edgeSub, cap);
    this.edgeVer = growU32(this.edgeVer, cap);
    this.edgePrevDep = growI32(this.edgePrevDep, cap);
    this.edgeNextDep = growI32(this.edgeNextDep, cap);
    this.edgePrevSub = growI32(this.edgePrevSub, cap);
    this.edgeNextSub = growI32(this.edgeNextSub, cap);
    this.edgeCap = cap;
  }

  private growPropStack(): Int32Array {
    return (this.propStack = growI32(this.propStack, this.propStack.length << 1));
  }

  private growCheckStack(): void {
    this.checkStack = growI32(this.checkStack, this.checkStack.length << 1);
  }

  private enqueueEffect(id: number): void {
    const len = this.syncQueueLen;
    if (len >= this.syncQueue.length) {
      const cap = this.syncQueue.length === 0 ? INIT_STACK_CAP : this.syncQueue.length << 1;
      this.syncQueue = growI32(this.syncQueue, cap);
    }
    this.syncQueue[len] = id;
    this.syncQueueLen = len + 1;
  }

  // --------------------------------------------------------------------------
  // Core Reactive Operations: Read / Write / Subscribe
  // --------------------------------------------------------------------------

  readNode(id: number): any {
    const flags = this.nodeFlags[id];
    if ((flags & F_NEEDS_CHECK) !== 0) {
      this.refreshComputed(id, flags);
    }
    const sub = this.activeSub;
    if (sub !== NIL) {
      this.link(id, sub);
    }
    return this.nodeValues[id];
  }

  setAtom<T>(id: number, next: T | ((prev: T) => T)): void {
    if ((this.nodeFlags[id] & F_MUTABLE) === 0) {
      throw new Error('Cannot call set() on a non-mutable signal');
    }
    const prev = this.nodeValues[id] as T;
    const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
    this.writeNode(id, resolved);
  }

  writeNode(id: number, next: any): void {
    const prev = this.nodeValues[id];
    const eq = this.nodeEquals[id];
    if (eq === undefined ? Object.is(prev, next) : eq(prev, next)) {
      return;
    }
    this.nodeValues[id] = next;
    this.nodeVersion[id]++;
    if (this.nodeSubsHead[id] !== NIL) {
      this.propagate(id);
      if (this.batchDepth === 0 && this.syncQueueLen > 0) {
        this.flush();
      }
    }
  }

  subscribeNode<T>(targetId: number, listener: (val: T) => void): () => void {
    // Prime computed target if needed without leaking dependencies to outer activeSub
    const flags = this.nodeFlags[targetId];
    if ((flags & F_NEEDS_CHECK) !== 0) {
      this.refreshComputed(targetId, flags);
    }

    const subId = this.allocNode(F_EFFECT, undefined, listener, undefined);
    const e = this.allocEdge();
    this.edgeDep[e] = targetId;
    this.edgeSub[e] = subId;
    this.edgeVer[e] = this.nodeVersion[targetId];
    this.edgePrevDep[e] = NIL;
    this.edgeNextDep[e] = NIL;
    this.nodeDepsHead[subId] = e;
    this.nodeDepsTail[subId] = e;

    const prevSub = this.nodeSubsTail[targetId];
    this.edgePrevSub[e] = prevSub;
    this.edgeNextSub[e] = NIL;
    if (prevSub !== NIL) {
      this.edgeNextSub[prevSub] = e;
    } else {
      this.nodeSubsHead[targetId] = e;
    }
    this.nodeSubsTail[targetId] = e;

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.disposeSubscriber(subId);
    };
  }

  private disposeSubscriber(subId: number): void {
    const e = this.nodeDepsHead[subId];
    if (e !== NIL) {
      this.nodeDepsHead[subId] = NIL;
      this.nodeDepsTail[subId] = NIL;

      const dep = this.edgeDep[e];
      const pSub = this.edgePrevSub[e];
      const nSub = this.edgeNextSub[e];
      if (pSub !== NIL) {
        this.edgeNextSub[pSub] = nSub;
      } else {
        this.nodeSubsHead[dep] = nSub;
      }
      if (nSub !== NIL) {
        this.edgePrevSub[nSub] = pSub;
      } else {
        this.nodeSubsTail[dep] = pSub;
      }

      // Return edge to free-list
      this.edgeNextDep[e] = this.edgeFreeHead;
      this.edgeFreeHead = e;

      if (
        this.nodeSubsHead[dep] === NIL &&
        (this.nodeFlags[dep] & F_COMPUTED_OR_RUNNING) === F_COMPUTED &&
        this.nodeDepsHead[dep] !== NIL
      ) {
        this.purgeUnwatched(dep);
      }
    }

    this.nodeFns[subId] = undefined;
    this.nodeValues[subId] = undefined;
    const flags = this.nodeFlags[subId];
    if ((flags & F_QUEUED) !== 0) {
      this.nodeFlags[subId] = flags | F_DISPOSED;
    } else {
      this.freeNode(subId);
    }
  }

  // --------------------------------------------------------------------------
  // Cursor-Based Edge Reuse & Post-Compute Stale Pruning (Zero Allocations)
  // --------------------------------------------------------------------------

  private link(dep: number, sub: number): void {
    const prevDep = this.nodeDepsTail[sub];

    // Fast-path 1: consecutive duplicate read
    if (prevDep !== NIL && this.edgeDep[prevDep] === dep) {
      this.edgeVer[prevDep] = this.nodeVersion[dep];
      return;
    }

    // Fast-path 2: same dependency order as previous run (99% steady-state hit)
    const nextDep = prevDep !== NIL ? this.edgeNextDep[prevDep] : this.nodeDepsHead[sub];
    if (nextDep !== NIL && this.edgeDep[nextDep] === dep) {
      this.edgeVer[nextDep] = this.nodeVersion[dep];
      this.nodeDepsTail[sub] = nextDep;
      return;
    }

    this.linkSlow(dep, sub, prevDep, nextDep);
  }

  private linkSlow(dep: number, sub: number, prevDep: number, nextDep: number): void {
    // Fallback 1: non-consecutive duplicate read earlier in this run
    if (prevDep !== NIL) {
      let scan = this.edgePrevDep[prevDep];
      const edgeDep = this.edgeDep;
      const edgePrevDep = this.edgePrevDep;
      while (scan !== NIL) {
        if (edgeDep[scan] === dep) {
          this.edgeVer[scan] = this.nodeVersion[dep];
          return;
        }
        scan = edgePrevDep[scan];
      }
    }

    // Fallback 2: reordered existing dependency later in unclaimed tail
    if (nextDep !== NIL) {
      const edgeDep = this.edgeDep;
      const edgeNextDep = this.edgeNextDep;
      let reuse = edgeNextDep[nextDep];
      while (reuse !== NIL) {
        if (edgeDep[reuse] === dep) {
          const edgePrevDep = this.edgePrevDep;
          const rPrev = edgePrevDep[reuse];
          const rNext = edgeNextDep[reuse];
          edgeNextDep[rPrev] = rNext;
          if (rNext !== NIL) {
            edgePrevDep[rNext] = rPrev;
          }

          edgePrevDep[reuse] = prevDep;
          edgeNextDep[reuse] = nextDep;
          if (prevDep !== NIL) {
            edgeNextDep[prevDep] = reuse;
          } else {
            this.nodeDepsHead[sub] = reuse;
          }
          edgePrevDep[nextDep] = reuse;

          this.edgeVer[reuse] = this.nodeVersion[dep];
          this.nodeDepsTail[sub] = reuse;
          return;
        }
        reuse = edgeNextDep[reuse];
      }
    }

    // New edge from O(1) free-list or contiguous edge table
    const e = this.allocEdge();
    this.edgeDep[e] = dep;
    this.edgeSub[e] = sub;
    this.edgeVer[e] = this.nodeVersion[dep];

    this.edgePrevDep[e] = prevDep;
    this.edgeNextDep[e] = nextDep;
    if (prevDep !== NIL) {
      this.edgeNextDep[prevDep] = e;
    } else {
      this.nodeDepsHead[sub] = e;
    }
    if (nextDep !== NIL) {
      this.edgePrevDep[nextDep] = e;
    }
    this.nodeDepsTail[sub] = e;

    const prevSub = this.nodeSubsTail[dep];
    this.edgePrevSub[e] = prevSub;
    this.edgeNextSub[e] = NIL;
    if (prevSub !== NIL) {
      this.edgeNextSub[prevSub] = e;
    } else {
      this.nodeSubsHead[dep] = e;
    }
    this.nodeSubsTail[dep] = e;
  }

  private endTracking(sub: number): void {
    const tail = this.nodeDepsTail[sub];
    let stale = tail !== NIL ? this.edgeNextDep[tail] : this.nodeDepsHead[sub];
    if (stale === NIL) return;

    if (tail !== NIL) {
      this.edgeNextDep[tail] = NIL;
    } else {
      this.nodeDepsHead[sub] = NIL;
    }

    const edgeDep = this.edgeDep;
    const edgeNextDep = this.edgeNextDep;
    const edgePrevSub = this.edgePrevSub;
    const edgeNextSub = this.edgeNextSub;
    const nodeSubsHead = this.nodeSubsHead;
    const nodeSubsTail = this.nodeSubsTail;
    const nodeFlags = this.nodeFlags;
    const nodeDepsHead = this.nodeDepsHead;

    let unwatchedCount = 0;
    let propStack = this.propStack;
    let propCap = propStack.length;

    while (stale !== NIL) {
      const next = edgeNextDep[stale];
      const dep = edgeDep[stale];
      const pSub = edgePrevSub[stale];
      const nSub = edgeNextSub[stale];

      if (pSub !== NIL) {
        edgeNextSub[pSub] = nSub;
      } else {
        nodeSubsHead[dep] = nSub;
      }
      if (nSub !== NIL) {
        edgePrevSub[nSub] = pSub;
      } else {
        nodeSubsTail[dep] = pSub;
      }

      edgeNextDep[stale] = this.edgeFreeHead;
      this.edgeFreeHead = stale;

      if (
        nodeSubsHead[dep] === NIL &&
        (nodeFlags[dep] & F_COMPUTED_OR_RUNNING) === F_COMPUTED &&
        nodeDepsHead[dep] !== NIL
      ) {
        if (unwatchedCount >= propCap) {
          propStack = this.growPropStack();
          propCap = propStack.length;
        }
        propStack[unwatchedCount++] = dep;
      }

      stale = next;
    }

    if (unwatchedCount > 0) {
      this.drainUnwatchedStack(unwatchedCount);
    }
  }

  private purgeUnwatched(root: number): void {
    this.propStack[0] = root;
    this.drainUnwatchedStack(1);
  }

  private drainUnwatchedStack(sp: number): void {
    const edgeDep = this.edgeDep;
    const edgeNextDep = this.edgeNextDep;
    const edgePrevSub = this.edgePrevSub;
    const edgeNextSub = this.edgeNextSub;
    const nodeSubsHead = this.nodeSubsHead;
    const nodeSubsTail = this.nodeSubsTail;
    const nodeFlags = this.nodeFlags;
    const nodeDepsHead = this.nodeDepsHead;
    const nodeDepsTail = this.nodeDepsTail;

    let propStack = this.propStack;
    let propCap = propStack.length;

    while (sp > 0) {
      const u = propStack[--sp];
      let e = nodeDepsHead[u];
      if (e === NIL) continue;

      nodeDepsHead[u] = NIL;
      nodeDepsTail[u] = NIL;
      nodeFlags[u] = (nodeFlags[u] | F_DIRTY) & ~F_PENDING;

      while (e !== NIL) {
        const next = edgeNextDep[e];
        const dep = edgeDep[e];
        const pSub = edgePrevSub[e];
        const nSub = edgeNextSub[e];

        if (pSub !== NIL) {
          edgeNextSub[pSub] = nSub;
        } else {
          nodeSubsHead[dep] = nSub;
        }
        if (nSub !== NIL) {
          edgePrevSub[nSub] = pSub;
        } else {
          nodeSubsTail[dep] = pSub;
        }

        edgeNextDep[e] = this.edgeFreeHead;
        this.edgeFreeHead = e;

        if (
          nodeSubsHead[dep] === NIL &&
          (nodeFlags[dep] & F_COMPUTED_OR_RUNNING) === F_COMPUTED &&
          nodeDepsHead[dep] !== NIL
        ) {
          if (sp >= propCap) {
            propStack = this.growPropStack();
            propCap = propStack.length;
          }
          propStack[sp++] = dep;
        }

        e = next;
      }
    }
  }

  // --------------------------------------------------------------------------
  // Iterative Push Propagation & Pull Verification (Zero Recursion)
  // --------------------------------------------------------------------------

  private propagate(sourceId: number): void {
    if (this.hasAbortedFlush) {
      this.propagateRecovery(sourceId);
      return;
    }

    const nodeFlags = this.nodeFlags;
    const nodeSubsHead = this.nodeSubsHead;
    const edgeSub = this.edgeSub;
    const edgeNextSub = this.edgeNextSub;
    let propStack = this.propStack;
    let propCap = propStack.length;
    let sp = 0;

    // Step 1: direct subscribers of mutated atom -> F_DIRTY (or enqueue effect)
    let e = nodeSubsHead[sourceId];
    while (e !== NIL) {
      const sub = edgeSub[e];
      const f = nodeFlags[sub];
      if ((f & F_EFFECT) !== 0) {
        if ((f & F_QUEUED_OR_DISPOSED) === 0) {
          nodeFlags[sub] = f | F_QUEUED;
          this.enqueueEffect(sub);
        }
      } else {
        const alreadyMarked = (f & F_DIRTY_OR_PENDING) !== 0;
        nodeFlags[sub] = f | F_DIRTY;
        if (!alreadyMarked && nodeSubsHead[sub] !== NIL) {
          if (sp >= propCap) {
            propStack = this.growPropStack();
            propCap = propStack.length;
          }
          propStack[sp++] = sub;
        }
      }
      e = edgeNextSub[e];
    }

    // Step 2: transitive subscribers -> F_PENDING (or enqueue effect)
    while (sp > 0) {
      const curr = propStack[--sp];
      let ce = nodeSubsHead[curr];
      while (ce !== NIL) {
        const sub = edgeSub[ce];
        const f = nodeFlags[sub];
        if ((f & F_EFFECT) !== 0) {
          if ((f & F_QUEUED_OR_DISPOSED) === 0) {
            nodeFlags[sub] = f | F_QUEUED;
            this.enqueueEffect(sub);
          }
        } else if ((f & F_DIRTY_OR_PENDING) === 0) {
          nodeFlags[sub] = f | F_PENDING;
          if (nodeSubsHead[sub] !== NIL) {
            if (sp >= propCap) {
              propStack = this.growPropStack();
              propCap = propStack.length;
            }
            propStack[sp++] = sub;
          }
        }
        ce = edgeNextSub[ce];
      }
    }
  }

  /**
   * Recovery propagation after an exception aborted a previous flush or compute.
   * Ensures downstream effects are re-queued even past already-DIRTY computeds,
   * while remaining O(V + E) via visited deduplication.
   */
  private propagateRecovery(sourceId: number): void {
    const visited = new Set<number>();
    let sp = 0;

    let e = this.nodeSubsHead[sourceId];
    while (e !== NIL) {
      const sub = this.edgeSub[e];
      const f = this.nodeFlags[sub];
      if ((f & F_EFFECT) !== 0) {
        if ((f & F_QUEUED_OR_DISPOSED) === 0) {
          this.nodeFlags[sub] = f | F_QUEUED;
          this.enqueueEffect(sub);
        }
      } else {
        this.nodeFlags[sub] = f | F_DIRTY;
        if (!visited.has(sub) && this.nodeSubsHead[sub] !== NIL) {
          visited.add(sub);
          if (sp >= this.propStack.length) this.growPropStack();
          this.propStack[sp++] = sub;
        }
      }
      e = this.edgeNextSub[e];
    }

    while (sp > 0) {
      const curr = this.propStack[--sp];
      let ce = this.nodeSubsHead[curr];
      while (ce !== NIL) {
        const sub = this.edgeSub[ce];
        const f = this.nodeFlags[sub];
        if ((f & F_EFFECT) !== 0) {
          if ((f & F_QUEUED_OR_DISPOSED) === 0) {
            this.nodeFlags[sub] = f | F_QUEUED;
            this.enqueueEffect(sub);
          }
        } else {
          this.nodeFlags[sub] = f | F_PENDING;
          if (!visited.has(sub) && this.nodeSubsHead[sub] !== NIL) {
            visited.add(sub);
            if (sp >= this.propStack.length) this.growPropStack();
            this.propStack[sp++] = sub;
          }
        }
        ce = this.edgeNextSub[ce];
      }
    }
  }

  private refreshComputed(id: number, flags: number): void {
    if ((flags & F_RUNNING) !== 0) {
      throw new Error('Circular dependency detected in computed signal');
    }
    if ((flags & F_DIRTY) !== 0) {
      this.updateComputed(id);
    } else if (this.checkDirty(id)) {
      this.updateComputed(id);
    } else {
      this.nodeFlags[id] &= ~F_PENDING;
    }
  }

  private checkDirty(rootId: number): boolean {
    const base = this.checkStackTop;
    let top = base;
    let edgeDep = this.edgeDep;
    let edgeVer = this.edgeVer;
    let edgeNextDep = this.edgeNextDep;
    let nodeFlags = this.nodeFlags;
    let nodeVersion = this.nodeVersion;
    let nodeDepsHead = this.nodeDepsHead;
    let checkStack = this.checkStack;
    let checkCap = checkStack.length;
    let currEdge = nodeDepsHead[rootId];

    try {
      while (currEdge !== NIL) {
        const dep = edgeDep[currEdge];
        const depFlags = nodeFlags[dep];

        if ((depFlags & F_COMPUTED) !== 0) {
          if ((depFlags & F_RUNNING) !== 0) {
            throw new Error('Circular dependency detected during verification');
          }
          if ((depFlags & F_DIRTY) !== 0) {
            this.checkStackTop = top;
            this.updateComputed(dep);
            edgeDep = this.edgeDep;
            edgeVer = this.edgeVer;
            edgeNextDep = this.edgeNextDep;
            nodeFlags = this.nodeFlags;
            nodeVersion = this.nodeVersion;
            nodeDepsHead = this.nodeDepsHead;
            checkStack = this.checkStack;
            checkCap = checkStack.length;
          } else if ((depFlags & F_PENDING) !== 0) {
            const depFirstEdge = nodeDepsHead[dep];
            if (depFirstEdge !== NIL) {
              if (top >= checkCap) {
                this.growCheckStack();
                checkStack = this.checkStack;
                checkCap = checkStack.length;
              }
              checkStack[top++] = currEdge;
              currEdge = depFirstEdge;
              continue;
            }
            nodeFlags[dep] = depFlags & ~F_PENDING;
          }
        }

        if (nodeVersion[dep] !== edgeVer[currEdge]) {
          if (top === base) {
            return true;
          }
          let earlyCutoff = false;
          while (top > base) {
            const parentEdge = checkStack[--top];
            const parentDep = edgeDep[parentEdge];
            this.checkStackTop = top;
            this.updateComputed(parentDep);
            edgeDep = this.edgeDep;
            edgeVer = this.edgeVer;
            edgeNextDep = this.edgeNextDep;
            nodeFlags = this.nodeFlags;
            nodeVersion = this.nodeVersion;
            nodeDepsHead = this.nodeDepsHead;
            checkStack = this.checkStack;
            checkCap = checkStack.length;
            if (nodeVersion[parentDep] === edgeVer[parentEdge]) {
              currEdge = edgeNextDep[parentEdge];
              earlyCutoff = true;
              break;
            }
          }
          if (!earlyCutoff) {
            return true;
          }
          while (currEdge === NIL && top > base) {
            const parentEdge = checkStack[--top];
            nodeFlags[edgeDep[parentEdge]] &= ~F_PENDING;
            currEdge = edgeNextDep[parentEdge];
          }
          continue;
        }

        currEdge = edgeNextDep[currEdge];
        while (currEdge === NIL && top > base) {
          const parentEdge = checkStack[--top];
          nodeFlags[edgeDep[parentEdge]] &= ~F_PENDING;
          currEdge = edgeNextDep[parentEdge];
        }
      }
      return false;
    } finally {
      this.checkStackTop = base;
    }
  }

  private updateComputed(id: number): void {
    const prevSub = this.activeSub;
    this.activeSub = id;
    this.nodeFlags[id] |= F_RUNNING;
    this.nodeDepsTail[id] = NIL;

    let ok = false;
    try {
      const prev = this.nodeValues[id];
      const next = this.nodeFns[id](prev);
      const flags = this.nodeFlags[id];
      if ((flags & F_INIT) === 0) {
        this.nodeValues[id] = next;
        this.nodeVersion[id]++;
        this.nodeFlags[id] = (flags | F_INIT) & ~F_DIRTY_OR_PENDING;
      } else {
        const eq = this.nodeEquals[id];
        const same = eq === undefined ? Object.is(prev, next) : eq(prev, next);
        this.nodeFlags[id] = flags & ~F_DIRTY_OR_PENDING;
        if (!same) {
          this.nodeValues[id] = next;
          this.nodeVersion[id]++;
        }
      }
      ok = true;
    } finally {
      this.nodeFlags[id] &= ~F_RUNNING;
      this.activeSub = prevSub;
      if (ok) {
        const tail = this.nodeDepsTail[id];
        if ((tail !== NIL ? this.edgeNextDep[tail] : this.nodeDepsHead[id]) !== NIL) {
          this.endTracking(id);
        }
      } else {
        this.hasAbortedFlush = true;
      }
    }
  }

  // --------------------------------------------------------------------------
  // Exception-Safe Synchronous Flush
  // --------------------------------------------------------------------------

  flush(): void {
    if (this.isFlushing) return;
    this.isFlushing = true;
    const prevSub = this.activeSub;
    this.activeSub = NIL;
    let idx = 0;
    try {
      while (idx < this.syncQueueLen) {
        const subId = this.syncQueue[idx++];
        const flags = this.nodeFlags[subId];
        this.nodeFlags[subId] = flags & ~F_QUEUED;
        if ((flags & F_DISPOSED) !== 0) {
          this.freeNode(subId);
        } else {
          this.runSubscriber(subId);
        }
      }
      this.syncQueueLen = 0;
      this.hasAbortedFlush = false;
    } catch (err) {
      while (idx < this.syncQueueLen) {
        const subId = this.syncQueue[idx++];
        const f = this.nodeFlags[subId];
        this.nodeFlags[subId] = f & ~F_QUEUED;
        if ((f & F_DISPOSED) !== 0) {
          this.freeNode(subId);
        } else {
          try {
            this.runSubscriber(subId);
          } catch {
            // Drain remaining subscribers so dirty upstream computeds refresh cleanly
          }
        }
      }
      this.syncQueueLen = 0;
      throw err;
    } finally {
      this.activeSub = prevSub;
      this.isFlushing = false;
    }
  }

  private runSubscriber(subId: number): void {
    const e = this.nodeDepsHead[subId];
    if (e === NIL) return;
    const listener = this.nodeFns[subId];
    const dep = this.edgeDep[e];
    const depFlags = this.nodeFlags[dep];
    if ((depFlags & F_NEEDS_CHECK) !== 0) {
      this.refreshComputed(dep, depFlags);
      if (this.nodeDepsHead[subId] !== e || this.nodeFns[subId] !== listener) {
        return;
      }
    }
    const ver = this.nodeVersion[dep];
    if (ver !== this.edgeVer[e]) {
      this.edgeVer[e] = ver;
      listener(this.nodeValues[dep]);
    }
  }
}

export const candidate: CandidateModule = {
  id: 'cand-c-soa',
  name: 'Cand C: Flat TypedArray SoA Kernel',
  architecture:
    'Data-Oriented Flat TypedArray SoA Indexed Push-Pull Kernel (Zero-Link-Object, O(1) Free-Lists, Cursor Edge Reuse)',
  coreEntryFile: 'candidates/cand_c_soa_flat.ts',
  capabilities: {
    ssrIsolated: true,
    exceptionSafeFlush: true,
    undefinedSetSafe: true,
    fineGrainedObjectStore: true,
    optimisticRebase: false,
    stmReadVerify: false,
    incrementalCollection: false,
    tc39Aligned: true,
  },
  createScope(options?: { mode?: 'client' | 'ssr' }): BenchScope {
    return new SoaScope(options?.mode === 'ssr' ? 'ssr' : 'client');
  },
};
