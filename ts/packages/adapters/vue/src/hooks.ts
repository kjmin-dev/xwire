import { onScopeDispose, watch, toValue, type MaybeRefOrGetter, type Ref } from 'vue';
import type { ReactiveScope, ReadableSignal } from '@zwire/core';
import { useSignal } from './index.ts';
import { scopeSource } from './context.ts';

type TransactionHandle =
  | { readonly active: boolean; revert(): void }
  | { readonly closed: boolean; discard(): void };

function useTransactionHandle<H extends TransactionHandle>(
  create: (scope: ReactiveScope) => H,
  scope?: ReactiveScope,
): () => H {
  const source = scopeSource(scope);
  let current: H | undefined;
  let disposed = false;
  const close = (): void => {
    const previous = current;
    current = undefined;
    if (previous && 'revert' in previous) previous.revert();
    else previous?.discard();
  };
  if (typeof source === 'function') watch(source, close, { flush: 'sync' });
  onScopeDispose(() => {
    disposed = true;
    close();
  });
  return () => {
    if (disposed) throw new Error('Transaction owner disposed');
    if (!current || ('active' in current ? !current.active : current.closed))
      current = create(toValue(source));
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
  collection: MaybeRefOrGetter<{ topK(k: number): ReadableSignal<readonly T[]> }>,
  k: MaybeRefOrGetter<number>,
  scope?: ReactiveScope,
): Readonly<Ref<readonly T[]>> {
  return useSignal(() => toValue(collection).topK(toValue(k)), { scope });
}
