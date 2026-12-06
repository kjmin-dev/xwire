'use client';

import { useEffect, useMemo } from 'react';
import type { ReactiveScope, ReadableSignal } from '@zwire/core';
import { useScope, useSignal } from './index.ts';

type TransactionHandle =
  | { readonly active: boolean; revert(): void }
  | { readonly closed: boolean; discard(): void };

function createOwner<H extends TransactionHandle>(
  create: (scope: ReactiveScope) => H,
  activeScope: ReactiveScope,
) {
  let current: H | undefined;
  let disposed = false;
  return {
    open: () => {
      disposed = false;
    },
    get: (): H => {
      if (disposed) throw new Error('Transaction owner disposed');
      if (!current || ('active' in current ? !current.active : current.closed))
        current = create(activeScope);
      return current;
    },
    close: () => {
      disposed = true;
      if (current && 'revert' in current) current.revert();
      else current?.discard();
      current = undefined;
    },
  };
}

function useTransactionHandle<H extends TransactionHandle>(
  create: (scope: ReactiveScope) => H,
  scope?: ReactiveScope,
): () => H {
  const ctx = useScope();
  const activeScope = scope ?? ctx;
  const owner = useMemo(() => createOwner(create, activeScope), [create, activeScope]);
  useEffect(() => {
    owner.open();
    return owner.close;
  }, [owner]);
  return owner.get;
}

/** Lazily open a layer for this component. Unmount reverts an open layer. */
export function useOptimistic<H extends { readonly active: boolean; revert(): void }>(
  create: (scope: ReactiveScope) => H,
  scope?: ReactiveScope,
): () => H {
  return useTransactionHandle(create, scope);
}

/** Lazily open a draft for this component. Unmount discards an open draft. */
export function useDraft<H extends { readonly closed: boolean; discard(): void }>(
  create: (scope: ReactiveScope) => H,
  scope?: ReactiveScope,
): () => H {
  return useTransactionHandle(create, scope);
}

export function useCollectionTopK<T>(
  collection: { topK(k: number): ReadableSignal<readonly T[]> },
  k: number,
  scope?: ReactiveScope,
): readonly T[] {
  const signal = useMemo(() => collection.topK(k), [collection, k]);
  return useSignal(signal, { scope });
}
