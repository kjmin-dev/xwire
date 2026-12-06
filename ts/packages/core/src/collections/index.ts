import { F_EXTERNAL, F_MUTABLE } from '../core/flags.ts';
import {
  AtomNode,
  emitAtom,
  endBatch,
  linkDep,
  propagate,
  resolveScope,
  scheduleFlushHook,
  type ScopeImpl,
} from '../core/internal.ts';
import type {
  Computed,
  ReactiveScope,
  Subscriber,
  Unsubscribe,
  WritableSignal,
} from '../core/types.ts';

export interface CollectionOptions<T, K = number> {
  getId: (item: T) => K;
  compare: (a: T, b: T) => number;
  filter?: (item: T) => boolean;
  initial?: Iterable<T> | readonly T[];
  scope?: ReactiveScope;
}

export interface TopKOptions<T> {
  filter?: (item: T) => boolean;
}

export interface Collection<T, K = number> {
  readonly size: number;
  readonly indexedSize: number;
  get(id: K): T | undefined;
  has(id: K): boolean;
  insert(item: T): void;
  insertMany(items: Iterable<T> | readonly T[]): void;
  upsert(item: T): void;
  upsertMany(items: Iterable<T> | readonly T[]): void;
  update(id: K, patchOrUpdater: Partial<T> | ((prev: T) => T)): boolean;
  delete(id: K): boolean;
  clear(): void;
  topK(k: number, options?: TopKOptions<T>): Computed<readonly T[]>;
  getTopK(k: number, options?: TopKOptions<T>): readonly T[];
  subscribeTopK(
    k: number,
    listener: Subscriber<readonly T[]>,
    options?: TopKOptions<T>,
  ): Unsubscribe;
}

/** A queryable index with reactive windows, point queries and reconfiguration. */
export interface QueryCollection<T, K = number> extends Collection<T, K> {
  readonly sizeSignal: Computed<number>;
  readonly indexedSizeSignal: Computed<number>;
  getSignal(id: K): Computed<T | undefined>;
  hasSignal(id: K): Computed<boolean>;
  range(offset: number, limit: number, options?: TopKOptions<T>): Computed<readonly T[]>;
  getRange(offset: number, limit: number, options?: TopKOptions<T>): readonly T[];
  values(): IterableIterator<T>;
  [Symbol.iterator](): IterableIterator<T>;
  setFilter(filter?: (item: T) => boolean): void;
  setCompare(compare: (a: T, b: T) => number): void;
}

const BLOCK_TARGET = 128;
const BLOCK_MAX = 256;
const BLOCK_MIN = 32;
const MAX_TOPK_CACHE = 64;
const EMPTY: readonly never[] = /* @__PURE__ */ Object.freeze([]);

