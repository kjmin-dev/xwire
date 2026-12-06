import type { Accessor } from 'solid-js';
import type { ReactiveScope, ReadableSignal } from '@zwire/core';
import { useSignal, type MaybeAccessor } from './index.ts';

export function useCollectionTopK<T>(
  collection: MaybeAccessor<{ topK(k: number): ReadableSignal<readonly T[]> }>,
  k: MaybeAccessor<number>,
  scope?: ReactiveScope,
): Accessor<readonly T[]> {
  return useSignal(
    () => {
      const active = typeof collection === 'function' ? collection() : collection;
      return active.topK(typeof k === 'function' ? k() : k);
    },
    { scope },
  );
}
