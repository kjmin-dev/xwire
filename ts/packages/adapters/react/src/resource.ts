'use client';

import { useMemo } from 'react';
import type { Resource } from '@zwire/core/resource';
import { useSignal, type HookOptions } from './index.ts';
import { snapshot, type ResourceSnapshot } from './resource-view.ts';

export type { ResourceSnapshot } from './resource-view.ts';

/** A resource's current state plus its actions. A new object is returned on every change. */
export type ResourceView<T> = ResourceSnapshot<T> & {
  readonly refetch: () => void;
  readonly mutate: (next: T | ((prev: T | undefined) => T)) => void;
};

/**
 * Reads a resource without suspending: check `status` (or `pending` / `error`) and render
 * accordingly. `data` keeps the last successful value while refreshing and after an error.
 */
export function useResource<T>(resource: Resource<T>, options?: HookOptions): ResourceView<T> {
  const state = useSignal(resource.state, options);
  const actions = useMemo(
    () => ({
      refetch: (): void => resource.refetch(),
      mutate: (next: T | ((prev: T | undefined) => T)): void => resource.mutate(next),
    }),
    [resource],
  );
  return useMemo(() => ({ ...snapshot(state), ...actions }), [state, actions]);
}

/**
 * Reads a resource through Suspense: suspends on the initial load, throws a load error to the
 * nearest error boundary, and returns the last value while refreshing.
 */
export function useSuspenseResource<T>(resource: Resource<T>, options?: HookOptions): T {
  const state = useSignal(resource.state, options);
  switch (state.status) {
    case 'pending':
      throw state.promise;
    case 'error':
      throw state.error;
    case 'disposed':
      throw new Error('[@zwire/react] useSuspenseResource() received a disposed resource');
    default:
      return state.value;
  }
}