function cmpKeys<K>(col: CollectionImpl<any, K>, a: K, b: K): number {
  if (a === b) return 0;
  if (typeof a === 'number' && typeof b === 'number') {
    if (a < b) return -1;
    if (a > b) return 1;
    const aNan = a !== a;
    const bNan = b !== b;
    return aNan === bNan ? 0 : aNan ? 1 : -1;
  }
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : 1;
  if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : 1;
  let m = col._ko;
  if (!m) col._ko = m = new Map<K, number>();
  let ia = m.get(a);
  if (ia === undefined) m.set(a, (ia = ++col._ks));
  let ib = m.get(b);
  if (ib === undefined) m.set(b, (ib = ++col._ks));
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

function totalCmp<T, K>(col: CollectionImpl<T, K>, a: T, b: T): number {
  const d = col._cmp(a, b);
  if (d < 0) return -1;
  if (d > 0) return 1;
  return cmpKeys(col, col._gid(a), col._gid(b));
}

function findBlock<T, K>(col: CollectionImpl<T, K>, item: T): number {
  const hs = col._hs;
  const cmp = col._cmp;
  let lo = 0;
  let hi = hs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const h = hs[mid]!;
    const d = cmp(h, item);
    const c = d < 0 ? -1 : d > 0 ? 1 : cmpKeys(col, col._gid(h), col._gid(item));
    if (c <= 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi < 0 ? 0 : hi;
}

function lowerBound<T, K>(col: CollectionImpl<T, K>, blk: readonly T[], item: T): number {
  const cmp = col._cmp;
  let lo = 0;
  let hi = blk.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const b = blk[mid]!;
    const d = cmp(b, item);
    const c = d < 0 ? -1 : d > 0 ? 1 : cmpKeys(col, col._gid(b), col._gid(item));
    if (c < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function indexInsert<T, K>(col: CollectionImpl<T, K>, item: T): void {
  const bs = col._bs;
  const hs = col._hs;
  if (bs.length === 0) {
    bs.push([item]);
    hs.push(item);
    col._in++;
    return;
  }
  const bi = findBlock(col, item);
  const blk = bs[bi]!;
  const pos = lowerBound(col, blk, item);
  if (pos === blk.length) blk.push(item);
  else blk.splice(pos, 0, item);
  if (pos === 0) hs[bi] = item;
  col._in++;
  if (blk.length > BLOCK_MAX) {
    const right = blk.splice(blk.length >>> 1);
    bs.splice(bi + 1, 0, right);
    hs.splice(bi + 1, 0, right[0]!);
  }
}

function indexRemove<T, K>(col: CollectionImpl<T, K>, item: T): void {
  const bs = col._bs;
  if (bs.length === 0) return;
  const bi = findBlock(col, item);
  const blk = bs[bi]!;
  const pos = lowerBound(col, blk, item);
  if (pos >= blk.length || totalCmp(col, blk[pos]!, item) !== 0) return;
  removeAt(col, bi, pos);
}

function removeAt<T, K>(col: CollectionImpl<T, K>, bi: number, pos: number): void {
  const bs = col._bs;
  const hs = col._hs;
  const blk = bs[bi]!;
  blk.splice(pos, 1);
  col._in--;
  if (blk.length === 0) {
    bs.splice(bi, 1);
    hs.splice(bi, 1);
    return;
  }
  if (pos === 0) hs[bi] = blk[0]!;
  if (blk.length < BLOCK_MIN && bs.length > 1) {
    if (bi + 1 < bs.length) {
      const right = bs[bi + 1]!;
      if (blk.length + right.length <= BLOCK_MAX) {
        for (let i = 0; i < right.length; i++) blk.push(right[i]!);
        bs.splice(bi + 1, 1);
        hs.splice(bi + 1, 1);
        return;
      }
    }
    if (bi > 0) {
      const left = bs[bi - 1]!;
      if (left.length + blk.length <= BLOCK_MAX) {
        for (let i = 0; i < blk.length; i++) left.push(blk[i]!);
        bs.splice(bi, 1);
        hs.splice(bi, 1);
      }
    }
  }
}

function buildBulkIndex<T, K>(col: CollectionImpl<T, K>, items: T[]): void {
  const cmp = col._cmp;
  const gid = col._gid;
  items.sort((a, b) => {
    const d = cmp(a, b);
    if (d < 0) return -1;
    if (d > 0) return 1;
    return cmpKeys(col, gid(a), gid(b));
  });
  const bs = col._bs;
  const hs = col._hs;
  for (let i = 0; i < items.length; i += BLOCK_TARGET) {
    const blk = items.slice(i, i + BLOCK_TARGET);
    bs.push(blk);
    hs.push(blk[0]!);
  }
  col._in = items.length;
}

function normK(k: number): number {
  return k > 0 ? Math.floor(k) : 0;
}

function extractTopK<T, K>(
  col: CollectionImpl<T, K>,
  k: number,
  ef: ((item: T) => boolean) | undefined,
): readonly T[] {
  return extractRange(col, 0, k, ef);
}

function extractRange<T, K>(
  col: CollectionImpl<T, K>,
  offset: number,
  limit: number,
  filter?: (item: T) => boolean,
): readonly T[] {
  if (limit === 0 || offset >= col._in) return EMPTY;
  const out: T[] = [];
  for (const block of col._bs) {
    if (!filter && offset >= block.length) {
      offset -= block.length;
      continue;
    }
    const start = filter ? 0 : offset;
    if (!filter) offset = 0;
    for (let i = start; i < block.length; i++) {
      const item = block[i]!;
      if (filter && !filter(item)) continue;
      if (offset > 0) {
        offset--;
        continue;
      }
      out.push(item);
      if (out.length === limit) return out;
    }
  }
  return out.length === 0 ? EMPTY : out;
}

function arrEq<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  const n = a.length;
  if (n !== b.length) return false;
  for (let i = 0; i < n; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function syncView<T, K>(col: CollectionImpl<T, K>, view: TopKSignal<T, K>, emit: boolean): void {
  const next = extractTopK(col, view._k, view._fl);
  view._d = false;
  view._rv = col._ver;
  if (arrEq(view._val, next)) return;
  if (emit) {
    emitAtom(view, next);
  } else {
    view._val = next;
    view._version++;
  }
}

function couldAffect<T, K>(
  col: CollectionImpl<T, K>,
  view: TopKSignal<T, K>,
  oldItem: T | undefined,
  newItem: T | undefined,
  oldIn: boolean,
  newIn: boolean,
): boolean {
  const k = view._k;
  if (k <= 0) return false;
  const ef = view._fl;
  const om = oldIn && (ef === undefined || ef(oldItem!));
  const nm = newIn && (ef === undefined || ef(newItem!));
  if (!om && !nm) return false;
  const cur = view._val;
  if (cur.length < k) return true;
  const boundary = cur[k - 1]!;
  if (om && totalCmp(col, oldItem!, boundary) <= 0) return true;
  if (nm && totalCmp(col, newItem!, boundary) < 0) return true;
  return false;
}

function markDirtyBatch<T, K>(col: CollectionImpl<T, K>, view: TopKSignal<T, K>): void {
  if (!view._d) {
    view._d = true;
    if (view._subs) propagate(view, view._subs, col._sc);
  }
  if (!col._fs) {
    col._fs = true;
    scheduleFlushHook(col._sc, col._fb);
  }
}

function notifyDelta<T, K>(
  col: CollectionImpl<T, K>,
  oldItem: T | undefined,
  newItem: T | undefined,
  oldIn: boolean,
  newIn: boolean,
): void {
  const wv = col._wv;
  if (wv.size === 0) return;
  const sc = col._sc;
  if (sc._batchDepth === 0) {
    if (wv.size === 1) {
      for (const v of wv) {
        if (couldAffect(col, v, oldItem, newItem, oldIn, newIn)) syncView(col, v, true);
      }
      return;
    }
    sc._batchDepth++;
    try {
      for (const v of wv) {
        if (couldAffect(col, v, oldItem, newItem, oldIn, newIn)) syncView(col, v, true);
      }
    } finally {
      endBatch(sc);
    }
    return;
  }
  for (const v of wv) {
    if (!v._d && couldAffect(col, v, oldItem, newItem, oldIn, newIn)) {
      markDirtyBatch(col, v);
    }
  }
}

function notifyAll<T, K>(col: CollectionImpl<T, K>): void {
  const wv = col._wv;
  if (wv.size === 0) return;
  const sc = col._sc;
  if (sc._batchDepth === 0) {
    if (wv.size === 1) {
      for (const v of wv) syncView(col, v, true);
      return;
    }
    sc._batchDepth++;
    try {
      for (const v of wv) syncView(col, v, true);
    } finally {
      endBatch(sc);
    }
    return;
  }
  for (const v of wv) markDirtyBatch(col, v);
}

function populateBulk<T, K>(col: CollectionImpl<T, K>, items: Iterable<T>): void {
  for (const item of items) col._by.set(col._gid(item), item);
  const indexed: T[] = [];
  for (const item of col._by.values()) {
    if (!col._fl || col._fl(item)) indexed.push(item);
  }
  buildBulkIndex(col, indexed);
}

const UNSET = /* @__PURE__ */ Symbol();
type BatchOp<T, K> = [K, T | typeof UNSET, T | typeof UNSET, boolean, boolean];

function replaceSameIdRaw<T, K>(
  col: CollectionImpl<T, K>,
  id: K,
  prev: T,
  next: T,
  oldIn: boolean,
  newIn: boolean,
): void {
  if (oldIn && newIn) {
    let bi = findBlock(col, prev);
    const block = col._bs[bi]!;
    let pos = lowerBound(col, block, prev);
    if (totalCmp(col, prev, next) === 0) {
      block[pos] = next;
      if (pos === 0) col._hs[bi] = next;
    } else {
      // Finish every comparison before removing the old row. Insertion can shift
      // its position by one and split at most one block.
      indexInsert(col, next);
      if (col._bs[bi] !== block) bi++;
      const row = pos < block.length ? block[pos] : col._bs[bi + 1]![pos - block.length];
      if (!Object.is(row, prev)) pos++;
      if (pos >= block.length) {
        pos -= block.length;
        bi++;
      }
      removeAt(col, bi, pos);
    }
  } else if (oldIn) {
    indexRemove(col, prev);
  } else if (newIn) {
    indexInsert(col, next);
  }
  col._by.set(id, next);
}

function applyBatch<T, K>(
  col: CollectionImpl<T, K>,
  items: readonly T[],
  revision: number,
  removeId: K | typeof UNSET = UNSET,
): void {
  const by = col._by;
  const fl = col._fl;
  const prep: [K, T, boolean][] = [];
  for (const item of items) prep.push([col._gid(item), item, fl === undefined || fl(item)]);
  if (col._ver !== revision) throw new Error('Collection changed');
  const log: BatchOp<T, K>[] = [];
  try {
    if (removeId !== UNSET && by.has(removeId)) {
      const prev = by.get(removeId) as T;
      const oldIn = fl === undefined || fl(prev);
      if (oldIn) indexRemove(col, prev);
      by.delete(removeId);
      log.push([removeId, prev, UNSET, oldIn, false]);
    }
    for (const [id, item, newIn] of prep) {
      const has = by.has(id);
      const prev = has ? (by.get(id) as T) : UNSET;
      if (has && Object.is(prev, item)) continue;
      const oldIn = has && (fl === undefined || fl(prev as T));
      if (!has) {
        if (newIn) indexInsert(col, item);
        by.set(id, item);
      } else {
        replaceSameIdRaw(col, id, prev as T, item, oldIn, newIn);
      }
      log.push([id, prev, item, oldIn, newIn]);
    }
  } catch (err) {
    for (let i = log.length - 1; i >= 0; i--) {
      const [id, prev, next, oldIn, newIn] = log[i]!;
      if (prev === UNSET) {
        if (newIn) indexRemove(col, next as T);
        by.delete(id);
      } else if (next === UNSET) {
        if (oldIn) indexInsert(col, prev);
        by.set(id, prev);
      } else {
        replaceSameIdRaw(col, id, next, prev, newIn, oldIn);
      }
    }
    throw err;
  }
  if (removeId !== UNSET && col._ko !== undefined) col._ko.delete(removeId);
  if (log.length > 0) col._publishBatch(log);
}

function replaceSameId<T, K>(col: CollectionImpl<T, K>, id: K, prev: T, next: T): void {
  const fl = col._fl;
  const oldIn = fl === undefined || fl(prev);
  const newIn = fl === undefined || fl(next);
  replaceSameIdRaw(col, id, prev, next, oldIn, newIn);
  col._publish(false, prev, next, oldIn, newIn, id);
}

class TopKSignal<T, K> extends AtomNode<readonly T[]> {
  declare _c: CollectionImpl<T, K>;
  declare _k: number;
  declare _fl: ((item: T) => boolean) | undefined;
  declare _rv: number;
  declare _d: boolean;
  declare _w: boolean;

  constructor(col: CollectionImpl<T, K>, k: number, fl: ((item: T) => boolean) | undefined) {
    super(col._sc, EMPTY, {
      onWatched: () => {
        this._w = true;
        col._wv.add(this);
        if (this._d || this._rv !== col._ver) syncView(col, this, false);
      },
      onUnwatched: () => {
        this._w = false;
        this._d = false;
        col._wv.delete(this);
      },
    });
    this.flags = (this.flags & ~F_MUTABLE) | F_EXTERNAL;
    this._scope._hasExt = true;
    this._c = col;
    this._k = k;
    this._fl = fl;
    this._rv = -1;
    this._d = false;
    this._w = false;
  }

  override get(): readonly T[] {
    const sc = this._scope;
    if (sc._draft) return sc._draft.readAtom(this);
    if (this._d || (!this._w && this._rv !== this._c._ver)) {
      syncView(this._c, this, false);
    }
    if (sc._sub) linkDep(this, sc._sub);
    return this._val;
  }

  override set(): void {
    throw new TypeError('[@zwire/core/collections] TopK signal is read-only');
  }

  override setValue(): void {
    throw new TypeError('[@zwire/core/collections] TopK signal is read-only');
  }
}

class CollectionImpl<T, K> implements Collection<T, K> {
  declare _sc: ScopeImpl;
  declare _gid: (item: T) => K;
  declare _cmp: (a: T, b: T) => number;
  declare _fl: ((item: T) => boolean) | undefined;
  declare _by: Map<K, T>;
  declare _hs: T[];
  declare _bs: T[][];
  declare _in: number;
  declare _ver: number;
  declare _ko: Map<K, number> | undefined;
  declare _ks: number;
  declare _vc: Map<number, WeakRef<TopKSignal<T, K>>>;
  declare _wv: Set<TopKSignal<T, K>>;
  declare _fs: boolean;
  declare _fb: () => void;

  constructor(options: CollectionOptions<T, K>) {
    this._sc = resolveScope(options.scope);
    this._gid = options.getId;
    this._cmp = options.compare;
    this._fl = options.filter;
    this._by = new Map<K, T>();
    this._hs = [];
    this._bs = [];
    this._in = 0;
    this._ver = 0;
    this._ko = undefined;
    this._ks = 0;
    this._vc = new Map<number, WeakRef<TopKSignal<T, K>>>();
    this._wv = new Set<TopKSignal<T, K>>();
    this._fs = false;
    this._fb = () => {
      this._fs = false;
      for (const v of this._wv) {
        if (v._d) syncView(this, v, true);
      }
    };

    if (options.initial !== undefined) {
      populateBulk(this, options.initial);
    }
  }

  _publish(all: boolean, old?: T, next?: T, oldIn = false, newIn = false, _key?: K): void {
    this._ver++;
    if (all) notifyAll(this);
    else if ((oldIn || newIn) && this._wv.size > 0) notifyDelta(this, old, next, oldIn, newIn);
  }

  _publishBatch(deltas: readonly BatchOp<T, K>[]): void {
    this._ver++;
    if (this._wv.size === 0) return;
    this._sc.batch(() => {
      for (const [, old, next, oldIn, newIn] of deltas) {
        if (oldIn || newIn) {
          notifyDelta(
            this,
            old === UNSET ? undefined : old,
            next === UNSET ? undefined : next,
            oldIn,
            newIn,
          );
        }
      }
    });
  }

  get size(): number {
    return this._by.size;
  }

  get indexedSize(): number {
    return this._in;
  }

  get(id: K): T | undefined {
    return this._by.get(id);
  }

  has(id: K): boolean {
    return this._by.has(id);
  }

  insert(item: T): void {
    this.upsert(item);
  }

  upsert(item: T): void {
    const id = this._gid(item);
    const by = this._by;
    const prev = by.get(id);
    const fl = this._fl;
    if (prev === undefined && !by.has(id)) {
      const newIn = fl === undefined || fl(item);
      if (newIn) indexInsert(this, item);
      by.set(id, item);
      this._publish(false, undefined, item, false, newIn, id);
      return;
    }
    if (Object.is(prev, item)) return;
    replaceSameId(this, id, prev as T, item);
  }

  insertMany(items: Iterable<T> | readonly T[]): void {
    this.upsertMany(items);
  }

  upsertMany(items: Iterable<T> | readonly T[]): void {
    const arr = Array.isArray(items) ? (items as readonly T[]) : Array.from(items);
    const len = arr.length;
    if (len === 0) return;
    if (len === 1) {
      this.upsert(arr[0]!);
      return;
    }
    const revision = this._ver;
    const by = this._by;
    if (by.size === 0 || (len > 32 && len * 4 > by.size)) {
      const stage = new CollectionImpl<T, K>({
        scope: this._sc,
        getId: this._gid,
        compare: this._cmp,
        filter: this._fl,
      });
      if (by.size > 0) stage._by = new Map(by);
      stage._ko = this._ko && new Map(this._ko);
      stage._ks = this._ks;
      populateBulk(stage, arr);
      this.commitIndex(stage, revision);
      return;
    }
    applyBatch(this, arr, revision);
  }

  protected commitIndex(stage: CollectionImpl<T, K>, revision: number): void {
    if (this._ver !== revision) throw new Error('Collection changed');
    this._by = stage._by;
    this._bs = stage._bs;
    this._hs = stage._hs;
    this._in = stage._in;
    this._ko = stage._ko;
    this._ks = stage._ks;
    this._cmp = stage._cmp;
    this._fl = stage._fl;
    this._publish(true);
  }

  update(id: K, patchOrUpdater: Partial<T> | ((prev: T) => T)): boolean {
    if (!this._by.has(id)) return false;
    const revision = this._ver;
    const prev = this._by.get(id) as T;
    const next =
      typeof patchOrUpdater === 'function' ? patchOrUpdater(prev) : { ...prev, ...patchOrUpdater };
    if (Object.is(prev, next)) return true;
    const nextId = this._gid(next);
    if (this._ver !== revision) throw new Error('Collection changed');
    if (Object.is(id, nextId)) {
      replaceSameId(this, id, prev, next);
    } else {
      applyBatch(this, [next], revision, id);
    }
    return true;
  }

  delete(id: K): boolean {
    const by = this._by;
    if (!by.has(id)) return false;
    const prev = by.get(id) as T;
    const oldIn = this._fl === undefined || this._fl(prev);
    if (oldIn) indexRemove(this, prev);
    by.delete(id);
    this._publish(false, prev, undefined, oldIn, false, id);
    if (this._ko !== undefined) this._ko.delete(id);
    return true;
  }

  clear(): void {
    if (this._by.size === 0) return;
    const hadIdx = this._in > 0;
    this._by.clear();
    this._hs.length = 0;
    this._bs.length = 0;
    this._in = 0;
    if (this._ko !== undefined) this._ko.clear();
    for (const [k, ref] of this._vc) {
      const sig = ref.deref();
      if (sig === undefined) {
        this._vc.delete(k);
      } else if (!sig._w) {
        sig._val = EMPTY;
        sig._rv = -1;
      }
    }
    this._publish(hadIdx);
  }

  topK(k: number, options?: TopKOptions<T>): Computed<readonly T[]> {
    const nk = normK(k);
    const ef = options?.filter;
    if (ef !== undefined) return new TopKSignal<T, K>(this, nk, ef);
    let sig = this._vc.get(nk)?.deref();
    if (sig === undefined) {
      if (this._vc.size >= MAX_TOPK_CACHE) {
        for (const [ck, ref] of this._vc) {
          const cs = ref.deref();
          if (cs === undefined || !cs._w) {
            this._vc.delete(ck);
            if (this._vc.size < MAX_TOPK_CACHE) break;
          }
        }
      }
      sig = new TopKSignal<T, K>(this, nk, undefined);
      this._vc.set(nk, new WeakRef(sig));
    }
    return sig;
  }

  getTopK(k: number, options?: TopKOptions<T>): readonly T[] {
    const nk = normK(k);
    const ef = options?.filter;
    if (ef === undefined) {
      const cached = this._vc.get(nk)?.deref();
      if (cached !== undefined && !cached._d && cached._rv === this._ver) {
        return cached._val;
      }
    }
    return extractTopK(this, nk, ef);
  }

  subscribeTopK(
    k: number,
    listener: Subscriber<readonly T[]>,
    options?: TopKOptions<T>,
  ): Unsubscribe {
    return this.topK(k, options).subscribe(listener);
  }
}

/* @__NO_SIDE_EFFECTS__ */
export function createCollection<T, K = number>(
  options: CollectionOptions<T, K>,
): Collection<T, K> {
  return new CollectionImpl<T, K>(options);
}

class QueryCollectionImpl<T, K> extends CollectionImpl<T, K> implements QueryCollection<T, K> {
  declare _revision?: AtomNode<number>;
  declare _ksMap?: Map<K, WeakRef<AtomNode<number>>>;
  private sizeView?: Computed<number>;
  private indexedSizeView?: Computed<number>;

  private _keyAtom(id: K): AtomNode<number> {
    let map = this._ksMap;
    const hit = map?.get(id)?.deref();
    if (hit !== undefined) return hit;
    if (map === undefined) {
      map = new Map();
      this._ksMap = map;
    } else if (map.size >= 128) {
      for (const [k, ref] of map) {
        if (ref.deref() === undefined) map.delete(k);
      }
    }
    const atom = this._sc.atom(0);
    map.set(id, new WeakRef(atom));
    return atom;
  }

  private _bumpKey(id: K): void {
    const map = this._ksMap;
    if (map === undefined) return;
    const ref = map.get(id);
    if (ref === undefined) return;
    const atom = ref.deref();
    if (atom !== undefined) emitAtom(atom, atom._val + 1);
    else map.delete(id);
  }

  private _bumpAllKeys(): void {
    const map = this._ksMap;
    if (map === undefined || map.size === 0) return;
    for (const [k, ref] of map) {
      const atom = ref.deref();
      if (atom !== undefined) emitAtom(atom, atom._val + 1);
      else map.delete(k);
    }
  }

  override _publish(all: boolean, old?: T, next?: T, oldIn = false, newIn = false, key?: K): void {
    const revision = this._revision;
    const hasKeys = this._ksMap !== undefined && this._ksMap.size > 0;
    if (!revision && !hasKeys) {
      super._publish(all, old, next, oldIn, newIn, key);
      return;
    }
    this._sc.batch(() => {
      if (revision) emitAtom(revision, this._ver + 1);
      if (hasKeys) {
        if (all) this._bumpAllKeys();
        else if (key !== undefined) this._bumpKey(key);
        else {
          if (old !== undefined) this._bumpKey(this._gid(old));
          if (next !== undefined) this._bumpKey(this._gid(next));
        }
      }
      super._publish(all, old, next, oldIn, newIn, key);
    });
  }

  override _publishBatch(deltas: readonly BatchOp<T, K>[]): void {
    const revision = this._revision;
    const hasKeys = this._ksMap !== undefined && this._ksMap.size > 0;
    if (!revision && !hasKeys) {
      super._publishBatch(deltas);
      return;
    }
    this._sc.batch(() => {
      if (revision) emitAtom(revision, this._ver + 1);
      if (hasKeys) {
        for (const [id] of deltas) this._bumpKey(id);
      }
      super._publishBatch(deltas);
    });
  }

  private query<R>(read: () => R, equals?: (a: R, b: R) => boolean): Computed<R> {
    const revision = (this._revision ??= this._sc.atom(this._ver));
    return this._sc.computed(
      () => {
        revision.get();
        return read();
      },
      { equals },
    );
  }

  get sizeSignal(): Computed<number> {
    return (this.sizeView ??= this.query(() => this.size));
  }

  get indexedSizeSignal(): Computed<number> {
    return (this.indexedSizeView ??= this.query(() => this.indexedSize));
  }

  getSignal(id: K): Computed<T | undefined> {
    return this._sc.computed(() => {
      this._keyAtom(id).get();
      return this.get(id);
    });
  }

  hasSignal(id: K): Computed<boolean> {
    return this._sc.computed(() => {
      this._keyAtom(id).get();
      return this.has(id);
    });
  }

  range(offset: number, limit: number, options?: TopKOptions<T>): Computed<readonly T[]> {
    return this.query(() => this.getRange(offset, limit, options), arrEq);
  }

  getRange(offset: number, limit: number, options?: TopKOptions<T>): readonly T[] {
    return extractRange(this, normK(offset), normK(limit), options?.filter);
  }

  *values(): IterableIterator<T> {
    for (const block of this._bs) yield* block;
  }

  [Symbol.iterator](): IterableIterator<T> {
    return this.values();
  }

  setFilter(filter?: (item: T) => boolean): void {
    this.reindex(this._cmp, filter);
  }

  setCompare(compare: (a: T, b: T) => number): void {
    this.reindex(compare, this._fl);
  }

  private reindex(compare: (a: T, b: T) => number, filter?: (item: T) => boolean): void {
    // Build the replacement before swapping so a throwing user callback preserves the old index.
    const revision = this._ver;
    const index = new CollectionImpl<T, K>({ getId: this._gid, compare, filter, scope: this._sc });
    index._ko = this._ko && new Map(this._ko);
    index._ks = this._ks;
    const sorted = Array.from(this._by.values()).filter((item) => !filter || filter(item));
    buildBulkIndex(index, sorted);
    index._by = this._by;
    this.commitIndex(index, revision);
  }
}

/** Creates a sorted collection with reactive point, count, and window queries. */
/* @__NO_SIDE_EFFECTS__ */
export function createQueryCollection<T, K = number>(
  options: CollectionOptions<T, K>,
): QueryCollection<T, K> {
  return new QueryCollectionImpl(options);
}

/** An OptimisticLayer or a compatible scope-bound intent writer. */
interface IntentWriter {
  update<V>(target: WritableSignal<V>, apply: (previous: V) => V): void;
}

export interface TransactionalCollection<T, K> {
  get(id: K): T | undefined;
  readonly size: number;
  getRange(offset: number, limit: number): readonly T[];
  range(offset: number, limit: number): Computed<readonly T[]>;
  upsert(item: T, layer?: IntentWriter): void;
  update(id: K, change: (previous: T) => T, layer?: IntentWriter): void;
  delete(id: K, layer?: IntentWriter): void;
}

/** A copy-on-write row snapshot for speculative edits, atomic drafts, and authoritative rebases. */
export function createTransactionalCollection<T, K = number>(
  options: CollectionOptions<T, K>,
): TransactionalCollection<T, K> {
  const { getId, compare, filter } = options;
  const scope = resolveScope(options.scope);
  const initial = new Map<K, T>();
  for (const item of options.initial ?? []) initial.set(getId(item), item);
  const rows = scope.atom<ReadonlyMap<K, T>>(initial);
  const index = scope.computed(() =>
    createQueryCollection({ scope, getId, compare, filter, initial: rows.get().values() }),
  );
  function write(
    change: (prev: ReadonlyMap<K, T>) => ReadonlyMap<K, T>,
    layer?: IntentWriter,
  ): void {
    if (layer) layer.update(rows, change);
    else rows.set(change);
  }
  return {
    get(id) {
      return rows.get().get(id);
    },
    get size() {
      return rows.get().size;
    },
    getRange(offset, limit) {
      return index.get().getRange(offset, limit);
    },
    range(offset, limit) {
      return scope.computed(() => index.get().getRange(offset, limit), {
        equals: (a, b) => a.length === b.length && a.every((row, i) => Object.is(row, b[i])),
      });
    },
    upsert(item, layer) {
      const id = getId(item);
      write(
        (prev) =>
          prev.has(id) && Object.is(prev.get(id), item) ? prev : new Map(prev).set(id, item),
        layer,
      );
    },
    update(id, change, layer) {
      write((prev) => {
        if (!prev.has(id)) return prev;
        const row = change(prev.get(id)!);
        const next = new Map(prev);
        next.delete(id);
        return next.set(getId(row), row);
      }, layer);
    },
    delete(id, layer) {
      write((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      }, layer);
    },
  };
}
