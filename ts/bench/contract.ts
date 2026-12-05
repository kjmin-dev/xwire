export interface ReadableSignal<T> {
  get(): T;
}

export interface WritableSignal<T> extends ReadableSignal<T> {
  set(next: T | ((prev: T) => T)): void;
}

export interface ObjectStoreHandle<T extends Record<string, any>> {
  get(): T;
  set(updater: (prev: T) => T): void;
  setKey?<K extends keyof T>(key: K, value: T[K]): void;
  subscribeField<R>(selector: (s: T) => R, listener: (val: R) => void): () => void;
}

export interface OptimisticLayerHandle {
  update<T>(sig: WritableSignal<T>, updater: (prev: T) => T): void;
  revert(): void;
  settle(serverUpdate?: () => void): void;
}

export interface RowRecord {
  id: number;
  score: number;
  active: boolean;
}

export interface CollectionHandle {
  updateRow(id: number, patch: Partial<RowRecord>): void;
  insertRow(row: RowRecord): void;
  getTopK(threshold: number, k: number): RowRecord[];
  subscribeTopK(threshold: number, k: number, listener: (rows: RowRecord[]) => void): () => void;
}

export interface BenchScope {
  atom<T>(
    initial: T,
    options?: { equals?: (a: T, b: T) => boolean; key?: string },
  ): WritableSignal<T>;
  computed<T>(
    fn: (prev?: T) => T,
    options?: { equals?: (a: T, b: T) => boolean },
  ): ReadableSignal<T>;
  subscribe<T>(sig: ReadableSignal<T>, listener: (val: T) => void): () => void;
  batch<R>(fn: () => R): R;

  createObjectStore?<T extends Record<string, any>>(initial: T): ObjectStoreHandle<T>;
  createOptimisticLayer?(): OptimisticLayerHandle;
  createDraft?(): {
    get<T>(sig: ReadableSignal<T>): T;
    set<T>(sig: WritableSignal<T>, next: T | ((prev: T) => T)): void;
    commit(options?: { verifyReads?: boolean }): void;
    discard(): void;
  };
  dehydrate?(): Record<string, unknown>;
  hydrate?(data: Record<string, unknown>): void;
  createCollection?(initial: RowRecord[]): CollectionHandle;
}

export interface CandidateCapabilities {
  ssrIsolated: boolean;
  exceptionSafeFlush: boolean;
  undefinedSetSafe: boolean;
  fineGrainedObjectStore: boolean;
  optimisticRebase: boolean;
  stmReadVerify: boolean;
  incrementalCollection: boolean;
  tc39Aligned: boolean;
}

export interface CandidateModule {
  readonly id: string;
  readonly name: string;
  readonly architecture: string;
  /** Relative path from bench/ for Rolldown bundle+gzip measurement */
  readonly coreEntryFile: string;
  readonly capabilities: CandidateCapabilities;
  createScope(options?: { mode?: 'client' | 'ssr' }): BenchScope;
}
