import {
  createComponent,
  createContext,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  useContext,
  type Accessor,
  type Context,
  type Element as SolidElement,
} from 'solid-js';
import {
  defaultScope,
  type EqualityFn,
  type FieldSubscribable,
  type ReactiveScope,
  type ReadableSignal,
  type WritableSignal,
} from '@zwire/core';

function isFieldSubscribable<T>(s: ReadableSignal<T>): s is FieldSubscribable<T> {
  return typeof (s as Partial<FieldSubscribable<T>>).subscribeField === 'function';
}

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
 * Tracks a zwire signal as a Solid accessor. The accessor reads through to `signal.get()`, and
 * the subscription is released when the owning scope is disposed (including after server
 * rendering). Pass an accessor (`() => props.atom`) to switch sources reactively.
 */
export function useSignal<T>(
  signal: MaybeAccessor<ReadableSignal<T>>,
  scope?: ReactiveScope,
): Accessor<T> {
  const activeScope = useStoreScope(scope);
  // Notifications arrive from zwire's flush, which may run inside a Solid-owned scope.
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
 * Derives a slice of `source`. Dependents re-run only when `equals` reports a changed slice, and
 * an equal slice keeps its previous reference.
 */
export function useSelector<T, S>(
  source: MaybeAccessor<ReadableSignal<T>>,
  selector: (value: T) => S,
  equals?: EqualityFn<S>,
  scope?: ReactiveScope,
): Accessor<S> {
  const activeScope = useStoreScope(scope);
  const eq = equals ?? Object.is;
  const [version, setVersion] = createSignal(0, { ownedWrite: true });
  const notify = (): void => {
    setVersion((v) => v + 1);
  };

  const subscribeTo = (sig: ReadableSignal<T>): (() => void) =>
    isFieldSubscribable(sig)
      ? sig.subscribeField(selector, notify, { equals: eq })
      : activeScope.subscribe(sig, notify);

  if (typeof source !== 'function') {
    onCleanup(subscribeTo(source));
    return createMemo<S>(
      () => {
        version();
        return selector(source.get());
      },
      { equals: eq },
    );
  }

  const current = createMemo(() => {
    const active = source();
    onCleanup(subscribeTo(active));
    return active;
  });
  return createMemo<S>(
    () => {
      version();
      return selector(current().get());
    },
    { equals: eq },
  );
}

/** The setter resolves the latest source when an accessor switches atoms. */
export function useAtom<T>(
  signal: MaybeAccessor<WritableSignal<T>>,
  scope?: ReactiveScope,
): readonly [Accessor<T>, WritableSignal<T>['set']] {
  const value = useSignal(signal, scope);
  return [value, (next) => (typeof signal === 'function' ? untrack(signal) : signal).set(next)];
}
