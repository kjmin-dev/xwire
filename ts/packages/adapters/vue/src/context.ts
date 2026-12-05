import {
  defineComponent,
  hasInjectionContext,
  inject,
  provide,
  toValue,
  type DefineSetupFnComponent,
  type InjectionKey,
  type MaybeRefOrGetter,
} from 'vue';
import { defaultScope, type ReactiveScope } from '@zwire/core';

export interface ScopeProviderProps {
  scope: ReactiveScope;
}

/** Injection key carrying the active `ReactiveScope`; usable with `app.provide(ScopeKey, scope)`. */
export const ScopeKey: InjectionKey<ReactiveScope> = /* @__PURE__ */ Symbol('zwire.scope');

const SCOPE_GET: InjectionKey<(() => ReactiveScope) | undefined> = /* @__PURE__ */ Symbol();

/** Provides `scope` to every descendant of the current component (call inside `setup()`). */
export function provideScope(scope: ReactiveScope): void {
  provide(ScopeKey, scope);
  provide(SCOPE_GET, undefined);
}

export const ScopeProvider: DefineSetupFnComponent<ScopeProviderProps> =
  /* @__PURE__ */ defineComponent(
    (props: ScopeProviderProps, { slots }) => {
      provide(ScopeKey, props.scope);
      provide(SCOPE_GET, () => props.scope);
      return () => slots.default?.();
    },
    { name: 'ScopeProvider', props: ['scope'] },
  );

export function scopeSource(override?: ReactiveScope): MaybeRefOrGetter<ReactiveScope> {
  return (
    override ??
    (hasInjectionContext()
      ? (inject(SCOPE_GET, undefined) ?? inject(ScopeKey, defaultScope))
      : defaultScope)
  );
}

export function useStoreScope(override?: ReactiveScope): ReactiveScope {
  return toValue(scopeSource(override));
}
