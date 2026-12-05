import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useDeferredValue,
  useInsertionEffect,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  defaultScope,
  type EqualityFn,
  type ReactiveScope,
  type ReadableSignal,
  type WritableSignal,
} from '@xwire/core';
import { SelectorStabilizer } from './stabilizer.ts';

export { SelectorStabilizer };

export interface ScopeProviderProps {
  scope: ReactiveScope;
  children?: ReactNode;
}

export interface DeferredSignalResult<T> {
  readonly value: T;
  readonly isPending: boolean;
}

const ScopeContext = /* @__PURE__ */ createContext<ReactiveScope>(defaultScope);

export function ScopeProvider(props: ScopeProviderProps): ReactElement {
  return createElement(ScopeContext.Provider, { value: props.scope }, props.children);
}

export function useStoreScope(override?: ReactiveScope): ReactiveScope {
  const ctx = useContext(ScopeContext);
  return override ?? ctx;
}

export function useSignal<T>(signal: ReadableSignal<T>, scope?: ReactiveScope): T {
  const activeScope = useStoreScope(scope);
  const sub = useCallback(
    (onStoreChange: () => void) =>
      activeScope.subscribe(signal, () => {
        onStoreChange();
      }),
    [activeScope, signal],
  );
  const get = useCallback(() => signal.get(), [signal]);
  return useSyncExternalStore(sub, get, get);
}

export const useAtomValue: typeof useSignal = useSignal;

export function useAtom<T>(
  signal: WritableSignal<T>,
  scope?: ReactiveScope,
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const value = useSignal(signal, scope);
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      signal.set(next);
    },
    [signal],
  );
  return [value, set];
}

export function useDeferredSignal<T>(
  signal: ReadableSignal<T>,
  scope?: ReactiveScope,
): DeferredSignalResult<T> {
  const live = useSignal(signal, scope);
  const deferred = useDeferredValue(live);
  return {
    value: deferred,
    isPending: !Object.is(live, deferred),
  };
}

export const useDeferredAtomValue: typeof useDeferredSignal = useDeferredSignal;

export function useSelector<T, S>(
  source: ReadableSignal<T>,
  selector: (value: T) => S,
  equals?: EqualityFn<S>,
  scope?: ReactiveScope,
): S {
  const activeScope = useStoreScope(scope);
  const eq = equals ?? Object.is;
  const [stabilizer] = useState(() => new SelectorStabilizer<T, S>(eq));

  const sub = useCallback(
    (onStoreChange: () => void) =>
      activeScope.subscribe(source, (nextVal) => {
        if (stabilizer.shouldNotify(nextVal)) onStoreChange();
      }),
    [activeScope, source, stabilizer],
  );

  const get = useCallback(
    () => stabilizer.getSnapshot(source.get(), selector, eq),
    [stabilizer, source, selector, eq],
  );

  const selected = useSyncExternalStore(sub, get, get);

  useInsertionEffect(() => {
    stabilizer.syncCommitted(selector, selected, eq);
  }, [stabilizer, selector, selected, eq]);

  return selected;
}
