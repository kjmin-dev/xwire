import {
  createComponent,
  createContext,
  createMemo,
  createSignal,
  onCleanup,
  useContext,
  type Accessor,
  type Context,
  type Element as SolidElement,
} from 'solid-js';
import {
  defaultScope,
  type EqualityFn,
  type ReactiveScope,
  type ReadableSignal,
  type WritableSignal,
} from '@xwire/core';

export interface ScopeProviderProps {
  scope: ReactiveScope;
  children?: SolidElement;
}

/** A static value, or an accessor read inside the adapter's own computation to switch sources. */
export type MaybeAccessor<T> = T | Accessor<T>;

/** Context carrying the active `ReactiveScope`; doubles as its own provider component. */
export const ScopeContext: Context<ReactiveScope> =
  /* @__PURE__ */ createContext<ReactiveScope>(defaultScope);

export function ScopeProvider(props: ScopeProviderProps): SolidElement {
  return createComponent(ScopeContext, {
    get value(): ReactiveScope {
      return props.scope;
    },
    get children(): SolidElement {
      return props.children;
    },
  });
}

export function useStoreScope(override?: ReactiveScope): ReactiveScope {
  return override ?? useContext(ScopeContext);
}

/**
 * Tracks an xwire signal as a Solid accessor. The accessor reads through to `signal.get()`, and
 * the subscription is released when the owning scope is disposed (including after server
 * rendering). Pass an accessor (`() => props.atom`) to switch sources reactively.
 */
export function useSignal<T>(
  signal: MaybeAccessor<ReadableSignal<T>>,
  scope?: ReactiveScope,
): Accessor<T> {
  const activeScope = useStoreScope(scope);
  // Notifications arrive from xwire's flush, which may run inside a Solid-owned scope.
  const [version, setVersion] = createSignal(0, { ownedWrite: true });
  const notify = (): void => {
    setVersion((v) => v + 1);
  };

  if (typeof signal !== 'function') {
    onCleanup(activeScope.subscribe(signal, notify));
    return () => {
      version();
      return signal.get();
    };
  }

  const current = createMemo(() => {
    const active = signal();
    onCleanup(activeScope.subscribe(active, notify));
    return active;
  });
  return () => {
    version();
    return current().get();
  };
}

export const useAtomValue: typeof useSignal = useSignal;

/**
 * Tracks a writable xwire signal as a `[accessor, setter]` tuple matching Solid's `createSignal`
 * ergonomics. Pass an accessor (`() => props.atom`) to switch targets reactively.
 */
export function useAtom<T>(
  signal: MaybeAccessor<WritableSignal<T>>,
  scope?: ReactiveScope,
): readonly [Accessor<T>, (next: T | ((prev: T) => T)) => void] {
  const getter = useSignal(signal, scope);
  const setter = (next: T | ((prev: T) => T)): void => {
    const target = typeof signal === 'function' ? signal() : signal;
    target.set(next);
  };
  return [getter, setter];
}

/**
 * Derives a slice of `source`. Dependents re-run only when `equals` reports a changed slice, and
 * an equal slice keeps its previous reference.
 */
export function useSelector<T, S>(
  source: MaybeAccessor<ReadableSignal<T>>,
  selector: (value: T) => S,
  equals?: EqualityFn<S>,
  scope?: ReactiveScope,
): Accessor<S> {
  const input = useSignal(source, scope);
  return createMemo<S>(() => selector(input()), { equals: equals ?? Object.is });
}
