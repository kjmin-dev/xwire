'use client';

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useInsertionEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  createRoot,
  createScope,
  defaultScope,
  disposeScope,
  onCleanup,
  subscribe,
  type EqualityFn,
  type FieldSubscribable,
  type ReactiveScope,
  type ReadableSignal,
  type ScopeMode,
  type Scoped,
  type WritableSignal,
} from '@zwire/core';
import { SelectorStabilizer } from './stabilizer.ts';

export { SelectorStabilizer };

function isFieldSubscribable<T>(s: ReadableSignal<T>): s is FieldSubscribable<T> {
  return typeof (s as Partial<FieldSubscribable<T>>).subscribeField === 'function';
}

/** Options shared by every hook; `scope` overrides the scope provided by `ScopeProvider`. */
export interface HookOptions {
  scope?: ReactiveScope;
}

export interface SelectorOptions<S> extends HookOptions {
  equals?: EqualityFn<S>;
}

export interface ScopeProviderProps {
  /** Scope to provide. When omitted the provider creates one and disposes it on unmount. */
  scope?: ReactiveScope;
  /** Mode of the scope the provider creates; defaults to the mode of the enclosing scope. */
  mode?: ScopeMode;
  children?: ReactNode;
}

export interface DeferredSignalResult<T> {
  readonly value: T;
  readonly isPending: boolean;
}

const ScopeContext = /* @__PURE__ */ createContext<ReactiveScope>(defaultScope);

interface OwnedScope {
  readonly parent: ReactiveScope;
  readonly mode: ScopeMode;
  readonly scope: ReactiveScope;
}

/** Commit bookkeeping for a provider-owned scope; read and written only inside effects. */
interface OwnedLink {
  live: number;
  unlink: (() => void) | undefined;
}

const LINKS = /* @__PURE__ */ new WeakMap<ReactiveScope, OwnedLink>();

function ownScope(parent: ReactiveScope, mode: ScopeMode): OwnedScope {
  // Detached until commit, so a render React abandons leaves nothing reachable from the parent.
  return { parent, mode, scope: createScope({ mode }) };
}

function OwnedScopeProvider(props: ScopeProviderProps): ReactElement {
  const parent = useContext(ScopeContext);
  const mode = props.mode ?? parent.mode;
  const [held, setHeld] = useState(() => ownScope(parent, mode));
  let owned = held;
  if (owned.parent !== parent || owned.mode !== mode || owned.scope.disposed) {
    owned = ownScope(parent, mode);
    setHeld(owned);
  }
  useEffect(() => {
    const scope = owned.scope;
    if (scope.disposed) {
      // Effects were torn down and replayed without a render (a hidden subtree shown again).
      queueMicrotask(() => {
        setHeld((current) => (current === owned ? ownScope(owned.parent, owned.mode) : current));
      });
      return undefined;
    }
    let link = LINKS.get(scope);
    if (link === undefined) LINKS.set(scope, (link = { live: 0, unlink: undefined }));
    const active = link;
    active.live++;
    active.unlink ??= createRoot((dispose) => {
      onCleanup(() => disposeScope(scope));
      return dispose;
    }, owned.parent);
    return () => {
      active.live--;
      // StrictMode replays effects synchronously; dispose only when the unmount is final.
      queueMicrotask(() => {
        const unlink = active.unlink;
        if (active.live === 0 && unlink !== undefined) {
          active.unlink = undefined;
          unlink();
        }
      });
    };
  }, [owned]);
  return createElement(ScopeContext.Provider, { value: owned.scope }, props.children);
}

export function ScopeProvider(props: ScopeProviderProps): ReactElement {
  const scope = props.scope;
  if (scope === undefined) return createElement(OwnedScopeProvider, props);
  if (scope.disposed) throw new Error('[@zwire/react] ScopeProvider received a disposed scope');
  return createElement(ScopeContext.Provider, { value: scope }, props.children);
}

/** The scope provided by the nearest `ScopeProvider`, or `defaultScope`. */
export function useScope(): ReactiveScope {
  return useContext(ScopeContext);
}

/** The instance of a `scoped()` definition for the active scope. */
export function useScoped<T>(definition: Scoped<T>, options?: HookOptions): T {
  const ctx = useContext(ScopeContext);
  return definition(options?.scope ?? ctx);
}

export function useSignal<T>(signal: ReadableSignal<T>, options?: HookOptions): T {
  const ctx = useContext(ScopeContext);
  const activeScope = options?.scope ?? ctx;
  const sub = useCallback(
    (notify: () => void) => subscribe(signal, notify, activeScope),
    [activeScope, signal],
  );
  const get = useCallback(() => signal.get(), [signal]);
  return useSyncExternalStore(sub, get, get);
}

export function useDeferredSignal<T>(
  signal: ReadableSignal<T>,
  options?: HookOptions,
): DeferredSignalResult<T> {
  const live = useSignal(signal, options);
  const deferred = useDeferredValue(live);
  return {
    value: deferred,
    isPending: !Object.is(live, deferred),
  };
}

export function useSelector<T, S>(
  source: ReadableSignal<T>,
  selector: (value: T) => S,
  equalsOrOptions?: EqualityFn<S> | SelectorOptions<S>,
): S {
  const ctx = useContext(ScopeContext);
  const opts = typeof equalsOrOptions === 'function' ? undefined : equalsOrOptions;
  const activeScope = opts?.scope ?? ctx;
  const eq = (typeof equalsOrOptions === 'function' ? equalsOrOptions : opts?.equals) ?? Object.is;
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
          : subscribe(
              source,
              (nextVal) => {
                if (stabilizer.shouldNotify(nextVal)) onStoreChange();
              },
              activeScope,
            );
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
  options?: HookOptions,
): readonly [T, WritableSignal<T>['set']] {
  const value = useSignal(signal, options);
  const set = useCallback((next: T | ((prev: T) => T)) => signal.set(next), [signal]);
  return [value, set];
}
