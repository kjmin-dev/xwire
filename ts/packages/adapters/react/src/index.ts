'use client';

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useDeferredValue,
  useInsertionEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  defaultScope,
  type EqualityFn,
  type FieldSubscribable,
  type ReactiveScope,
  type ReadableSignal,
  type WritableSignal,
} from '@zwire/core';
import { SelectorStabilizer } from './stabilizer.ts';

export { SelectorStabilizer };

function isFieldSubscribable<T>(s: ReadableSignal<T>): s is FieldSubscribable<T> {
  return typeof (s as Partial<FieldSubscribable<T>>).subscribeField === 'function';
}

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
    (notify: () => void) => activeScope.subscribe(signal, notify),
    [activeScope, signal],
  );
  const get = useCallback(() => signal.get(), [signal]);
  return useSyncExternalStore(sub, get, get);
}

export const useAtomValue: typeof useSignal = useSignal;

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
  const isField = isFieldSubscribable(source);
  const fieldSelector = isField ? selector : undefined;
  const fieldEq = isField ? eq : undefined;
  const [stabilizer] = useState(() => new SelectorStabilizer<T, S>(eq));
  const notifyRef = useRef<(() => void) | undefined>(undefined);

  const sub = useCallback(
    (onStoreChange: () => void) => {
      notifyRef.current = onStoreChange;
      const unsub =
        isField && fieldSelector !== undefined
          ? source.subscribeField(
              fieldSelector,
              (nextSel) => {
                const snap = source.peek !== undefined ? source.peek() : source.get();
                if (stabilizer.shouldNotifySelected(snap, nextSel)) onStoreChange();
              },
              { equals: fieldEq },
            )
          : activeScope.subscribe(source, (nextVal) => {
              if (stabilizer.shouldNotify(nextVal)) onStoreChange();
            });
      return () => {
        if (notifyRef.current === onStoreChange) notifyRef.current = undefined;
        unsub();
      };
    },
    [activeScope, source, stabilizer, isField, fieldSelector, fieldEq],
  );

  const get = useCallback(
    () => stabilizer.getSnapshot(source.get(), selector, eq),
    [stabilizer, source, selector, eq],
  );

  const selected = useSyncExternalStore(sub, get, get);

  useInsertionEffect(() => {
    stabilizer.syncCommitted(selector, selected, eq);
    const live = source.get();
    if (!Object.is(stabilizer._si, live) && stabilizer.shouldNotify(live)) {
      notifyRef.current?.();
    }
  }, [stabilizer, source, selector, selected, eq]);

  return selected;
}

/** Live value and stable setter, including updater functions. */
export function useAtom<T>(
  signal: WritableSignal<T>,
  scope?: ReactiveScope,
): readonly [T, WritableSignal<T>['set']] {
  const value = useSignal(signal, scope);
  const set = useCallback((next: T | ((prev: T) => T)) => signal.set(next), [signal]);
  return [value, set];
}
