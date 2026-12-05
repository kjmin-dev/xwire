import { batch as tanstackBatch, createAtom, createStore } from '@tanstack/store';
import type { Atom, ReadonlyAtom, Store, Subscription } from '@tanstack/store';
import type {
  BenchScope,
  CandidateCapabilities,
  CandidateModule,
  CollectionHandle,
  ObjectStoreHandle,
  ReadableSignal,
  RowRecord,
  WritableSignal,
} from '../contract.ts';

interface SubscribableHandle<T> extends ReadableSignal<T> {
  subscribe(listener: (val: T) => void): Subscription;
}

interface TopKViewEntry {
  derived: ReadonlyAtom<RowRecord[]>;
  refCount: number;
}

const TANSTACK_CAPABILITIES: CandidateCapabilities = {
  ssrIsolated: false,
  exceptionSafeFlush: false,
  undefinedSetSafe: false,
  fineGrainedObjectStore: false,
  optimisticRebase: false,
  stmReadVerify: false,
  incrementalCollection: false,
  tc39Aligned: false,
};

// Re-entrant, zero-allocation bridge so batch<R>(fn: () => R): R preserves fn's return value.
let pendingBatchFn: (() => unknown) | undefined;
let pendingBatchResult: unknown;

function invokePendingBatch(): void {
  const fn = pendingBatchFn!;
  pendingBatchFn = undefined;
  pendingBatchResult = fn();
}

function runBatch<R>(fn: () => R): R {
  const prevFn = pendingBatchFn;
  const prevResult = pendingBatchResult;
  pendingBatchFn = fn;
  try {
    tanstackBatch(invokePendingBatch);
    return pendingBatchResult as R;
  } finally {
    pendingBatchFn = prevFn;
    pendingBatchResult = prevResult;
  }
}

function compareRowsDesc(a: RowRecord, b: RowRecord): number {
  const diff = b.score - a.score;
  return diff !== 0 ? diff : a.id - b.id;
}

