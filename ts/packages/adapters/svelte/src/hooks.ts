import type { SignalRef } from './index.ts';
import type { ReactiveScope, ReadableSignal } from '@zwire/core';
import { useSignal, type MaybeGetter } from './index.ts';

export function useCollectionTopK<T>(
  collection: MaybeGetter<{ topK(k: number): ReadableSignal<readonly T[]> }>,
  k: MaybeGetter<number>,
  scope?: ReactiveScope,
): SignalRef<readonly T[]> {
  return useSignal(
    () => {
      const active = typeof collection === 'function' ? collection() : collection;
      return active.topK(typeof k === 'function' ? k() : k);
    },
    { scope },
  );
}
