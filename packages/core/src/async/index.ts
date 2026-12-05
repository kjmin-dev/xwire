import {
  registerKeyedSignal,
  registerScopeCleanup,
  resolveScope,
  runUntracked,
  type AtomNode,
  type ScopeImpl,
} from '../core/internal.ts';
import type {
  Computed,
  EqualityFn,
  ReactiveScope,
  ReadableSignal,
  Subscriber,
  Unsubscribe,
  WritableSignal,
} from '../core/types.ts';

export type ResourceStatus = 'idle' | 'pending' | 'ready' | 'error';

export interface ResourceState<T> {
  readonly status: ResourceStatus;
  readonly data: T | undefined;
  readonly error: unknown;
  readonly isPending: boolean;
  readonly isRefetching: boolean;
}

export interface ResourceFetcherContext<T> {
  readonly signal: AbortSignal;
  readonly previousData: T | undefined;
}

export type ResourceFetcher<T, S = undefined> = (
  source: S,
  context: ResourceFetcherContext<T>,
) => Promise<T> | T;

export interface ResourceOptions<T> {
  scope?: ReactiveScope;
  initialValue?: T;
  key?: string;
  enabled?: boolean | (() => boolean);
  abortOnUnwatch?: boolean;
  equals?: EqualityFn<T>;
}

export interface Resource<T> extends Computed<ResourceState<T>> {
  readonly data: Computed<T | undefined>;
  readonly error: Computed<unknown>;
  readonly loading: Computed<boolean>;
  readonly status: Computed<ResourceStatus>;
  refetch(): Promise<T | undefined>;
  mutate(next: T | ((prev: T | undefined) => T)): void;
  abort(): void;
  dispose(): void;
}

function isReadableSignal<S>(v: unknown): v is ReadableSignal<S> {
  return v !== null && typeof v === 'object' && typeof (v as ReadableSignal<S>).get === 'function';
}

function isPromiseLike<T>(v: unknown): v is PromiseLike<T> {
  return (
    v !== null &&
    (typeof v === 'object' || typeof v === 'function') &&
    typeof (v as PromiseLike<T>).then === 'function'
  );
}

