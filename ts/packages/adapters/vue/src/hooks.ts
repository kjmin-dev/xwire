import { toValue, type MaybeRefOrGetter, type Ref } from 'vue';
import type { ReactiveScope, ReadableSignal } from '@zwire/core';
import { useSignal } from './index.ts';

export function useCollectionTopK<T>(
  collection: MaybeRefOrGetter<{ topK(k: number): ReadableSignal<readonly T[]> }>,
  k: MaybeRefOrGetter<number>,
  scope?: ReactiveScope,
): Readonly<Ref<readonly T[]>> {
  return useSignal(() => toValue(collection).topK(toValue(k)), { scope });
}
