import type {
  BenchScope,
  CandidateModule,
  CollectionHandle,
  ObjectStoreHandle,
  ReadableSignal,
  RowRecord,
  WritableSignal,
} from '../contract.ts';

// ============================================================================
// Candidate E: Lean Scoped Push-Pull Scalar Core + Incremental Z-Set / Top-K
// - Erasable TypeScript only (Node v26 native execution, zero dependencies)
// - Monomorphic V8 class shapes, zero hot-path closure allocations
// - Cursor-based Link reuse + stackless iterative propagation & checkDirty
// - Exception-safe flush, undefined-safe atoms/computeds, SSR isolation
// - Fine-grained ObjectStore (O(1) setKey, lazy immutable snapshot, Proxy track)
// - Differential Z-Set Collection Engine (Chunked B-Tree Active Index +
//   O(1) Top-K boundary pruning, O(log N) updates, O(K) top-K extraction)
// ============================================================================

const F_NONE = 0;
const F_MUTABLE = 1 << 0;
const F_DERIVED = 1 << 1;
const F_WATCHING = 1 << 2;
const F_DIRTY = 1 << 3;
const F_PENDING = 1 << 4;
const F_RUNNING = 1 << 5;
const F_DISPOSED = 1 << 6;
const F_QUEUED = 1 << 7;
const F_ERRORED = 1 << 8;

const BLOCK_TARGET = 128;
const BLOCK_MAX = 256;
const BLOCK_MIN = 16;

const defaultEquals = Object.is;
const NOOP = (): void => {};

class Link {
  version: number;
  dep: SignalNode<any>;
  sub: SignalNode<any>;
  prevSub: Link | undefined;
  nextSub: Link | undefined;
  prevDep: Link | undefined;
  nextDep: Link | undefined;

  constructor(
    version: number,
    dep: SignalNode<any>,
    sub: SignalNode<any>,
    prevSub: Link | undefined,
    nextSub: Link | undefined,
    prevDep: Link | undefined,
    nextDep: Link | undefined,
  ) {
    this.version = version;
    this.dep = dep;
    this.sub = sub;
    this.prevSub = prevSub;
    this.nextSub = nextSub;
    this.prevDep = prevDep;
    this.nextDep = nextDep;
  }
}

class SignalNode<T = any> implements WritableSignal<T> {
  scope: DeltaScope;
  flags: number;
  version: number;
  value: T;
  compute: ((prev?: T) => T) | undefined;
  equals: (a: T, b: T) => boolean;
  listener: ((val: T) => void) | undefined;
  target: SignalNode<any> | undefined;
  deps: Link | undefined;
  depsTail: Link | undefined;
  subs: Link | undefined;
  subsTail: Link | undefined;

  constructor(
    scope: DeltaScope,
    flags: number,
    version: number,
    value: T,
    compute: ((prev?: T) => T) | undefined,
    equals: (a: T, b: T) => boolean,
    listener: ((val: T) => void) | undefined,
    target: SignalNode<any> | undefined,
  ) {
    this.scope = scope;
    this.flags = flags;
    this.version = version;
    this.value = value;
    this.compute = compute;
    this.equals = equals;
    this.listener = listener;
    this.target = target;
    this.deps = undefined;
    this.depsTail = undefined;
    this.subs = undefined;
    this.subsTail = undefined;
  }

  get(): T {
    const scope = this.scope;
    if ((this.flags & (F_DIRTY | F_PENDING | F_RUNNING)) !== 0) {
      scope.pullDerived(this);
    }
    const sub = scope.activeSub;
    if (sub !== undefined) {
      scope.link(this, sub);
    }
    return this.value;
  }

  set(next: T | ((prev: T) => T)): void {
    if ((this.flags & F_MUTABLE) === 0) {
      throw new Error('Cannot set a derived signal.');
    }
    const resolved =
      typeof next === 'function' ? (next as (prev: T) => T)(this.value) : next;
    this.scope.write(this, resolved);
  }
}

// ============================================================================
// Fine-Grained ObjectStore (O(1) setKey + Lazy Immutable Snapshot + Proxy)
// ============================================================================

class ObjectStoreImpl<T extends Record<string, any>> implements ObjectStoreHandle<T> {
  scope: DeltaScope;
  data: Record<string, any>;
  snapshotShared: boolean;
  versionAtom: SignalNode<number>;
  keyAtoms: Map<string | symbol, SignalNode<any>>;
  keyList: (string | symbol)[];
  atomList: SignalNode<any>[];
  keyIndex: Map<string | symbol, number>;
  trackProxy: T | undefined;

  constructor(scope: DeltaScope, initial: T) {
    this.scope = scope;
    this.data = initial;
    this.snapshotShared = true;
    this.versionAtom = new SignalNode<number>(
      scope,
      F_MUTABLE,
      1,
      0,
      undefined,
      defaultEquals,
      undefined,
      undefined,
    );
    this.keyAtoms = new Map();
    this.keyList = [];
    this.atomList = [];
    this.keyIndex = new Map();
    this.trackProxy = undefined;
  }

  get(): T {
    if (this.scope.activeSub !== undefined) {
      this.scope.link(this.versionAtom, this.scope.activeSub);
    }
    this.snapshotShared = true;
    return this.data as T;
  }

