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
  createChildScope,
  defaultScope,
  disposeScope,
  subscribe,
  type EqualityFn,
  type FieldSubscribable,
  type ReactiveScope,
  type ReadableSignal,
  type ScopeMode,
  type Scoped,
  type WritableSignal,
} from '@zwire/core';

function isFieldSubscribable<T>(s: ReadableSignal<T>): s is FieldSubscribable<T> {
  return typeof (s as Partial<FieldSubscribable<T>>).subscribeField === 'function';
}

/** Options shared by every primitive; `scope` overrides the scope provided by `ScopeProvider`. */
export interface HookOptions {
  scope?: ReactiveScope;
}

export interface SelectorOptions<S> extends HookOptions {
  equals?: EqualityFn<S>;
}

export interface ScopeProviderProps {
  /** Scope to provide. When omitted the provider creates one and disposes it with its owner. */
  scope?: ReactiveScope;
  /** Mode of the scope the provider creates; defaults to the mode of the enclosing scope. */
  mode?: ScopeMode;
  children?: SolidElement;
}

/** A static value, or an accessor read inside the adapter's own computation to switch sources. */
export type MaybeAccessor<T> = T | Accessor<T>;

/** Context carrying the active `ReactiveScope`; doubles as its own provider component. */
export const ScopeContext: Context<ReactiveScope> =
  /* @__PURE__ */ createContext<ReactiveScope>(defaultScope);

export function ScopeProvider(props: ScopeProviderProps): SolidElement {
  const parent = useContext(ScopeContext);
  let owned: ReactiveScope | undefined;
  onCleanup(() => {
    if (owned) disposeScope(owned);
  });
  return createComponent(ScopeContext, {
    get value(): ReactiveScope {
      const given = props.scope;
      if (given === undefined) {
        return (owned ??= createChildScope(parent, { mode: untrack(() => props.mode) }));
      }
      if (given.disposed) throw new Error('[@zwire/solid] ScopeProvider received a disposed scope');
      return given;
    },
    get children(): SolidElement {
      return props.children;
    },
  });
}

/** The scope provided by the nearest `ScopeProvider`, or `defaultScope`. */
export function useScope(): ReactiveScope {
  return useContext(ScopeContext);
}

/** The instance of a `scoped()` definition for the active scope. */
export function useScoped<T>(definition: Scoped<T>, options?: HookOptions): T {
  return definition(options?.scope ?? useContext(ScopeContext));
}

/**
 * Tracks a zwire signal as a Solid accessor. The accessor reads through to `signal.get()`, and
 * the subscription is released when the owning scope is disposed (including after server
 * rendering). Pass an accessor (`() => props.atom`) to switch sources reactively.
 */
export function useSignal<T>(
  signal: MaybeAccessor<ReadableSignal<T>>,
  options?: HookOptions,
): Accessor<T> {
  const activeScope = options?.scope ?? useContext(ScopeContext);
  // Notifications arrive from zwire's flush, which may run inside a Solid-owned scope.
  const [version, setVersion] = createSignal(0, { ownedWrite: true });
  const notify = (): void => {
    setVersion((v) => v + 1);
  };

  if (typeof signal !== 'function') {
    onCleanup(subscribe(signal, notify, activeScope));
    return () => {
      version();
      return signal.get();
    };
  }

  const current = createMemo(() => {
    const active = signal();
    onCleanup(subscribe(active, notify, activeScope));
    return active;
  });
  return () => {
    version();
    return current().get();
  };
}

/**
 * Derives a slice of `source`. Dependents re-run only when `equals` reports a changed slice, and
 * an equal slice keeps its previous reference.
 */
export function useSelector<T, S>(
  source: MaybeAccessor<ReadableSignal<T>>,
  selector: (value: T) => S,
  equalsOrOptions?: EqualityFn<S> | SelectorOptions<S>,
): Accessor<S> {
  const opts = typeof equalsOrOptions === 'function' ? undefined : equalsOrOptions;
  const activeScope = opts?.scope ?? useContext(ScopeContext);
  const eq = (typeof equalsOrOptions === 'function' ? equalsOrOptions : opts?.equals) ?? Object.is;
  const [version, setVersion] = createSignal(0, { ownedWrite: true });
  const notify = (): void => {
    setVersion((v) => v + 1);
  };

  const subscribeTo = (sig: ReadableSignal<T>): (() => void) =>
    isFieldSubscribable(sig)
      ? sig.subscribeField(selector, notify, { equals: eq })
      : subscribe(sig, notify, activeScope);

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
  options?: HookOptions,
): readonly [Accessor<T>, WritableSignal<T>['set']] {
  const value = useSignal(signal, options);
  return [value, (next) => (typeof signal === 'function' ? untrack(signal) : signal).set(next)];
}