export function createResource<T>(
  fetcher: (source: undefined, context: ResourceFetcherContext<T>) => Promise<T> | T,
  options?: ResourceOptions<T>,
): Resource<T>;
export function createResource<T, S>(
  source: ReadableSignal<S> | (() => S),
  fetcher: ResourceFetcher<T, S>,
  options?: ResourceOptions<T>,
): Resource<T>;
export function createResource<T, S = undefined>(
  sourceOrFetcher:
    | ReadableSignal<S>
    | (() => S)
    | ((source: undefined, context: ResourceFetcherContext<T>) => Promise<T> | T),
  fetcherOrOptions?: ResourceFetcher<T, S> | ResourceOptions<T>,
  maybeOptions?: ResourceOptions<T>,
): Resource<T> {
  const hasSource = typeof fetcherOrOptions === 'function';
  const readSource: () => S = hasSource
    ? isReadableSignal<S>(sourceOrFetcher)
      ? () => sourceOrFetcher.get()
      : (sourceOrFetcher as () => S)
    : () => undefined as S;
  const fetcher = (hasSource ? fetcherOrOptions : sourceOrFetcher) as ResourceFetcher<T, S>;
  const opts: ResourceOptions<T> | undefined =
    typeof fetcherOrOptions === 'function' ? maybeOptions : fetcherOrOptions;

  const sc: ScopeImpl = resolveScope(opts?.scope);
  const eq = opts?.equals;
  const abortOnUnwatch = opts?.abortOnUnwatch !== false;
  const enabledOpt = opts?.enabled;

  let hydratedInit = false;
  let initialData: T | undefined = opts?.initialValue;
  const key = opts?.key;
  if (key !== undefined && sc._hydrated?.has(key)) {
    initialData = sc._hydrated.get(key) as T;
    sc._hydrated.delete(key);
    if (sc._hydrated.size === 0) sc._hydrated = undefined;
    hydratedInit = true;
  }

  const hasInitial = hydratedInit || opts?.initialValue !== undefined;
  let ctrl: AbortController | undefined;
  let runId = 0;
  let disposed = false;

  const cancelInFlight = (): void => {
    runId++;
    if (ctrl !== undefined) {
      const c = ctrl;
      ctrl = undefined;
      c.abort();
    }
  };

  const stateAtom: AtomNode<ResourceState<T>> = sc.atom<ResourceState<T>>(
    {
      status: hasInitial ? 'ready' : 'idle',
      data: initialData,
      error: undefined,
      isPending: false,
      isRefetching: false,
    },
    {
      onUnwatched: abortOnUnwatch
        ? () => {
            if (ctrl !== undefined) {
              cancelInFlight();
            }
          }
        : undefined,
    },
  );

  const setReadyData = (val: T | undefined): void => {
    const cur = runUntracked(sc, () => stateAtom.get());
    const nextData =
      cur.data !== undefined &&
      val !== undefined &&
      (eq ? eq(cur.data, val) : Object.is(cur.data, val))
        ? cur.data
        : val;
    stateAtom.setValue({
      status: 'ready',
      data: nextData,
      error: undefined,
      isPending: false,
      isRefetching: false,
    });
  };

  const execute = (src: S): Promise<T | undefined> => {
    if (disposed || sc.disposed)
      return Promise.resolve(runUntracked(sc, () => stateAtom.get().data));
    cancelInFlight();
    const myRun = ++runId;
    const myCtrl = new AbortController();
    ctrl = myCtrl;

    const prev = runUntracked(sc, () => stateAtom.get());
    const hasPrevData = prev.status === 'ready' || prev.data !== undefined;

    let result: Promise<T> | T;
    try {
      result = runUntracked(sc, () =>
        fetcher(src, { signal: myCtrl.signal, previousData: prev.data }),
      );
    } catch (err) {
      if (myRun !== runId || disposed) return Promise.resolve(undefined);
      ctrl = undefined;
      stateAtom.setValue({
        status: 'error',
        data: prev.data,
        error: err,
        isPending: false,
        isRefetching: false,
      });
      return Promise.resolve(undefined);
    }

    if (!isPromiseLike<T>(result)) {
      if (myRun !== runId || disposed) return Promise.resolve(undefined);
      ctrl = undefined;
      setReadyData(result);
      return Promise.resolve(runUntracked(sc, () => stateAtom.get().data));
    }

    stateAtom.setValue({
      status: 'pending',
      data: prev.data,
      error: undefined,
      isPending: true,
      isRefetching: hasPrevData,
    });

    return Promise.resolve(result).then(
      (val) => {
        if (myRun !== runId || disposed || myCtrl.signal.aborted) {
          return undefined;
        }
        ctrl = undefined;
        setReadyData(val);
        return runUntracked(sc, () => stateAtom.get().data);
      },
      (err: unknown) => {
        if (myRun !== runId || disposed || myCtrl.signal.aborted) {
          return undefined;
        }
        ctrl = undefined;
        const cur = runUntracked(sc, () => stateAtom.get());
        stateAtom.setValue({
          status: 'error',
          data: cur.data,
          error: err,
          isPending: false,
          isRefetching: false,
        });
        return undefined;
      },
    );
  };

  const data: Computed<T | undefined> = sc.computed<T | undefined>(
    () => stateAtom.get().data,
    eq !== undefined
      ? {
          equals: (a, b) => (a !== undefined && b !== undefined ? eq(a, b) : Object.is(a, b)),
        }
      : undefined,
  );
  const error: Computed<unknown> = sc.computed(() => stateAtom.get().error);
  const loading: Computed<boolean> = sc.computed(() => stateAtom.get().isPending);
  const status: Computed<ResourceStatus> = sc.computed(() => stateAtom.get().status);

  const mutate = (next: T | ((prev: T | undefined) => T)): void => {
    if (disposed || sc.disposed) return;
    cancelInFlight();
    const prev = runUntracked(sc, () => stateAtom.get().data);
    const val = typeof next === 'function' ? (next as (p: T | undefined) => T)(prev) : next;
    setReadyData(val);
  };

  if (key !== undefined && !sc.disposed) {
    const keyedHandle: WritableSignal<T | undefined> = {
      get: () => stateAtom.get().data,
      set: (next) => {
        if (typeof next === 'function') {
          mutate(next as (prev: T | undefined) => T);
        } else {
          cancelInFlight();
          setReadyData(next);
        }
      },
      setValue: (val) => {
        cancelInFlight();
        setReadyData(val);
      },
    };
    registerKeyedSignal(sc, key, keyedHandle);
  }

  let skipHydratedFirst = hydratedInit;
  const stopEffect: Unsubscribe =
    sc.mode === 'ssr'
      ? () => {}
      : sc.effect(() => {
          const isEnabled = typeof enabledOpt === 'function' ? enabledOpt() : enabledOpt !== false;
          const src = readSource();
          if (!isEnabled) return;
          if (skipHydratedFirst) {
            skipHydratedFirst = false;
            return;
          }
          void execute(src);
        });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unregScope();
    cancelInFlight();
    stopEffect();
  };
  const unregScope = registerScopeCleanup(sc, dispose);

  return {
    get(): ResourceState<T> {
      return stateAtom.get();
    },
    subscribe(listener: Subscriber<ResourceState<T>>): Unsubscribe {
      return stateAtom.subscribe(listener);
    },
    data,
    error,
    loading,
    status,
    refetch(): Promise<T | undefined> {
      if (disposed || sc.disposed || sc.mode === 'ssr') {
        return Promise.resolve(runUntracked(sc, () => stateAtom.get().data));
      }
      return execute(runUntracked(sc, readSource));
    },
    mutate,
    abort(): void {
      if (ctrl === undefined) return;
      cancelInFlight();
      const cur = runUntracked(sc, () => stateAtom.get());
      if (cur.status === 'pending') {
        stateAtom.setValue({
          status: cur.data !== undefined ? 'ready' : 'idle',
          data: cur.data,
          error: cur.error,
          isPending: false,
          isRefetching: false,
        });
      }
    },
    dispose,
  };
}