  set(updater: (prev: T) => T): void {
    const prev = this.data as T;
    this.snapshotShared = true;
    const next = updater(prev);
    if (Object.is(prev, next)) return;

    this.data = next;
    this.snapshotShared = true;

    const len = this.atomList.length;
    const hasVer = this.versionAtom.subs !== undefined;
    if (len === 0 && !hasVer) return;

    const scope = this.scope;
    const atomList = this.atomList;
    const keyList = this.keyList;

    if (len === 1 && !hasVer) {
      const atom = atomList[0]!;
      const nextVal = (next as any)[keyList[0]!];
      if (!Object.is(atom.value, nextVal)) {
        scope.write(atom, nextVal);
      }
      return;
    }

    scope.beginBatch();
    try {
      for (let i = 0; i < len; i++) {
        const atom = atomList[i]!;
        const nextVal = (next as any)[keyList[i]!];
        if (!Object.is(atom.value, nextVal)) {
          scope.write(atom, nextVal);
        }
      }
      if (hasVer) {
        scope.write(this.versionAtom, this.versionAtom.value + 1);
      }
    } finally {
      scope.endBatch();
    }
  }

  setKey<K extends keyof T>(key: K, value: T[K]): void {
    const k = key as string | symbol;
    const data = this.data;
    if (
      Object.prototype.hasOwnProperty.call(data, k) &&
      Object.is(data[k as any], value)
    ) {
      return;
    }

    if (this.snapshotShared) {
      this.data = { ...data };
      this.snapshotShared = false;
    }
    this.data[k as any] = value;

    const atom = this.keyAtoms.get(k);
    const hasVer = this.versionAtom.subs !== undefined;
    if (atom === undefined && !hasVer) return;

    const scope = this.scope;
    if (atom !== undefined && hasVer) {
      scope.beginBatch();
      try {
        scope.write(atom, value);
        scope.write(this.versionAtom, this.versionAtom.value + 1);
      } finally {
        scope.endBatch();
      }
    } else if (atom !== undefined) {
      scope.write(atom, value);
    } else {
      scope.write(this.versionAtom, this.versionAtom.value + 1);
    }
  }

  getOrCreateKeyAtom(key: string | symbol): SignalNode<any> {
    let atom = this.keyAtoms.get(key);
    if (atom === undefined) {
      atom = new SignalNode<any>(
        this.scope,
        F_MUTABLE,
        1,
        this.data[key as any],
        undefined,
        defaultEquals,
        undefined,
        undefined,
      );
      const idx = this.keyList.length;
      this.keyAtoms.set(key, atom);
      this.keyList.push(key);
      this.atomList.push(atom);
      this.keyIndex.set(key, idx);
    }
    return atom;
  }

  private getTrackProxy(): T {
    if (this.trackProxy !== undefined) return this.trackProxy;
    const store = this;
    const target = Object.create(null);
    this.trackProxy = new Proxy(target, {
      get(_t, prop) {
        const atom = store.getOrCreateKeyAtom(prop);
        return atom.get();
      },
      has(_t, prop) {
        store.versionAtom.get();
        return Object.prototype.hasOwnProperty.call(store.data, prop);
      },
      ownKeys() {
        store.versionAtom.get();
        return Reflect.ownKeys(store.data);
      },
      getOwnPropertyDescriptor(_t, prop) {
        store.versionAtom.get();
        const desc = Reflect.getOwnPropertyDescriptor(store.data, prop);
        if (desc !== undefined) {
          return {
            configurable: true,
            enumerable: desc.enumerable,
            writable: true,
            value: desc.value,
          };
        }
        return undefined;
      },
    }) as T;
    return this.trackProxy;
  }

  private pruneKeyIfUnwatched(atom: SignalNode<any>): void {
    if (atom.subs !== undefined) return;
    // Locate key only if keyAtoms has entries; swap-remove from dense arrays
    // (called only on unsubscribe, never on write hot path)
    const atomList = this.atomList;
    const len = atomList.length;
    for (let i = 0; i < len; i++) {
      if (atomList[i] === atom) {
        const key = this.keyList[i]!;
        const lastIdx = len - 1;
        if (i !== lastIdx) {
          const lastKey = this.keyList[lastIdx]!;
          const lastAtom = atomList[lastIdx]!;
          this.keyList[i] = lastKey;
          atomList[i] = lastAtom;
          this.keyIndex.set(lastKey, i);
        }
        this.keyList.pop();
        atomList.pop();
        this.keyAtoms.delete(key);
        this.keyIndex.delete(key);
        return;
      }
    }
  }

  subscribeField<R>(selector: (s: T) => R, listener: (val: R) => void): () => void {
    if (this.scope.mode === 'ssr') return NOOP;
    const proxy = this.getTrackProxy();
    const derived = new SignalNode<R>(
      this.scope,
      F_DERIVED | F_DIRTY,
      0,
      undefined as unknown as R,
      () => selector(proxy),
      defaultEquals,
      undefined,
      undefined,
    );
    const unsub = this.scope.subscribe(derived, listener);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      unsub();
      if (derived.subs === undefined) {
        // Collect dep atoms before unlinking so unwatched key atoms can be pruned
        const depsToCheck: SignalNode<any>[] = [];
        let link = derived.deps;
        while (link !== undefined) {
          if (link.dep !== this.versionAtom) depsToCheck.push(link.dep);
          link = link.nextDep;
        }
        derived.flags |= F_DISPOSED;
        derived.depsTail = undefined;
        this.scope.endTracking(derived);
        for (let i = 0; i < depsToCheck.length; i++) {
          this.pruneKeyIfUnwatched(depsToCheck[i]!);
        }
      }
    };
  }
}

