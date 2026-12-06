import type { Accessor } from 'solid-js';
import type { ReadableSignal } from '@zwire/core';
import { useSignal, type HookOptions, type MaybeAccessor } from './index.ts';

export interface CollectionViewOptions<T> extends HookOptions {
  /** Per-view filter, fixed for the lifetime of the primitive. */
  filter?: (item: T) => boolean;
}

/** Any collection with a reactive Top-K view (`Collection`, `QueryCollection`). */
export interface TopKSource<T> {
  topK(k: number, options?: { filter?: (item: T) => boolean }): ReadableSignal<readonly T[]>;
}

/** Any collection with reactive windows (`QueryCollection`, `TransactionalCollection`). */
export interface RangeSource<T> {
  range(
    offset: number,
    limit: number,
    options?: { filter?: (item: T) => boolean },
  ): ReadableSignal<readonly T[]>;
}

/** Any collection with per-key signals (`QueryCollection`). */
export interface ItemSource<T, K> {
  getSignal(id: K): ReadableSignal<T | undefined>;
}

/** Any collection with a reactive size (`QueryCollection`). */
export interface SizeSource {
  readonly sizeSignal: ReadableSignal<number>;
}

function read<V>(value: MaybeAccessor<V>): V {
  return typeof value === 'function' ? (value as Accessor<V>)() : value;
}

/** The first `k` rows in sort order. */
export function useCollectionTopK<T>(
  collection: MaybeAccessor<TopKSource<T>>,
  k: MaybeAccessor<number>,
  options?: CollectionViewOptions<T>,
): Accessor<readonly T[]> {
  const view = options?.filter === undefined ? undefined : { filter: options.filter };
  return useSignal(() => read(collection).topK(read(k), view), options);
}

/** The window of `limit` rows starting at `offset` in sort order. */
export function useCollectionRange<T>(
  collection: MaybeAccessor<RangeSource<T>>,
  offset: MaybeAccessor<number>,
  limit: MaybeAccessor<number>,
  options?: CollectionViewOptions<T>,
): Accessor<readonly T[]> {
  const view = options?.filter === undefined ? undefined : { filter: options.filter };
  return useSignal(() => read(collection).range(read(offset), read(limit), view), options);
}

/** One row by id; updates only when that row changes. Pass an accessor for a changing id. */
export function useCollectionItem<T, K>(
  collection: MaybeAccessor<ItemSource<T, K>>,
  id: K | Accessor<K>,
  options?: HookOptions,
): Accessor<T | undefined> {
  return useSignal(
    () => read(collection).getSignal(typeof id === 'function' ? (id as Accessor<K>)() : id),
    options,
  );
}

/** The number of rows. */
export function useCollectionSize(
  collection: MaybeAccessor<SizeSource>,
  options?: HookOptions,
): Accessor<number> {
  return useSignal(() => read(collection).sizeSignal, options);
}
