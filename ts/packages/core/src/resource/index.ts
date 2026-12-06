import { registerScopeCleanup, resolveScope } from '../core/internal.ts';
import type { ReactiveScope, ReadonlyAtom, Unsubscribe } from '../core/types.ts';

export type ResourceState<T> =
  | { readonly status: 'pending'; readonly promise: Promise<void> }
  | { readonly status: 'refreshing'; readonly value: T }
  | { readonly status: 'ready'; readonly value: T }
  | { readonly status: 'error'; readonly error: unknown; readonly value: T | undefined }
  | { readonly status: 'disposed' };

export interface ResourceOptions<T> {
  scope?: ReactiveScope;
  initialValue?: T;
}

export interface Resource<T> {
  readonly state: ReadonlyAtom<ResourceState<T>>;
  /** Return the last successful result, suspend on the initial load, or throw the load error. */
  read(): T;
  /** Abort any in-flight load and re-run the loader while preserving reactive dependencies. */
  refetch(): void;
  /** Locally update the resolved value (aborting any in-flight request). */
  mutate(next: T | ((prev: T | undefined) => T)): void;
  dispose(): void;
}

/** Synchronous signal reads in load select its dependencies. SSR runs the loader once. */
export function resource<T>(
  load: (signal: AbortSignal) => PromiseLike<T>,
  options?: ResourceOptions<T>,
): Resource<T> {
  const scope = resolveScope(options?.scope);
  if (scope.disposed) throw new Error('Resource scope disposed');
  const state = scope.atom<ResourceState<T>>({ status: 'disposed' });
  const reload = scope.atom(0);
  let previous: { value: T } | undefined =
    options !== undefined && 'initialValue' in options
      ? { value: options.initialValue as T }
      : undefined;
  let cancel: Unsubscribe | undefined;
  let stop: Unsubscribe | undefined;
  let disposed = false;

  async function publish(signal: AbortSignal, wake: () => void): Promise<void> {
    let next: ResourceState<T>;
    try {
      next = { status: 'ready', value: await load(signal) };
    } catch (error) {
      next = { status: 'error', error, value: previous?.value };
    }
    if (signal.aborted) return;
    cancel = undefined;
    if (next.status === 'ready') previous = { value: next.value };
    wake();
    state.setValue(next);
  }

  function start(): void {
    reload.get();
    if (cancel) scope.untracked(cancel);
    if (disposed) return;
    const controller = new AbortController();
    let wake!: () => void;
    const suspended = new Promise<void>((resolve) => {
      wake = resolve;
    });
    cancel = () => {
      wake();
      controller.abort();
    };
    state.setValue(
      previous
        ? { status: 'refreshing', value: previous.value }
        : { status: 'pending', promise: suspended },
    );
    if (controller.signal.aborted) return;

    void publish(controller.signal, wake);
  }

  function refetch(): void {
    if (disposed) return;
    if (scope.mode === 'ssr') scope.untracked(start);
    else reload.set((n) => n + 1);
  }

  function mutate(next: T | ((prev: T | undefined) => T)): void {
    if (disposed) return;
    if (cancel) {
      const abort = cancel;
      cancel = undefined;
      scope.untracked(abort);
    }
    const value =
      typeof next === 'function'
        ? scope.untracked(() => (next as (prev: T | undefined) => T)(previous?.value))
        : next;
    previous = { value };
    state.setValue({ status: 'ready', value });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    unregister();
    try {
      stop?.();
    } finally {
      cancel?.();
      cancel = previous = undefined;
      state.setValue({ status: 'disposed' });
    }
  }

  const unregister = registerScopeCleanup(scope, dispose);
  try {
    if (scope.mode === 'ssr') scope.untracked(start);
    else stop = scope.effect(start);
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    state,
    read() {
      const current = state.get();
      switch (current.status) {
        case 'pending':
          throw current.promise;
        case 'error':
          throw current.error;
        case 'disposed':
          throw new Error('Resource disposed');
        default:
          return current.value;
      }
    },
    refetch,
    mutate,
    dispose,
  };
}