// ============================================================================
// Differential Z-Set / Chunked B-Tree Active Index + Incremental Top-K Views
// Ordering: score DESC, tie-break id ASC (strict total order on unique id)
// Filter:   row.active && row.score >= threshold  (exact prefix of active index)
// ============================================================================

function compareRowDescScoreAscId(a: RowRecord, b: RowRecord): number {
  const as = a.score;
  const bs = b.score;
  if (as > bs) return -1;
  if (as < bs) return 1;
  return a.id - b.id;
}

function topKArraysEqual(a: RowRecord[], b: RowRecord[]): boolean {
  const len = a.length;
  if (len !== b.length) return false;
  for (let i = 0; i < len; i++) {
    const ra = a[i]!;
    const rb = b[i]!;
    if (ra === rb) continue;
    if (ra.id !== rb.id || ra.score !== rb.score || ra.active !== rb.active) {
      return false;
    }
  }
  return true;
}

class ActiveScoreIndex {
  blocks: RowRecord[][];
  headScores: number[];
  headIds: number[];
  size: number;

  constructor() {
    this.blocks = [];
    this.headScores = [];
    this.headIds = [];
    this.size = 0;
  }

  buildBulk(activeRows: RowRecord[]): void {
    const n = activeRows.length;
    this.size = n;
    this.blocks.length = 0;
    this.headScores.length = 0;
    this.headIds.length = 0;
    if (n === 0) return;

    activeRows.sort(compareRowDescScoreAscId);

    for (let i = 0; i < n; i += BLOCK_TARGET) {
      const end = i + BLOCK_TARGET < n ? i + BLOCK_TARGET : n;
      const blk = activeRows.slice(i, end);
      this.blocks.push(blk);
      const head = blk[0]!;
      this.headScores.push(head.score);
      this.headIds.push(head.id);
    }
  }

  private findBlock(score: number, id: number): number {
    const headScores = this.headScores;
    const headIds = this.headIds;
    let lo = 0;
    let hi = headScores.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      const hs = headScores[mid]!;
      if (hs > score || (hs === score && headIds[mid]! <= id)) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  insert(row: RowRecord): void {
    const score = row.score;
    const id = row.id;
    const blocks = this.blocks;

    if (blocks.length === 0) {
      blocks.push([row]);
      this.headScores.push(score);
      this.headIds.push(id);
      this.size = 1;
      return;
    }

    const bIdx = this.findBlock(score, id);
    const blk = blocks[bIdx]!;

    let lo = 0;
    let hi = blk.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const m = blk[mid]!;
      const ms = m.score;
      if (ms > score || (ms === score && m.id < id)) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    // Zero-allocation insertion into packed array
    const len = blk.length;
    blk.push(row);
    for (let i = len; i > lo; i--) {
      blk[i] = blk[i - 1]!;
    }
    blk[lo] = row;

    if (lo === 0) {
      this.headScores[bIdx] = score;
      this.headIds[bIdx] = id;
    }
    this.size++;

    if (blk.length > BLOCK_MAX) {
      const right = blk.slice(BLOCK_TARGET);
      blk.length = BLOCK_TARGET;
      const rHead = right[0]!;
      const insertAt = bIdx + 1;
      const numBlocks = blocks.length;
      blocks.push(right);
      this.headScores.push(rHead.score);
      this.headIds.push(rHead.id);
      for (let i = numBlocks; i > insertAt; i--) {
        blocks[i] = blocks[i - 1]!;
        this.headScores[i] = this.headScores[i - 1]!;
        this.headIds[i] = this.headIds[i - 1]!;
      }
      blocks[insertAt] = right;
      this.headScores[insertAt] = rHead.score;
      this.headIds[insertAt] = rHead.id;
    }
  }

  remove(row: RowRecord): boolean {
    const blocks = this.blocks;
    if (blocks.length === 0) return false;

    const score = row.score;
    const id = row.id;
    const bIdx = this.findBlock(score, id);
    const blk = blocks[bIdx]!;

    let lo = 0;
    let hi = blk.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const m = blk[mid]!;
      const ms = m.score;
      if (ms === score && m.id === id) {
        const lastIdx = blk.length - 1;
        if (lastIdx === 0) {
          this.removeBlockAt(bIdx);
        } else {
          // Zero-allocation removal from packed array
          for (let i = mid; i < lastIdx; i++) {
            blk[i] = blk[i + 1]!;
          }
          blk.pop();
          if (mid === 0) {
            const newHead = blk[0]!;
            this.headScores[bIdx] = newHead.score;
            this.headIds[bIdx] = newHead.id;
          }
          // Merge underflowing adjacent block to avoid degenerate fragmentation
          if (blk.length < BLOCK_MIN && bIdx + 1 < blocks.length) {
            const nextBlk = blocks[bIdx + 1]!;
            if (blk.length + nextBlk.length <= BLOCK_TARGET) {
              for (let i = 0; i < nextBlk.length; i++) {
                blk.push(nextBlk[i]!);
              }
              this.removeBlockAt(bIdx + 1);
            }
          }
        }
        this.size--;
        return true;
      }
      if (ms > score || (ms === score && m.id < id)) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return false;
  }

  private removeBlockAt(bIdx: number): void {
    const blocks = this.blocks;
    const headScores = this.headScores;
    const headIds = this.headIds;
    const last = blocks.length - 1;
    for (let i = bIdx; i < last; i++) {
      blocks[i] = blocks[i + 1]!;
      headScores[i] = headScores[i + 1]!;
      headIds[i] = headIds[i + 1]!;
    }
    blocks.pop();
    headScores.pop();
    headIds.pop();
  }

  extractTopK(threshold: number, k: number): RowRecord[] {
    if (this.size === 0 || Number.isNaN(threshold) || !(k > 0)) return [];
    const limit = k === Infinity ? this.size : Math.floor(k);
    if (limit <= 0) return [];

    const out: RowRecord[] = [];
    const blocks = this.blocks;
    const headScores = this.headScores;
    const numBlocks = blocks.length;

    for (let b = 0; b < numBlocks; b++) {
      if (headScores[b]! < threshold) break;
      const blk = blocks[b]!;
      const len = blk.length;
      for (let i = 0; i < len; i++) {
        const row = blk[i]!;
        if (row.score < threshold) return out;
        out.push(row);
        if (out.length === limit) return out;
      }
    }
    return out;
  }
}

class TopKView {
  threshold: number;
  limit: number;
  listener: (rows: RowRecord[]) => void;
  current: RowRecord[];
  dirty: boolean;
  disposed: boolean;

