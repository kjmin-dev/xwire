import type { Resource } from '@zwire/core/resource';
import { useSignal, type HookOptions, type MaybeGetter } from './index.ts';
import { snapshot, type ResourceSnapshot } from './resource-view.ts';

export type { ResourceSnapshot } from './resource-view.ts';

/** A resource's current state as reactive getters, plus its actions. */
export interface ResourceView<T> {
  readonly status: ResourceSnapshot<T>['status'];
  /** The last successful value; kept while refreshing and after an error. */
  readonly data: T | undefined;
  readonly error: unknown;
  /** True while the first load or a refresh is in flight. */
  readonly pending: boolean;
  readonly refetch: () => void;
  readonly mutate: (next: T | ((prev: T | undefined) => T)) => void;
}

function read<T>(resource: MaybeGetter<Resource<T>>): Resource<T> {
  return typeof resource === 'function' ? resource() : resource;
}

/** Reads a resource from runes code. Pass a getter to follow a resource that changes. */
export function useResource<T>(
  resource: MaybeGetter<Resource<T>>,
  options?: HookOptions,
): ResourceView<T> {
  const state = useSignal(() => read(resource).state, options);
  return {
    get status(): ResourceSnapshot<T>['status'] {
      return state.current.status;
    },
    get data(): T | undefined {
      return snapshot(state.current).data;
    },
    get error(): unknown {
      return snapshot(state.current).error;
    },
    get pending(): boolean {
      return snapshot(state.current).pending;
    },
    refetch: () => read(resource).refetch(),
    mutate: (next) => read(resource).mutate(next),
  };
}
