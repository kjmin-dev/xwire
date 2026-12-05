import { F_EXTERNAL, F_MUTABLE } from '../core/flags.ts';
import {
  AtomNode,
  emitAtom,
  endBatch,
  ensureAtomExt,
  linkDep,
  propagate,
  resolveScope,
  scheduleFlushHook,
  writeAtomBase,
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

export type RangeOptions<T> = TopKOptions<T>;

export interface Collection<T, K = number> {
  readonly size: number;
  readonly indexedSize: number;
  readonly sizeSignal: Computed<number>;
  readonly indexedSizeSignal: Computed<number>;
  get(id: K): T | undefined;
  has(id: K): boolean;
  item(id: K): Computed<T | undefined>;
  itemAtom(id: K): WritableSignal<T | undefined>;
  values(): IterableIterator<T>;
  iterSorted(): IterableIterator<T>;
  [Symbol.iterator](): IterableIterator<T>;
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
  range(offset: number, limit: number, options?: RangeOptions<T>): Computed<readonly T[]>;
  getRange(offset: number, limit: number, options?: RangeOptions<T>): readonly T[];
  subscribeRange(
    offset: number,
    limit: number,
    listener: Subscriber<readonly T[]>,
    options?: RangeOptions<T>,
  ): Unsubscribe;
}

const BLOCK_TARGET = 128;
const BLOCK_MAX = 256;
const BLOCK_MIN = 32;
const MAX_VIEW_CACHE = 64;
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

function normNonNeg(n: number): number {
  return n > 0 ? Math.floor(n) : 0;
}

function extractRange<T, K>(
  col: CollectionImpl<T, K>,
  offset: number,
  limit: number,
  ef: ((item: T) => boolean) | undefined,
): readonly T[] {
  if (limit <= 0 || col._in === 0 || offset >= col._in) return EMPTY;
  const bs = col._bs;
  const out: T[] = [];
  let skip = offset;
  if (ef === undefined) {
    let bi = 0;
    while (bi < bs.length && skip >= bs[bi]!.length) {
      skip -= bs[bi]!.length;
      bi++;
    }
    for (; bi < bs.length && out.length < limit; bi++) {
      const blk = bs[bi]!;
      const start = skip;
      skip = 0;
      const avail = blk.length - start;
      const need = limit - out.length;
      const take = avail < need ? avail : need;
      for (let i = 0; i < take; i++) out.push(blk[start + i]!);
    }
  } else {
    for (let bi = 0; bi < bs.length && out.length < limit; bi++) {
      const blk = bs[bi]!;
      for (let i = 0; i < blk.length && out.length < limit; i++) {
        const item = blk[i]!;
        if (ef(item)) {
          if (skip > 0) skip--;
          else out.push(item);
        }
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

function syncView<T, K>(col: CollectionImpl<T, K>, view: TopKSignal<T, K>, emit: boolean): void {
  view._d = false;
  view._rv = col._ver;
  const next = extractRange(col, view._off, view._k, view._fl);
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
  const rightBoundary = cur[k - 1]!;
  // For non-zero offsets, an in-place/strictly-before update that neither enters nor leaves
  // the prefix before `offset` cannot shift ranks inside [offset, offset + k).
  if (
    view._off > 0 &&
    om &&
    nm &&
    totalCmp(col, oldItem!, cur[0]!) < 0 &&
    totalCmp(col, newItem!, cur[0]!) < 0
  ) {
    return false;
  }
  if (om && totalCmp(col, oldItem!, rightBoundary) <= 0) return true;
  if (nm && totalCmp(col, newItem!, rightBoundary) < 0) return true;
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

function syncMetaSignals<T, K>(col: CollectionImpl<T, K>): void {
  const sz = col._sz;
  if (sz !== undefined && sz._val !== col._by.size) emitAtom(sz, col._by.size);
  const isz = col._isz;
  if (isz !== undefined && isz._val !== col._in) emitAtom(isz, col._in);
}

function notifyWatchedItem<T, K>(col: CollectionImpl<T, K>, id: K, val: T | undefined): void {
  const set = col._wi?.get(id);
  if (set === undefined) return;
  for (const sig of set) {
    sig._rv = col._ver;
    if (!Object.is(sig._val, val)) emitAtom(sig, val);
  }
}

function notifyAllWatchedItems<T, K>(col: CollectionImpl<T, K>): void {
  const wi = col._wi;
  if (wi === undefined || wi.size === 0) return;
  for (const [id, set] of wi) {
    const val = col._by.get(id);
    for (const sig of set) {
      sig._rv = col._ver;
      if (!Object.is(sig._val, val)) emitAtom(sig, val);
    }
  }
}

function hasExtraSignals<T, K>(col: CollectionImpl<T, K>): boolean {
  return (
    col._sz !== undefined || col._isz !== undefined || (col._wi !== undefined && col._wi.size > 0)
  );
}

function notifyDelta<T, K>(
  col: CollectionImpl<T, K>,
  oldItem: T | undefined,
  newItem: T | undefined,
  oldIn: boolean,
  newIn: boolean,
  idA?: K,
  idB?: K,
): void {
  const wv = col._wv;
  const extra = hasExtraSignals(col);
  if (wv.size === 0 && !extra) return;
  const sc = col._sc;
  const emitItems = (): void => {
    syncMetaSignals(col);
    if (idA !== undefined) notifyWatchedItem(col, idA, col._by.get(idA));
    if (idB !== undefined) notifyWatchedItem(col, idB, col._by.get(idB));
  };
  if (sc._batchDepth === 0) {
    if (!extra && wv.size === 1) {
      for (const v of wv) {
        if ((oldIn || newIn) && couldAffect(col, v, oldItem, newItem, oldIn, newIn)) {
          syncView(col, v, true);
        }
      }
      return;
    }
    sc._batchDepth++;
    try {
      emitItems();
      if (oldIn || newIn) {
        for (const v of wv) {
          if (couldAffect(col, v, oldItem, newItem, oldIn, newIn)) syncView(col, v, true);
        }
      }
    } finally {
      endBatch(sc);
    }
    return;
  }
  emitItems();
  if (oldIn || newIn) {
    for (const v of wv) {
      if (!v._d && couldAffect(col, v, oldItem, newItem, oldIn, newIn)) {
        markDirtyBatch(col, v);
      }
    }
  }
}

function notifyAll<T, K>(col: CollectionImpl<T, K>, idxChanged: boolean): void {
  const wv = col._wv;
  const extra = hasExtraSignals(col);
  if (wv.size === 0 && !extra) return;
  const sc = col._sc;
  if (sc._batchDepth === 0) {
    if (!extra && idxChanged && wv.size === 1) {
      for (const v of wv) syncView(col, v, true);
      return;
    }
    sc._batchDepth++;
    try {
      syncMetaSignals(col);
      notifyAllWatchedItems(col);
      if (idxChanged) {
        for (const v of wv) syncView(col, v, true);
      }
    } finally {
      endBatch(sc);
    }
    return;
  }
  syncMetaSignals(col);
  notifyAllWatchedItems(col);
  if (idxChanged) {
    for (const v of wv) markDirtyBatch(col, v);
  }
}

function populateBulk<T, K>(col: CollectionImpl<T, K>, items: Iterable<T> | readonly T[]): number {
  const by = col._by;
  const gid = col._gid;
  const fl = col._fl;
  let indexed: T[] = [];
  let rawCount = 0;
  if (Array.isArray(items)) {
    rawCount = items.length;
    for (let i = 0; i < rawCount; i++) {
      const item = items[i]!;
      by.set(gid(item), item);
      if (fl === undefined || fl(item)) indexed.push(item);
    }
  } else {
    for (const item of items) {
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
  if (indexed.length > 0) buildBulkIndex(col, indexed);
  return indexed.length;
}

function replaceSameId<T, K>(col: CollectionImpl<T, K>, id: K, prev: T, next: T): void {
  col._by.set(id, next);
  const fl = col._fl;
  const oldIn = fl === undefined || fl(prev);
  const newIn = fl === undefined || fl(next);
  if (oldIn && newIn) {
    if (totalCmp(col, prev, next) === 0) {
      indexReplaceInPlace(col, prev, next);
    } else {
      indexRemove(col, prev);
      indexInsert(col, next);
    }
  } else if (oldIn) {
    indexRemove(col, prev);
  } else if (newIn) {
    indexInsert(col, next);
  }
  col._ver++;
  notifyDelta(col, prev, next, oldIn, newIn, id);
}

function getLiveItemAtom<T, K>(
  col: CollectionImpl<T, K>,
  id: K,
): AtomNode<T | undefined> | undefined {
  const ia = col._ia;
  if (ia === undefined) return undefined;
  const ref = ia.get(id);
  if (ref === undefined) return undefined;
  const atom = ref.deref();
  if (atom === undefined) {
    ia.delete(id);
    return undefined;
  }
  return atom;
}

class TopKSignal<T, K> extends AtomNode<readonly T[]> {
  declare _c: CollectionImpl<T, K>;
  declare _off: number;
  declare _k: number;
  declare _fl: ((item: T) => boolean) | undefined;
  declare _rv: number;
  declare _d: boolean;
  declare _w: boolean;

  constructor(
    col: CollectionImpl<T, K>,
    offset: number,
    k: number,
    fl: ((item: T) => boolean) | undefined,
  ) {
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
    this._c = col;
    this._off = offset;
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
}

class MetaSizeSignal<T, K> extends AtomNode<number> {
  declare _c: CollectionImpl<T, K>;
  declare _idx: boolean;

  constructor(col: CollectionImpl<T, K>, indexed: boolean) {
    super(col._sc, indexed ? col._in : col._by.size);
    this.flags = (this.flags & ~F_MUTABLE) | F_EXTERNAL;
    this._c = col;
    this._idx = indexed;
  }

  override get(): number {
    const sc = this._scope;
    if (sc._draft) return sc._draft.readAtom(this);
    const cur = this._idx ? this._c._in : this._c._by.size;
    if (this._val !== cur) {
      this._val = cur;
      this._version++;
    }
    if (sc._sub) linkDep(this, sc._sub);
    return this._val;
  }
}

class ItemSignal<T, K> extends AtomNode<T | undefined> {
  declare _c: CollectionImpl<T, K>;
  declare _id: K;
  declare _rv: number;
  declare _w: boolean;

  constructor(col: CollectionImpl<T, K>, id: K) {
    super(col._sc, col._by.get(id), {
      onWatched: () => {
        this._w = true;
        const wi = (col._wi ??= new Map());
        let set = wi.get(id);
        if (set === undefined) {
          set = new Set();
          wi.set(id, set);
        }
        set.add(this);
        if (this._rv !== col._ver) {
          this._rv = col._ver;
          const next = col._by.get(id);
          if (!Object.is(this._val, next)) {
            this._val = next;
            this._version++;
          }
        }
      },
      onUnwatched: () => {
        this._w = false;
        const set = col._wi?.get(id);
        if (set !== undefined) {
          set.delete(this);
          if (set.size === 0) col._wi!.delete(id);
        }
      },
    });
    this.flags = (this.flags & ~F_MUTABLE) | F_EXTERNAL;
    this._c = col;
    this._id = id;
    this._rv = col._ver;
    this._w = false;
  }

  override get(): T | undefined {
    const sc = this._scope;
    if (sc._draft) return sc._draft.readAtom(this);
    if (!this._w && this._rv !== this._c._ver) {
      this._rv = this._c._ver;
      const next = this._c._by.get(this._id);
      if (!Object.is(this._val, next)) {
        this._val = next;
        this._version++;
      }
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
  declare _vc: Map<number | string, TopKSignal<T, K>>;
  declare _wv: Set<TopKSignal<T, K>>;
  declare _sz: MetaSizeSignal<T, K> | undefined;
  declare _isz: MetaSizeSignal<T, K> | undefined;
  declare _wi: Map<K, Set<ItemSignal<T, K>>> | undefined;
  declare _ia: Map<K, WeakRef<AtomNode<T | undefined>>> | undefined;
  declare _si: boolean;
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
    this._vc = new Map<number | string, TopKSignal<T, K>>();
    this._wv = new Set<TopKSignal<T, K>>();
    this._sz = undefined;
    this._isz = undefined;
    this._wi = undefined;
    this._ia = undefined;
    this._si = false;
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

  get size(): number {
    return this._by.size;
  }

  get indexedSize(): number {
    return this._in;
  }

  get sizeSignal(): Computed<number> {
    return (this._sz ??= new MetaSizeSignal<T, K>(this, false));
  }

  get indexedSizeSignal(): Computed<number> {
    return (this._isz ??= new MetaSizeSignal<T, K>(this, true));
  }

  get(id: K): T | undefined {
    return this._by.get(id);
  }

  has(id: K): boolean {
    return this._by.has(id);
  }

  item(id: K): Computed<T | undefined> {
    return new ItemSignal<T, K>(this, id);
  }

  itemAtom(id: K): WritableSignal<T | undefined> {
    const existing = getLiveItemAtom(this, id);
    if (existing !== undefined) return existing;
    const atom = this._sc.atom<T | undefined>(this._by.get(id));
    const ext = ensureAtomExt(atom);
    ext.onValueChange = (_a, nextEff) => {
      if (this._si) return;
      this._applyEffectiveRow(id, nextEff);
    };
    (this._ia ??= new Map()).set(id, new WeakRef(atom));
    return atom;
  }

  _applyEffectiveRow(id: K, nextEff: T | undefined): void {
    this._si = true;
    try {
      if (nextEff === undefined) {
        const prev = this._by.get(id);
        if (prev === undefined) return;
        this._by.delete(id);
        const oldIn = this._fl === undefined || this._fl(prev);
        if (oldIn) indexRemove(this, prev);
        this._ver++;
        notifyDelta(this, prev, undefined, oldIn, false, id);
        if (this._ko !== undefined) this._ko.delete(id);
        return;
      }
      const nextId = this._gid(nextEff);
      if (!Object.is(nextId, id)) {
        throw new Error('[@xwire/core/collections] itemAtom value key does not match bound id');
      }
      const prev = this._by.get(id);
      if (prev === undefined) {
        this._by.set(id, nextEff);
        const newIn = this._fl === undefined || this._fl(nextEff);
        if (newIn) indexInsert(this, nextEff);
        this._ver++;
        notifyDelta(this, undefined, nextEff, false, newIn, id);
        return;
      }
      if (Object.is(prev, nextEff)) return;
      replaceSameId(this, id, prev, nextEff);
    } finally {
      this._si = false;
    }
  }

  values(): IterableIterator<T> {
    return this._by.values();
  }

  *iterSorted(): IterableIterator<T> {
    const bs = this._bs;
    for (let bi = 0; bi < bs.length; bi++) {
      const blk = bs[bi]!;
      for (let i = 0; i < blk.length; i++) {
        yield blk[i]!;
      }
    }
  }

  [Symbol.iterator](): IterableIterator<T> {
    return this.iterSorted();
  }

  insert(item: T): void {
    this.upsert(item);
  }

  upsert(item: T): void {
    const id = this._gid(item);
    if (!this._si) {
      const ia = getLiveItemAtom(this, id);
      if (ia !== undefined) {
        writeAtomBase(ia, item);
        return;
      }
    }
    const by = this._by;
    const prev = by.get(id);
    const fl = this._fl;
    if (prev === undefined) {
      by.set(id, item);
      const newIn = fl === undefined || fl(item);
      if (newIn) indexInsert(this, item);
      this._ver++;
      notifyDelta(this, undefined, item, false, newIn, id);
      return;
    }
    if (Object.is(prev, item)) return;
    replaceSameId(this, id, prev, item);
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
    if (!this._si && this._ia !== undefined && this._ia.size > 0) {
      this._sc.batch(() => {
        for (let i = 0; i < len; i++) this.upsert(arr[i]!);
      });
      return;
    }
    const by = this._by;
    const gid = this._gid;
    const fl = this._fl;
    if (by.size === 0) {
      const count = populateBulk(this, arr);
      this._ver++;
      notifyAll(this, count > 0);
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
      notifyAll(this, idxChanged);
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
    if (Object.is(id, nextId)) {
      if (!this._si) {
        const ia = getLiveItemAtom(this, id);
        if (ia !== undefined) {
          writeAtomBase(ia, next);
          return true;
        }
      }
      replaceSameId(this, id, prev, next);
      return true;
    }
    if (!this._si && this._ia !== undefined) {
      const oldIa = getLiveItemAtom(this, id);
      const newIa = getLiveItemAtom(this, nextId);
      if (oldIa !== undefined || newIa !== undefined) {
        this._sc.batch(() => {
          if (oldIa !== undefined) writeAtomBase(oldIa, undefined);
          else this.delete(id);
          if (newIa !== undefined) writeAtomBase(newIa, next);
          else this.upsert(next);
        });
        return true;
      }
    }
    const fl = this._fl;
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
    if (dispIn) notifyAll(this, true);
    else notifyDelta(this, prev, next, oldIn, newIn, id, nextId);
    if (this._ko !== undefined) this._ko.delete(id);
    return true;
  }

  delete(id: K): boolean {
    if (!this._si) {
      const ia = getLiveItemAtom(this, id);
      if (ia !== undefined) {
        const existed = this._by.has(id) || ia._ext?.baseVal !== undefined;
        if (!existed) return false;
        writeAtomBase(ia, undefined);
        return true;
      }
    }
    const by = this._by;
    const prev = by.get(id);
    if (prev === undefined) return false;
    by.delete(id);
    const oldIn = this._fl === undefined || this._fl(prev);
    if (oldIn) indexRemove(this, prev);
    this._ver++;
    notifyDelta(this, prev, undefined, oldIn, false, id);
    if (this._ko !== undefined) this._ko.delete(id);
    return true;
  }

  clear(): void {
    if (!this._si && this._ia !== undefined && this._ia.size > 0) {
      const live: Array<[K, AtomNode<T | undefined>]> = [];
      for (const [k, ref] of this._ia) {
        const atom = ref.deref();
        if (atom === undefined) this._ia.delete(k);
        else live.push([k, atom]);
      }
      if (live.length > 0) {
        this._sc.batch(() => {
          for (let i = 0; i < live.length; i++) writeAtomBase(live[i]![1], undefined);
          const liveSet = new Set(live.map(([k]) => k));
          let removedAny = false;
          for (const k of Array.from(this._by.keys())) {
            if (!liveSet.has(k)) {
              const prev = this._by.get(k)!;
              this._by.delete(k);
              if (this._fl === undefined || this._fl(prev)) indexRemove(this, prev);
              if (this._ko !== undefined) this._ko.delete(k);
              removedAny = true;
            }
          }
          if (removedAny) {
            this._ver++;
            notifyAll(this, true);
          }
        });
        return;
      }
    }
    if (this._by.size === 0) return;
    const hadIdx = this._in > 0;
    this._by.clear();
    this._hs.length = 0;
    this._bs.length = 0;
    this._in = 0;
    if (this._ko !== undefined) this._ko.clear();
    this._ver++;
    notifyAll(this, hadIdx);
  }

  _getOrCreateView(
    offset: number,
    limit: number,
    ef: ((item: T) => boolean) | undefined,
  ): TopKSignal<T, K> {
    const noff = normNonNeg(offset);
    const nlim = normNonNeg(limit);
    if (ef !== undefined) return new TopKSignal<T, K>(this, noff, nlim, ef);
    const ck: number | string = noff === 0 ? nlim : `${noff}:${nlim}`;
    let sig = this._vc.get(ck);
    if (sig === undefined) {
      if (this._vc.size >= MAX_VIEW_CACHE) {
        for (const [k, cs] of this._vc) {
          if (!cs._w) {
            this._vc.delete(k);
            if (this._vc.size < MAX_VIEW_CACHE) break;
          }
        }
      }
      sig = new TopKSignal<T, K>(this, noff, nlim, undefined);
      this._vc.set(ck, sig);
    }
    return sig;
  }

  topK(k: number, options?: TopKOptions<T>): Computed<readonly T[]> {
    return this._getOrCreateView(0, k, options?.filter);
  }

  getTopK(k: number, options?: TopKOptions<T>): readonly T[] {
    return this.getRange(0, k, options);
  }

  subscribeTopK(
    k: number,
    listener: Subscriber<readonly T[]>,
    options?: TopKOptions<T>,
  ): Unsubscribe {
    return this.topK(k, options).subscribe(listener);
  }

  range(offset: number, limit: number, options?: RangeOptions<T>): Computed<readonly T[]> {
    return this._getOrCreateView(offset, limit, options?.filter);
  }

  getRange(offset: number, limit: number, options?: RangeOptions<T>): readonly T[] {
    const noff = normNonNeg(offset);
    const nlim = normNonNeg(limit);
    const ef = options?.filter;
    if (ef === undefined) {
      const ck: number | string = noff === 0 ? nlim : `${noff}:${nlim}`;
      const cached = this._vc.get(ck);
      if (cached !== undefined && !cached._d && cached._rv === this._ver) {
        return cached._val;
      }
    }
    return extractRange(this, noff, nlim, ef);
  }

  subscribeRange(
    offset: number,
    limit: number,
    listener: Subscriber<readonly T[]>,
    options?: RangeOptions<T>,
  ): Unsubscribe {
    return this.range(offset, limit, options).subscribe(listener);
  }
}

/* @__NO_SIDE_EFFECTS__ */
export function createCollection<T, K = number>(
  options: CollectionOptions<T, K>,
): Collection<T, K> {
  return new CollectionImpl<T, K>(options);
}
