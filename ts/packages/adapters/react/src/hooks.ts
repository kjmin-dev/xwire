'use client';

import { useMemo } from 'react';
import type { ReactiveScope, ReadableSignal } from '@zwire/core';
import { useSignal } from './index.ts';

export function useCollectionTopK<T>(
  collection: { topK(k: number): ReadableSignal<readonly T[]> },
  k: number,
  scope?: ReactiveScope,
): readonly T[] {
  const signal = useMemo(() => collection.topK(k), [collection, k]);
  return useSignal(signal, { scope });
}