  constructor(
    threshold: number,
    limit: number,
    listener: (rows: RowRecord[]) => void,
    initial: RowRecord[],
  ) {
    this.threshold = threshold;
    this.limit = limit;
    this.listener = listener;
    this.current = initial;
    this.dirty = false;
    this.disposed = false;
  }
}

class DeltaCollection implements CollectionHandle {
  scope: DeltaScope;
  rows: Map<number, RowRecord>;
  index: ActiveScoreIndex;
  views: TopKView[];
  queuedInBatch: boolean;

  constructor(scope: DeltaScope, initial: RowRecord[]) {
    this.scope = scope;
    this.rows = new Map();
    this.index = new ActiveScoreIndex();
    this.views = [];
    this.queuedInBatch = false;

    const len = initial.length;
    if (len > 0) {
      for (let i = 0; i < len; i++) {
        const r = initial[i]!;
        const copy: RowRecord = { id: r.id, score: r.score, active: r.active };
        this.rows.set(copy.id, copy);
      }
      const activeRows: RowRecord[] = [];
      for (const row of this.rows.values()) {
        if (row.active && !Number.isNaN(row.score)) {
          activeRows.push(row);
        }
      }
      if (activeRows.length > 0) {
        this.index.buildBulk(activeRows);
      }
    }
  }

  insertRow(row: RowRecord): void {
    const newRow: RowRecord = {
      id: row.id,
      score: row.score,
      active: row.active,
    };
    const oldRow = this.rows.get(newRow.id);
    if (
      oldRow !== undefined &&
      oldRow.score === newRow.score &&
      oldRow.active === newRow.active
    ) {
      return;
    }

    this.rows.set(newRow.id, newRow);

    if (oldRow !== undefined && oldRow.active && !Number.isNaN(oldRow.score)) {
      this.index.remove(oldRow);
    }
    if (newRow.active && !Number.isNaN(newRow.score)) {
      this.index.insert(newRow);
    }

    if (this.views.length > 0) {
      this.applyDeltaToViews(oldRow, newRow);
    }
  }

  updateRow(id: number, patch: Partial<RowRecord>): void {
    const oldRow = this.rows.get(id);
    if (oldRow === undefined) return;

    const nextId = patch.id !== undefined ? patch.id : oldRow.id;
    const nextScore = patch.score !== undefined ? patch.score : oldRow.score;
    const nextActive = patch.active !== undefined ? patch.active : oldRow.active;

    if (
      nextId === oldRow.id &&
      Object.is(nextScore, oldRow.score) &&
      nextActive === oldRow.active
    ) {
      return;
    }

    const newRow: RowRecord = {
      id: nextId,
      score: nextScore,
      active: nextActive,
    };

    let replacedRow: RowRecord | undefined;
    if (nextId !== id) {
      this.rows.delete(id);
      replacedRow = this.rows.get(nextId);
      if (
        replacedRow !== undefined &&
        replacedRow.active &&
        !Number.isNaN(replacedRow.score)
      ) {
        this.index.remove(replacedRow);
      }
    }
    this.rows.set(nextId, newRow);

    const oldIndexed = oldRow.active && !Number.isNaN(oldRow.score);
    const newIndexed = newRow.active && !Number.isNaN(newRow.score);

    if (oldIndexed) {
      this.index.remove(oldRow);
    }
    if (newIndexed) {
      this.index.insert(newRow);
    }

    if (this.views.length > 0) {
      if (replacedRow !== undefined) {
        this.scope.beginBatch();
        try {
          this.applyDeltaToViews(replacedRow, undefined);
          this.applyDeltaToViews(oldRow, newRow);
        } finally {
          this.scope.endBatch();
        }
      } else {
        this.applyDeltaToViews(oldRow, newRow);
      }
    }
  }

