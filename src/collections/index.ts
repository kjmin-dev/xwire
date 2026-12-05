import { F_EXTERNAL } from '../core/flags.ts';
import {
  AtomNode,
  emitAtom,
  flushScope,
  linkDep,
  propagate,
  resolveScope,
  scheduleFlushHook,
  type ScopeImpl,
} from '../core/internal.ts';
import type { Computed, ReactiveScope, Subscriber, Unsubscribe } from '../core/types.ts';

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

const BLOCK_TARGET = 128;
const BLOCK_MAX = 256;
const BLOCK_MIN = 32;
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

function indexReplaceInPlace<T, K>(col: CollectionImpl<T, K>, prev: T, next: T): void {
  const bs = col._bs;
  if (bs.length === 0) return;
  const bi = findBlock(col, prev);
  const blk = bs[bi]!;
  const pos = lowerBound(col, blk, prev);
  if (pos < blk.length && totalCmp(col, blk[pos]!, prev) === 0) {
    blk[pos] = next;
    if (pos === 0) col._hs[bi] = next;
  }
}

function indexRemove<T, K>(col: CollectionImpl<T, K>, item: T): void {
  const bs = col._bs;
  const hs = col._hs;
  if (bs.length === 0) return;
  const bi = findBlock(col, item);
  const blk = bs[bi]!;
  const pos = lowerBound(col, blk, item);
  if (pos >= blk.length || totalCmp(col, blk[pos]!, item) !== 0) return;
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
  if (k <= 0 || col._in === 0) return EMPTY;
  const bs = col._bs;
  const out: T[] = [];
  if (ef === undefined) {
    for (let bi = 0; bi < bs.length && out.length < k; bi++) {
      const blk = bs[bi]!;
      const need = k - out.length;
      const take = blk.length < need ? blk.length : need;
      for (let i = 0; i < take; i++) out.push(blk[i]!);
    }
  } else {
    for (let bi = 0; bi < bs.length && out.length < k; bi++) {
      const blk = bs[bi]!;
      for (let i = 0; i < blk.length && out.length < k; i++) {
        const item = blk[i]!;
        if (ef(item)) out.push(item);
      }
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

function syncSilent<T, K>(col: CollectionImpl<T, K>, view: TopKSignal<T, K>): void {
  view._d = false;
  view._rv = col._ver;
  const next = extractTopK(col, view._k, view._fl);
  if (arrEq(view._val, next)) return;
  view._val = next;
  view._version++;
}

function syncAndEmit<T, K>(col: CollectionImpl<T, K>, view: TopKSignal<T, K>): void {
  view._d = false;
  view._rv = col._ver;
  const next = extractTopK(col, view._k, view._fl);
  if (arrEq(view._val, next)) return;
  emitAtom(view, next);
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
        if (couldAffect(col, v, oldItem, newItem, oldIn, newIn)) syncAndEmit(col, v);
      }
      return;
    }
    sc._batchDepth++;
    try {
      for (const v of wv) {
        if (couldAffect(col, v, oldItem, newItem, oldIn, newIn)) syncAndEmit(col, v);
      }
    } finally {
      if (!--sc._batchDepth && (sc._qh || sc._flushHooks?.size)) flushScope(sc);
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
      for (const v of wv) syncAndEmit(col, v);
      return;
    }
    sc._batchDepth++;
    try {
      for (const v of wv) syncAndEmit(col, v);
    } finally {
      if (!--sc._batchDepth && (sc._qh || sc._flushHooks?.size)) flushScope(sc);
    }
    return;
  }
  for (const v of wv) markDirtyBatch(col, v);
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
        if (this._d || this._rv !== col._ver) syncSilent(col, this);
      },
      onUnwatched: () => {
        this._w = false;
        this._d = false;
        col._wv.delete(this);
      },
    });
    this.flags |= F_EXTERNAL;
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
      syncSilent(this._c, this);
    }
    if (sc._sub) linkDep(this, sc._sub);
    return this._val;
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
  declare _vc: Map<number, TopKSignal<T, K>>;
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
    this._vc = new Map<number, TopKSignal<T, K>>();
    this._wv = new Set<TopKSignal<T, K>>();
    this._fs = false;
    this._fb = () => {
      this._fs = false;
      for (const v of this._wv) {
        if (v._d) syncAndEmit(this, v);
      }
    };

    if (options.initial !== undefined) {
      const by = this._by;
      const gid = this._gid;
      const fl = this._fl;
      const initial = options.initial;
      let indexed: T[] = [];
      let rawCount = 0;
      if (Array.isArray(initial)) {
        rawCount = initial.length;
        for (let i = 0; i < rawCount; i++) {
          const item = initial[i]!;
          by.set(gid(item), item);
          if (fl === undefined || fl(item)) indexed.push(item);
        }
      } else {
        for (const item of initial) {
          rawCount++;
          by.set(gid(item), item);
          if (fl === undefined || fl(item)) indexed.push(item);
        }
      }
      if (by.size < rawCount) {
        indexed = [];
        for (const item of by.values()) {
          if (fl === undefined || fl(item)) indexed.push(item);
        }
      }
      if (indexed.length > 0) buildBulkIndex(this, indexed);
    }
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
    if (prev === undefined) {
      by.set(id, item);
      const newIn = fl === undefined || fl(item);
      if (newIn) indexInsert(this, item);
      this._ver++;
      if (newIn && this._wv.size > 0) notifyDelta(this, undefined, item, false, true);
      return;
    }
    if (Object.is(prev, item)) return;
    by.set(id, item);
    const oldIn = fl === undefined || fl(prev);
    const newIn = fl === undefined || fl(item);
    if (oldIn && newIn) {
      if (totalCmp(this, prev, item) === 0) {
        indexReplaceInPlace(this, prev, item);
      } else {
        indexRemove(this, prev);
        indexInsert(this, item);
      }
    } else if (oldIn) {
      indexRemove(this, prev);
    } else if (newIn) {
      indexInsert(this, item);
    }
    this._ver++;
    if ((oldIn || newIn) && this._wv.size > 0) notifyDelta(this, prev, item, oldIn, newIn);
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
    const by = this._by;
    const gid = this._gid;
    const fl = this._fl;
    if (by.size === 0) {
      let indexed: T[] = [];
      for (let i = 0; i < len; i++) {
        const item = arr[i]!;
        by.set(gid(item), item);
        if (fl === undefined || fl(item)) indexed.push(item);
      }
      if (by.size < len) {
        indexed = [];
        for (const item of by.values()) {
          if (fl === undefined || fl(item)) indexed.push(item);
        }
      }
      if (indexed.length > 0) buildBulkIndex(this, indexed);
      this._ver++;
      if (indexed.length > 0) notifyAll(this);
      return;
    }
    let changed = false;
    let idxChanged = false;
    for (let i = 0; i < len; i++) {
      const item = arr[i]!;
      const id = gid(item);
      const prev = by.get(id);
      if (prev !== undefined && Object.is(prev, item)) continue;
      changed = true;
      by.set(id, item);
      const oldIn = prev !== undefined && (fl === undefined || fl(prev));
      const newIn = fl === undefined || fl(item);
      if (oldIn && newIn && totalCmp(this, prev!, item) === 0) {
        indexReplaceInPlace(this, prev!, item);
        idxChanged = true;
      } else {
        if (oldIn) {
          indexRemove(this, prev!);
          idxChanged = true;
        }
        if (newIn) {
          indexInsert(this, item);
          idxChanged = true;
        }
      }
    }
    if (changed) {
      this._ver++;
      if (idxChanged) notifyAll(this);
    }
  }

  update(id: K, patchOrUpdater: Partial<T> | ((prev: T) => T)): boolean {
    const by = this._by;
    const prev = by.get(id);
    if (prev === undefined) return false;
    const next =
      typeof patchOrUpdater === 'function' ? patchOrUpdater(prev) : { ...prev, ...patchOrUpdater };
    if (Object.is(prev, next)) return true;
    const nextId = this._gid(next);
    const fl = this._fl;
    if (Object.is(id, nextId)) {
      by.set(id, next);
      const oldIn = fl === undefined || fl(prev);
      const newIn = fl === undefined || fl(next);
      if (oldIn && newIn) {
        if (totalCmp(this, prev, next) === 0) {
          indexReplaceInPlace(this, prev, next);
        } else {
          indexRemove(this, prev);
          indexInsert(this, next);
        }
      } else if (oldIn) {
        indexRemove(this, prev);
      } else if (newIn) {
        indexInsert(this, next);
      }
      this._ver++;
      if ((oldIn || newIn) && this._wv.size > 0) notifyDelta(this, prev, next, oldIn, newIn);
      return true;
    }
    const displaced = by.get(nextId);
    by.delete(id);
    by.set(nextId, next);
    const oldIn = fl === undefined || fl(prev);
    const dispIn = displaced !== undefined && (fl === undefined || fl(displaced));
    const newIn = fl === undefined || fl(next);
    if (oldIn) indexRemove(this, prev);
    if (dispIn) indexRemove(this, displaced!);
    if (newIn) indexInsert(this, next);
    this._ver++;
    if ((oldIn || dispIn || newIn) && this._wv.size > 0) {
      if (dispIn) notifyAll(this);
      else notifyDelta(this, prev, next, oldIn, newIn);
    }
    if (this._ko !== undefined) this._ko.delete(id);
    return true;
  }

  delete(id: K): boolean {
    const by = this._by;
    const prev = by.get(id);
    if (prev === undefined) return false;
    by.delete(id);
    const oldIn = this._fl === undefined || this._fl(prev);
    if (oldIn) indexRemove(this, prev);
    this._ver++;
    if (oldIn && this._wv.size > 0) notifyDelta(this, prev, undefined, true, false);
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
    this._ver++;
    if (hadIdx) notifyAll(this);
  }

  topK(k: number, options?: TopKOptions<T>): Computed<readonly T[]> {
    const nk = normK(k);
    const ef = options?.filter;
    if (ef !== undefined) return new TopKSignal<T, K>(this, nk, ef);
    let sig = this._vc.get(nk);
    if (sig === undefined) {
      sig = new TopKSignal<T, K>(this, nk, undefined);
      this._vc.set(nk, sig);
    }
    return sig;
  }

  getTopK(k: number, options?: TopKOptions<T>): readonly T[] {
    const nk = normK(k);
    const ef = options?.filter;
    if (ef === undefined) {
      const cached = this._vc.get(nk);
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
