import { onCleanup, type Accessor } from 'solid-js';
import type { ReactiveScope, ReadableSignal } from '@zwire/core';
import { useScope, useSignal, type MaybeAccessor } from './index.ts';

type TransactionHandle =
  | { readonly active: boolean; revert(): void }
  | { readonly closed: boolean; discard(): void };

function useTransactionHandle<H extends TransactionHandle>(
  create: (scope: ReactiveScope) => H,
  scope?: ReactiveScope,
): () => H {
  const activeScope = scope ?? useScope();
  let current: H | undefined;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    if (current && 'revert' in current) current.revert();
    else current?.discard();
    current = undefined;
  });
  return () => {
    if (disposed) throw new Error('Transaction owner disposed');
    if (!current || ('active' in current ? !current.active : current.closed))
      current = create(activeScope);
    return current;
  };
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