  getTopK(threshold: number, k: number): RowRecord[] {
    return this.index.extractTopK(threshold, k);
  }

  subscribeTopK(
    threshold: number,
    k: number,
    listener: (rows: RowRecord[]) => void,
  ): () => void {
    if (this.scope.mode === 'ssr') return NOOP;
    const limit =
      Number.isNaN(threshold) || !(k > 0)
        ? 0
        : k === Infinity
          ? Infinity
          : Math.floor(k);
    const initial = this.index.extractTopK(threshold, limit);
    const view = new TopKView(threshold, limit, listener, initial);
    this.views.push(view);

    return () => {
      if (view.disposed) return;
      view.disposed = true;
      const views = this.views;
      const idx = views.indexOf(view);
      if (idx !== -1) {
        const last = views.length - 1;
        for (let i = idx; i < last; i++) {
          views[i] = views[i + 1]!;
        }
        views.pop();
      }
    };
  }

  private couldDeltaAffectView(
    view: TopKView,
    oldRow: RowRecord | undefined,
    newRow: RowRecord | undefined,
  ): boolean {
    const limit = view.limit;
    if (limit <= 0) return false;
    const threshold = view.threshold;
    const cur = view.current;
    const len = cur.length;

    const oldMatches =
      oldRow !== undefined && oldRow.active && oldRow.score >= threshold;
    const newMatches =
      newRow !== undefined && newRow.active && newRow.score >= threshold;

    if (!oldMatches && !newMatches) return false;
    if (len < limit) return true;

    const last = cur[len - 1]!;
    const lastScore = last.score;
    const lastId = last.id;

    if (oldMatches) {
      const os = oldRow!.score;
      if (os > lastScore || (os === lastScore && oldRow!.id <= lastId)) {
        return true;
      }
    }
    if (newMatches) {
      const ns = newRow!.score;
      if (ns > lastScore || (ns === lastScore && newRow!.id < lastId)) {
        return true;
      }
    }
    return false;
  }

  private applyDeltaToViews(
    oldRow: RowRecord | undefined,
    newRow: RowRecord | undefined,
  ): void {
    const views = this.views;
    const len = views.length;
    const batching = this.scope.batchDepth > 0 || this.scope.isFlushing;

    if (batching) {
      let anyDirty = false;
      for (let i = 0; i < len; i++) {
        const view = views[i]!;
        if (!view.disposed && !view.dirty) {
          if (this.couldDeltaAffectView(view, oldRow, newRow)) {
            view.dirty = true;
            anyDirty = true;
          }
        }
      }
      if (anyDirty && !this.queuedInBatch) {
        this.queuedInBatch = true;
        this.scope.pendingCollections.push(this);
      }
      return;
    }

    // Immediate synchronous path (outside batch)
    let firstError: unknown;
    let hasError = false;
    // Snapshot views only when > 1 view so listener unsubscribe cannot skip siblings
    if (len === 1) {
      const view = views[0]!;
      if (!view.disposed && this.couldDeltaAffectView(view, oldRow, newRow)) {
        const next = this.index.extractTopK(view.threshold, view.limit);
        if (!topKArraysEqual(view.current, next)) {
          view.current = next;
          const prevSub = this.scope.activeSub;
          this.scope.activeSub = undefined;
          try {
            view.listener(next);
          } finally {
            this.scope.activeSub = prevSub;
          }
        }
      }
      return;
    }

    const snapshot = views.slice();
    for (let i = 0; i < snapshot.length; i++) {
      const view = snapshot[i]!;
      if (view.disposed) continue;
      if (!this.couldDeltaAffectView(view, oldRow, newRow)) continue;
      const next = this.index.extractTopK(view.threshold, view.limit);
      if (!topKArraysEqual(view.current, next)) {
        view.current = next;
        const prevSub = this.scope.activeSub;
        this.scope.activeSub = undefined;
        try {
          view.listener(next);
        } catch (err) {
          if (!hasError) {
            firstError = err;
            hasError = true;
          }
        } finally {
          this.scope.activeSub = prevSub;
        }
      }
    }
    if (hasError) throw firstError;
  }

  flushDirtyViews(): void {
    this.queuedInBatch = false;
    const views = this.views;
    if (views.length === 0) return;

    const snapshot = views.length === 1 ? undefined : views.slice();
    const list = snapshot !== undefined ? snapshot : views;
    const len = list.length;

    let firstError: unknown;
    let hasError = false;

    for (let i = 0; i < len; i++) {
      const view = list[i]!;
      if (!view.dirty) continue;
      view.dirty = false;
      if (view.disposed) continue;

      const next = this.index.extractTopK(view.threshold, view.limit);
      if (!topKArraysEqual(view.current, next)) {
        view.current = next;
        const prevSub = this.scope.activeSub;
        this.scope.activeSub = undefined;
        try {
          view.listener(next);
        } catch (err) {
          if (!hasError) {
            firstError = err;
            hasError = true;
          }
        } finally {
          this.scope.activeSub = prevSub;
        }
      }
    }
    if (hasError) throw firstError;
  }
}

// ============================================================================
// Scoped Push-Pull Reactive Core
// ============================================================================

class DeltaScope implements BenchScope {
  mode: 'client' | 'ssr';
  activeSub: SignalNode<any> | undefined;
  batchDepth: number;
  isFlushing: boolean;

