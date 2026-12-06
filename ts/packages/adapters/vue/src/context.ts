import {
  defineComponent,
  getCurrentScope,
  hasInjectionContext,
  inject,
  onScopeDispose,
  provide,
  toValue,
  type DefineSetupFnComponent,
  type InjectionKey,
  type MaybeRefOrGetter,
} from 'vue';
import {
  createChildScope,
  defaultScope,
  disposeScope,
  type ReactiveScope,
  type ScopeMode,
  type Scoped,
} from '@zwire/core';

/** Options shared by every composable; `scope` overrides the provided scope. */
export interface HookOptions {
  scope?: ReactiveScope;
}

export interface ScopeProviderProps {
  /** Scope to provide. When omitted the provider creates one and disposes it on unmount. */
  scope?: ReactiveScope;
  /** Mode of the scope the provider creates; defaults to the mode of the enclosing scope. */
  mode?: ScopeMode;
}

/** Injection key carrying the active `ReactiveScope`; usable with `app.provide(ScopeKey, scope)`. */
export const ScopeKey: InjectionKey<ReactiveScope> = /* @__PURE__ */ Symbol('zwire.scope');

const SCOPE_GET: InjectionKey<(() => ReactiveScope) | undefined> = /* @__PURE__ */ Symbol();

/** Throws unless a Vue effect scope is active, so reactivity can never be silently lost. */
export function assertEffectScope(name: string): void {
  if (!getCurrentScope()) {
    throw new Error(`[@zwire/vue] ${name}() must be called inside setup() or an effect scope`);
  }
}

function ownScope(mode: ScopeMode | undefined): ReactiveScope {
  const child = createChildScope(useScope(), { mode });
  onScopeDispose(() => disposeScope(child));
  return child;
}

/**
 * Provides `scope` to every descendant of the current component (call inside `setup()`). Without
 * a scope it creates one bound to the enclosing scope and disposes it with the component.
 */
export function provideScope(scope?: ReactiveScope, options?: { mode?: ScopeMode }): ReactiveScope {
  if (scope?.disposed) throw new Error('[@zwire/vue] provideScope() received a disposed scope');
  const active = scope ?? ownScope(options?.mode);
  provide(ScopeKey, active);
  provide(SCOPE_GET, undefined);
  return active;
}

export const ScopeProvider: DefineSetupFnComponent<ScopeProviderProps> =
  /* @__PURE__ */ defineComponent(
    (props: ScopeProviderProps, { slots }) => {
      const parent = useScope();
      let owned: ReactiveScope | undefined;
      onScopeDispose(() => {
        if (owned) disposeScope(owned);
      });
      const active = (): ReactiveScope => {
        const given = props.scope;
        if (given === undefined) return (owned ??= createChildScope(parent, { mode: props.mode }));
        if (given.disposed) throw new Error('[@zwire/vue] ScopeProvider received a disposed scope');
        return given;
      };
      provide(ScopeKey, active());
      provide(SCOPE_GET, active);
      return () => slots.default?.();
    },
    { name: 'ScopeProvider', props: ['scope', 'mode'] },
  );

export function scopeSource(override?: ReactiveScope): MaybeRefOrGetter<ReactiveScope> {
  return (
    override ??
    (hasInjectionContext()
      ? (inject(SCOPE_GET, undefined) ?? inject(ScopeKey, defaultScope))
      : defaultScope)
  );
}

/** The provided scope, or `defaultScope` outside an injection context. */
export function useScope(): ReactiveScope {
  return toValue(scopeSource());
}

/** The instance of a `scoped()` definition for the active scope. */
export function useScoped<T>(definition: Scoped<T>, options?: HookOptions): T {
  return definition(toValue(scopeSource(options?.scope)));
}