function equalRowArrays(a: RowRecord[], b: RowRecord[]): boolean {
  if (a === b) return true;
  const len = a.length;
  if (len !== b.length) return false;
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function computeTopK(rows: RowRecord[], threshold: number, k: number): RowRecord[] {
  if (k <= 0) return [];
  const filtered: RowRecord[] = [];
  for (let i = 0, len = rows.length; i < len; i++) {
    const row = rows[i];
    if (row.active && row.score >= threshold) {
      filtered.push(row);
    }
  }
  filtered.sort(compareRowsDesc);
  return filtered.length > k ? filtered.slice(0, k) : filtered;
}

function applyRowPatch(prev: RowRecord[], id: number, patch: Partial<RowRecord>): RowRecord[] {
  const len = prev.length;
  let idx = -1;
  if (id >= 0 && id < len) {
    const cand = prev[id];
    if (cand !== undefined && cand.id === id) {
      idx = id;
    }
  }
  if (idx === -1) {
    for (let i = 0; i < len; i++) {
      if (prev[i].id === id) {
        idx = i;
        break;
      }
    }
  }
  if (idx === -1) return prev;
  const row = prev[idx];
  const nextId = patch.id !== undefined ? patch.id : row.id;
  const nextScore = patch.score !== undefined ? patch.score : row.score;
  const nextActive = patch.active !== undefined ? patch.active : row.active;
  if (
    Object.is(nextId, row.id) &&
    Object.is(nextScore, row.score) &&
    nextActive === row.active
  ) {
    return prev;
  }
  const next = prev.slice();
  next[idx] = { id: nextId, score: nextScore, active: nextActive };
  return next;
}

// ============================================================================
// Candidate 1: @tanstack/store (createAtom) — direct fastest ceiling
// ============================================================================

class AtomObjectStore<T extends Record<string, any>> implements ObjectStoreHandle<T> {
  readonly _root: Atom<T>;

  constructor(initial: T) {
    this._root = createAtom(initial);
  }

  get(): T {
    return this._root.get();
  }

  set(updater: (prev: T) => T): void {
    this._root.set(updater);
  }

  setKey<K extends keyof T>(key: K, value: T[K]): void {
    this._root.set((prev) => {
      if (Object.is(prev[key], value)) return prev;
      return { ...prev, [key]: value } as T;
    });
  }

  subscribeField<R>(selector: (s: T) => R, listener: (val: R) => void): () => void {
    const root = this._root;
    const derived = createAtom(() => selector(root.get()));
    const sub = derived.subscribe(listener);
    return () => {
      sub.unsubscribe();
    };
  }
}

class AtomCollection implements CollectionHandle {
  readonly _rows: Atom<RowRecord[]>;
  _views: Map<string, TopKViewEntry> | undefined;

  constructor(initial: RowRecord[]) {
    this._rows = createAtom(initial.slice());
    this._views = undefined;
  }

  updateRow(id: number, patch: Partial<RowRecord>): void {
    this._rows.set((prev) => applyRowPatch(prev, id, patch));
  }

  insertRow(row: RowRecord): void {
    this._rows.set((prev) => {
      const next = prev.slice();
      next.push(row);
      return next;
    });
  }

  getTopK(threshold: number, k: number): RowRecord[] {
    if (this._views !== undefined) {
      const entry = this._views.get(`${threshold}:${k}`);
      if (entry !== undefined) {
        return entry.derived.get();
      }
    }
    return computeTopK(this._rows.get(), threshold, k);
  }

  subscribeTopK(
    threshold: number,
    k: number,
    listener: (rows: RowRecord[]) => void,
  ): () => void {
    let views = this._views;
    if (views === undefined) {
      views = new Map();
      this._views = views;
    }
    const viewKey = `${threshold}:${k}`;
    let entry = views.get(viewKey);
    if (entry === undefined) {
      const rowsAtom = this._rows;
      const derived = createAtom(
        () => computeTopK(rowsAtom.get(), threshold, k),
        { compare: equalRowArrays },
      );
      entry = { derived, refCount: 0 };
      views.set(viewKey, entry);
    }
    entry.refCount++;
    const sub = entry.derived.subscribe(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      sub.unsubscribe();
      if (--entry!.refCount === 0) {
        views!.delete(viewKey);
      }
    };
  }
}

class TanstackAtomScope implements BenchScope {
  atom<T>(
    initial: T,
    options?: { equals?: (a: T, b: T) => boolean; key?: string },
  ): WritableSignal<T> {
    if (options !== undefined && options.equals !== undefined) {
      return createAtom(initial, { compare: options.equals }) as WritableSignal<T>;
    }
    return createAtom(initial) as WritableSignal<T>;
  }

  computed<T>(
    fn: (prev?: T) => T,
    options?: { equals?: (a: T, b: T) => boolean },
  ): ReadableSignal<T> {
    if (options !== undefined && options.equals !== undefined) {
      return createAtom(fn, { compare: options.equals });
    }
    return createAtom(fn);
  }

  subscribe<T>(sig: ReadableSignal<T>, listener: (val: T) => void): () => void {
    const sub = (sig as ReadonlyAtom<T>).subscribe(listener);
    return () => {
      sub.unsubscribe();
    };
  }

  batch<R>(fn: () => R): R {
    return runBatch(fn);
  }

  createObjectStore<T extends Record<string, any>>(initial: T): ObjectStoreHandle<T> {
    return new AtomObjectStore(initial);
  }

  createCollection(initial: RowRecord[]): CollectionHandle {
    return new AtomCollection(initial);
  }
}

export const tanstackAtomCandidate: CandidateModule = {
  id: 'tanstack-atom',
  name: '@tanstack/store (createAtom)',
  architecture: 'alien-signals pull-push graph (createAtom direct)',
  coreEntryFile: 'node_modules/@tanstack/store/dist/index.js',
  capabilities: TANSTACK_CAPABILITIES,
  createScope(): BenchScope {
    return new TanstackAtomScope();
  },
};

// ============================================================================
// Candidate 2: @tanstack/store (Store) — idiomatic app Store API
// ============================================================================

class StoreWritableSignal<T> implements WritableSignal<T>, SubscribableHandle<T> {
  readonly _store: Store<T>;
  readonly _equals: ((a: T, b: T) => boolean) | undefined;

  constructor(store: Store<T>, equals: ((a: T, b: T) => boolean) | undefined) {
    this._store = store;
    this._equals = equals;
  }

  get(): T {
    return this._store.state;
  }

  set(next: T | ((prev: T) => T)): void {
    const equals = this._equals;
    if (equals !== undefined) {
      this._store.setState((prev) => {
        const val = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        return equals(prev, val) ? prev : val;
      });
      return;
    }
    this._store.setState(next as (prev: T) => T);
  }

  subscribe(listener: (val: T) => void): Subscription {
    return this._store.subscribe(listener);
  }
}

class StoreObjectStore<T extends Record<string, any>> implements ObjectStoreHandle<T> {
  readonly _root: Store<T>;

  constructor(initial: T) {
    this._root = createStore(initial);
  }

  get(): T {
    return this._root.state;
  }

  set(updater: (prev: T) => T): void {
    this._root.setState(updater);
  }

  setKey<K extends keyof T>(key: K, value: T[K]): void {
    this._root.setState((prev) => {
      if (Object.is(prev[key], value)) return prev;
      return { ...prev, [key]: value } as T;
    });
  }

  subscribeField<R>(selector: (s: T) => R, listener: (val: R) => void): () => void {
    const root = this._root;
    const derived = createAtom(() => selector(root.get()));
    const sub = derived.subscribe(listener);
    return () => {
      sub.unsubscribe();
    };
  }
}

class StoreCollection implements CollectionHandle {
  readonly _rows: Store<RowRecord[]>;
  _views: Map<string, TopKViewEntry> | undefined;

  constructor(initial: RowRecord[]) {
    this._rows = createStore(initial.slice());
    this._views = undefined;
  }

  updateRow(id: number, patch: Partial<RowRecord>): void {
    this._rows.setState((prev) => applyRowPatch(prev, id, patch));
  }

  insertRow(row: RowRecord): void {
    this._rows.setState((prev) => {
      const next = prev.slice();
      next.push(row);
      return next;
    });
  }

  getTopK(threshold: number, k: number): RowRecord[] {
    if (this._views !== undefined) {
      const entry = this._views.get(`${threshold}:${k}`);
      if (entry !== undefined) {
        return entry.derived.get();
      }
    }
    return computeTopK(this._rows.state, threshold, k);
  }

  subscribeTopK(
    threshold: number,
    k: number,
    listener: (rows: RowRecord[]) => void,
  ): () => void {
    let views = this._views;
    if (views === undefined) {
      views = new Map();
      this._views = views;
    }
    const viewKey = `${threshold}:${k}`;
    let entry = views.get(viewKey);
    if (entry === undefined) {
      const rowsStore = this._rows;
      const derived = createAtom(
        () => computeTopK(rowsStore.get(), threshold, k),
        { compare: equalRowArrays },
      );
      entry = { derived, refCount: 0 };
      views.set(viewKey, entry);
    }
    entry.refCount++;
    const sub = entry.derived.subscribe(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      sub.unsubscribe();
      if (--entry!.refCount === 0) {
        views!.delete(viewKey);
      }
    };
  }
}

class TanstackStoreScope implements BenchScope {
  atom<T>(
    initial: T,
    options?: { equals?: (a: T, b: T) => boolean; key?: string },
  ): WritableSignal<T> {
    const equals = options !== undefined ? options.equals : undefined;
    return new StoreWritableSignal(createStore(initial), equals);
  }

  computed<T>(
    fn: (prev?: T) => T,
    options?: { equals?: (a: T, b: T) => boolean },
  ): ReadableSignal<T> {
    if (options !== undefined && options.equals !== undefined) {
      const equals = options.equals;
      let hasPrev = false;
      return createStore((prev?: T) => {
        const next = fn(prev);
        if (hasPrev && equals(prev as T, next)) {
          return prev as T;
        }
        hasPrev = true;
        return next;
      });
    }
    return createStore(fn);
  }

  subscribe<T>(sig: ReadableSignal<T>, listener: (val: T) => void): () => void {
    const sub = (sig as SubscribableHandle<T>).subscribe(listener);
    return () => {
      sub.unsubscribe();
    };
  }

  batch<R>(fn: () => R): R {
    return runBatch(fn);
  }

  createObjectStore<T extends Record<string, any>>(initial: T): ObjectStoreHandle<T> {
    return new StoreObjectStore(initial);
  }

  createCollection(initial: RowRecord[]): CollectionHandle {
    return new StoreCollection(initial);
  }
}

export const tanstackStoreCandidate: CandidateModule = {
  id: 'tanstack-store',
  name: '@tanstack/store (Store)',
  architecture: 'alien-signals pull-push graph (Store class wrapper)',
  coreEntryFile: 'node_modules/@tanstack/store/dist/index.js',
  capabilities: TANSTACK_CAPABILITIES,
  createScope(): BenchScope {
    return new TanstackStoreScope();
  },
};

export const candidates: CandidateModule[] = [
  tanstackAtomCandidate,
  tanstackStoreCandidate,
];