  syncQueue: SignalNode<any>[];
  pendingCollections: DeltaCollection[];
  propNodes: SignalNode<any>[];
  checkStack: Link[];

  hydratables: Map<string, SignalNode<any>>;
  hydratedBuffer: Map<string, unknown> | undefined;

  constructor(mode: 'client' | 'ssr') {
    this.mode = mode;
    this.activeSub = undefined;
    this.batchDepth = 0;
    this.isFlushing = false;
    this.syncQueue = [];
    this.pendingCollections = [];
    this.propNodes = [];
    this.checkStack = [];
    this.hydratables = new Map();
    this.hydratedBuffer = undefined;
  }

  atom<T>(
    initial: T,
    options?: { equals?: (a: T, b: T) => boolean; key?: string },
  ): WritableSignal<T> {
    let initVal = initial;
    const key = options !== undefined ? options.key : undefined;
    if (
      key !== undefined &&
      this.hydratedBuffer !== undefined &&
      this.hydratedBuffer.has(key)
    ) {
      initVal = this.hydratedBuffer.get(key) as T;
      this.hydratedBuffer.delete(key);
    }

    const eq =
      options !== undefined && options.equals !== undefined
        ? options.equals
        : defaultEquals;

    const node = new SignalNode<T>(
      this,
      F_MUTABLE,
      1,
      initVal,
      undefined,
      eq,
      undefined,
      undefined,
    );

    if (key !== undefined) {
      this.hydratables.set(key, node);
    }
    return node;
  }

  computed<T>(
    fn: (prev?: T) => T,
    options?: { equals?: (a: T, b: T) => boolean },
  ): ReadableSignal<T> {
    const eq =
      options !== undefined && options.equals !== undefined
        ? options.equals
        : defaultEquals;

    return new SignalNode<T>(
      this,
      F_DERIVED | F_DIRTY,
      0,
      undefined as unknown as T,
      fn,
      eq,
      undefined,
      undefined,
    );
  }

  subscribe<T>(sig: ReadableSignal<T>, listener: (val: T) => void): () => void {
    if (this.mode === 'ssr') return NOOP;
    const target = sig as SignalNode<T>;
    const watcher = new SignalNode<T>(
      this,
      F_WATCHING,
      0,
      undefined as unknown as T,
      undefined,
      defaultEquals,
      listener,
      target,
    );

    const prevSub = this.activeSub;
    this.activeSub = watcher;
    watcher.depsTail = undefined;
    try {
      target.get();
    } finally {
      this.activeSub = prevSub;
      this.endTracking(watcher);
    }

    return () => {
      if ((watcher.flags & F_DISPOSED) !== 0) return;
      watcher.flags |= F_DISPOSED;
      watcher.depsTail = undefined;
      this.endTracking(watcher);
      watcher.listener = undefined;
      watcher.target = undefined;
    };
  }

  beginBatch(): void {
    this.batchDepth++;
  }

  endBatch(): void {
    if (
      --this.batchDepth === 0 &&
      (this.syncQueue.length > 0 || this.pendingCollections.length > 0)
    ) {
      this.flushAll();
    }
  }

  batch<R>(fn: () => R): R {
    this.batchDepth++;
    let failed = false;
    try {
      return fn();
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      if (
        --this.batchDepth === 0 &&
        (this.syncQueue.length > 0 || this.pendingCollections.length > 0)
      ) {
        if (failed) {
          try {
            this.flushAll();
          } catch {
            // Preserve the error thrown by fn() while keeping queues clean
          }
        } else {
          this.flushAll();
        }
      }
    }
  }

  createObjectStore<T extends Record<string, any>>(initial: T): ObjectStoreHandle<T> {
    return new ObjectStoreImpl<T>(this, initial);
  }

  dehydrate(): Record<string, unknown> {
    const snapshot: Record<string, unknown> = {};
    for (const [key, node] of this.hydratables) {
      snapshot[key] = node.value;
    }
    return snapshot;
  }

  hydrate(data: Record<string, unknown>): void {
    const keys = Object.keys(data);
    if (keys.length === 0) return;

    this.beginBatch();
    try {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        const val = data[key];
        const node = this.hydratables.get(key);
        if (node !== undefined) {
          this.write(node, val);
        } else {
          if (this.hydratedBuffer === undefined) {
            this.hydratedBuffer = new Map();
          }
          this.hydratedBuffer.set(key, val);
        }
      }
    } finally {
      this.endBatch();
    }
  }

  createCollection(initial: RowRecord[]): CollectionHandle {
    return new DeltaCollection(this, initial);
  }

  // --------------------------------------------------------------------------
  // Internal Graph Engine (Cursor Link Reuse + Stackless Push/Pull)
  // --------------------------------------------------------------------------

  pullDerived(node: SignalNode<any>): void {
    const flags = node.flags;
    if ((flags & F_RUNNING) !== 0) {
      throw new Error('Circular dependency detected in computed signal.');
    }
    if ((flags & F_DIRTY) !== 0) {
      this.updateDerived(node);
    } else if ((flags & F_PENDING) !== 0) {
      node.flags = flags | F_RUNNING;
      let dirty = false;
      try {
        dirty = this.checkDirty(node);
      } finally {
        node.flags &= ~F_RUNNING;
      }
      if (dirty) {
        this.updateDerived(node);
      } else {
        node.flags &= ~F_PENDING;
      }
    }
  }

  write<T>(node: SignalNode<T>, next: T): void {
    if (node.equals(node.value, next)) return;
    node.value = next;
    node.version++;

    if (node.subs !== undefined) {
      this.propagate(node);
      if (this.batchDepth === 0 && this.syncQueue.length > 0) {
        this.flushAll();
      }
    }
  }

  link(dep: SignalNode<any>, sub: SignalNode<any>): void {
    const prevDep = sub.depsTail;
    // Fast-path 1: immediate duplicate read
    if (prevDep !== undefined && prevDep.dep === dep) {
      prevDep.version = dep.version;
      return;
    }

    // Fast-path 2: same dependency order as previous run (steady-state 0-alloc)
    const nextDep = prevDep !== undefined ? prevDep.nextDep : sub.deps;
    if (nextDep !== undefined && nextDep.dep === dep) {
      nextDep.version = dep.version;
      sub.depsTail = nextDep;
      return;
    }

    // Fallback 1: earlier duplicate read in this run
    let scan = prevDep !== undefined ? prevDep.prevDep : undefined;
    while (scan !== undefined) {
      if (scan.dep === dep) {
        scan.version = dep.version;
        return;
      }
      scan = scan.prevDep;
    }

    // Fallback 2: reordered existing dependency later in stale suffix -> reuse
    let reuse = nextDep !== undefined ? nextDep.nextDep : undefined;
    while (reuse !== undefined) {
      if (reuse.dep === dep) {
        const rPrev = reuse.prevDep;
        const rNext = reuse.nextDep;
        if (rPrev !== undefined) rPrev.nextDep = rNext;
        if (rNext !== undefined) rNext.prevDep = rPrev;

        reuse.prevDep = prevDep;
        reuse.nextDep = nextDep;
        if (prevDep !== undefined) prevDep.nextDep = reuse;
        else sub.deps = reuse;
        if (nextDep !== undefined) nextDep.prevDep = reuse;

        reuse.version = dep.version;
        sub.depsTail = reuse;
        return;
      }
      reuse = reuse.nextDep;
    }

    // Allocate new Link
    const newLink = new Link(
      dep.version,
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

  endTracking(sub: SignalNode<any>): void {
    const tail = sub.depsTail;
    let stale = tail !== undefined ? tail.nextDep : sub.deps;
    if (stale === undefined) return;

    if (tail !== undefined) tail.nextDep = undefined;
    else sub.deps = undefined;

    while (stale !== undefined) {
      const next: Link | undefined = stale.nextDep;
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
      stale = next;
    }
  }

  private propagate(source: SignalNode<any>): void {
    const nodes = this.propNodes;
    const queue = this.syncQueue;

    // Inline first hop from source (F_DIRTY) to avoid push/pop on 1-hop fast path
    let top = 0;
    let link = source.subs;
    while (link !== undefined) {
      const sub = link.sub;
      const prev = sub.flags;
      if ((prev & F_DISPOSED) === 0) {
        const alreadyMarked =
          (prev & (F_DIRTY | F_PENDING)) !== 0 && (prev & F_ERRORED) === 0;
        const nextFlags = (prev & ~F_ERRORED) | F_DIRTY;
        sub.flags = nextFlags;

        if ((nextFlags & F_WATCHING) !== 0) {
          if ((nextFlags & F_QUEUED) === 0) {
            sub.flags = nextFlags | F_QUEUED;
            queue.push(sub);
          }
        } else if (!alreadyMarked && (nextFlags & F_DERIVED) !== 0) {
          nodes[top++] = sub;
        }
      }
      link = link.nextSub;
    }

    // Subsequent hops always propagate F_PENDING iteratively (stackless)
    while (top > 0) {
      const curr = nodes[--top]!;
      nodes[top] = undefined as any;
      let subLink = curr.subs;

      while (subLink !== undefined) {
        const sub = subLink.sub;
        const prev = sub.flags;
        if ((prev & F_DISPOSED) === 0) {
          const alreadyMarked =
            (prev & (F_DIRTY | F_PENDING)) !== 0 && (prev & F_ERRORED) === 0;
          const nextFlags = (prev & ~F_ERRORED) | F_PENDING;
          sub.flags = nextFlags;

          if ((nextFlags & F_WATCHING) !== 0) {
            if ((nextFlags & F_QUEUED) === 0) {
              sub.flags = nextFlags | F_QUEUED;
              queue.push(sub);
            }
          } else if (!alreadyMarked && (nextFlags & F_DERIVED) !== 0) {
            nodes[top++] = sub;
          }
        }
        subLink = subLink.nextSub;
      }
    }
  }

  checkDirty(root: SignalNode<any>): boolean {
    const stack = this.checkStack;
    const base = stack.length;
    let currLink = root.deps;

    try {
      while (currLink !== undefined) {
        const dep = currLink.dep;
        const dFlags = dep.flags;
        if ((dFlags & F_DERIVED) !== 0) {
          if ((dFlags & F_RUNNING) !== 0) {
            throw new Error('Circular dependency detected during verification.');
          }
          if ((dFlags & F_DIRTY) !== 0) {
            this.updateDerived(dep);
          } else if ((dFlags & F_PENDING) !== 0) {
            if (dep.deps !== undefined) {
              stack.push(currLink);
              currLink = dep.deps;
              continue;
            }
            dep.flags = dFlags & ~F_PENDING;
          }
        }

        if (dep.version !== currLink.version) {
          if (stack.length === base) return true;
          let earlyCutoff = false;
          while (stack.length > base) {
            const parentLink = stack.pop()!;
            const parentDep = parentLink.dep;
            this.updateDerived(parentDep);
            if (parentDep.version === parentLink.version) {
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
    } catch (err) {
      for (let i = base; i < stack.length; i++) {
        stack[i]!.dep.flags |= F_ERRORED;
      }
      throw err;
    } finally {
      stack.length = base;
    }
  }

  updateDerived<T>(node: SignalNode<T>): void {
    const prevSub = this.activeSub;
    this.activeSub = node;
    node.flags |= F_RUNNING;
    node.depsTail = undefined;

    try {
      const next = node.compute!(node.value);
      node.flags &= ~(F_DIRTY | F_PENDING | F_ERRORED);
      if (node.version === 0 || !node.equals(node.value, next)) {
        node.value = next;
        node.version++;
      }
    } catch (err) {
      node.flags |= F_ERRORED;
      throw err;
    } finally {
      node.flags &= ~F_RUNNING;
      this.activeSub = prevSub;
      this.endTracking(node);
    }
  }

  private runWatcher(watcher: SignalNode<any>): void {
    const flags = watcher.flags;
    if ((flags & F_DISPOSED) !== 0) return;

    const target = watcher.target!;
    let needsRun = false;

    if ((flags & F_DIRTY) !== 0) {
      if ((target.flags & F_DERIVED) !== 0) {
        if ((target.flags & F_DIRTY) !== 0) {
          this.updateDerived(target);
        } else if ((target.flags & F_PENDING) !== 0) {
          if (this.checkDirty(target)) this.updateDerived(target);
          else target.flags &= ~F_PENDING;
        }
        needsRun = target.version !== watcher.deps!.version;
      } else {
        needsRun = true;
      }
    } else if ((flags & F_PENDING) !== 0) {
      needsRun = this.checkDirty(watcher);
    }

    watcher.flags &= ~(F_DIRTY | F_PENDING);
    if (!needsRun) return;

    const depLink = watcher.deps;
    if (depLink !== undefined) {
      depLink.version = target.version;
    }
    const val = target.value;
    const prevSub = this.activeSub;
    this.activeSub = undefined;
    try {
      watcher.listener!(val);
    } finally {
      this.activeSub = prevSub;
    }
  }

  private flushAll(): void {
    if (this.isFlushing) return;
    this.isFlushing = true;

    let firstError: unknown;
    let hasError = false;

    const queue = this.syncQueue;
    const cols = this.pendingCollections;

    try {
      while (queue.length > 0 || cols.length > 0) {
        if (queue.length > 0) {
          let idx = 0;
          while (idx < queue.length) {
            const watcher = queue[idx++]!;
            watcher.flags &= ~F_QUEUED;
            try {
              this.runWatcher(watcher);
            } catch (err) {
              if (!hasError) {
                firstError = err;
                hasError = true;
              }
            }
          }
          queue.length = 0;
        }

        if (cols.length > 0) {
          let cIdx = 0;
          while (cIdx < cols.length) {
            const col = cols[cIdx++]!;
            try {
              col.flushDirtyViews();
            } catch (err) {
              if (!hasError) {
                firstError = err;
                hasError = true;
              }
            }
          }
          cols.length = 0;
        }
      }
    } finally {
      queue.length = 0;
      cols.length = 0;
      this.isFlushing = false;
    }

    if (hasError) throw firstError;
  }
}

export const candidate: CandidateModule = {
  id: 'cand-e-delta',
  name: 'Cand E: Hybrid Delta/Incremental Core',
  architecture:
    'Scoped Push-Pull Scalar Core (Cursor Link-Reuse + Stackless Propagation) + Differential Z-Set / Chunked B-Tree Top-K Collection Engine',
  coreEntryFile: 'candidates/cand_e_delta_hybrid.ts',
  capabilities: {
    ssrIsolated: true,
    exceptionSafeFlush: true,
    undefinedSetSafe: true,
    fineGrainedObjectStore: true,
    optimisticRebase: false,
    stmReadVerify: false,
    incrementalCollection: true,
    tc39Aligned: true,
  },
  createScope(options?: { mode?: 'client' | 'ssr' }): BenchScope {
    return new DeltaScope(options?.mode ?? 'client');
  },
};
