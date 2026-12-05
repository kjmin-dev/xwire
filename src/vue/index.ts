import {
  computed,
  customRef,
  defineComponent,
  hasInjectionContext,
  inject,
  provide,
  toRaw,
  toValue,
  watchEffect,
  type ComputedRef,
  type DefineSetupFnComponent,
  type InjectionKey,
  type MaybeRefOrGetter,
  type Ref,
} from 'vue';
import { defaultScope } from '../core/internal.ts';
import type { EqualityFn, ReactiveScope, ReadableSignal, WritableSignal } from '../core/types.ts';

export interface ScopeProviderProps {
  scope: ReactiveScope;
}

/** Injection key carrying the active `ReactiveScope`; usable with `app.provide(ScopeKey, scope)`. */
export const ScopeKey: InjectionKey<ReactiveScope> = /* @__PURE__ */ Symbol('xwire.scope');

/** Provides `scope` to every descendant of the current component (call inside `setup()`). */
export function provideScope(scope: ReactiveScope): void {
  provide(ScopeKey, scope);
}

export const ScopeProvider: DefineSetupFnComponent<ScopeProviderProps> =
  /* @__PURE__ */ defineComponent(
    (props: ScopeProviderProps, { slots }) => {
      provide(ScopeKey, props.scope);
      return () => slots.default?.();
    },
    { name: 'ScopeProvider', props: ['scope'] },
  );

export function useStoreScope(override?: ReactiveScope): ReactiveScope {
  if (override !== undefined) return override;
  return hasInjectionContext() ? inject(ScopeKey, defaultScope) : defaultScope;
}

/** Resolves a possibly reactive source and strips any Vue proxy wrapped around the signal. */
function resolve<Sig extends object>(signal: MaybeRefOrGetter<Sig>): Sig {
  return toRaw(toValue(signal));
}

function bridge<T>(
  signal: MaybeRefOrGetter<ReadableSignal<T>>,
  scope: ReactiveScope,
  write: (value: T) => void,
): Ref<T> {
  return customRef<T>((track, trigger) => {
    // Subscription lifetime follows the surrounding effect scope. During SSR component setup Vue
    // stops this watcher right after its first run, so no subscription outlives the request.
    watchEffect((onCleanup) => {
      onCleanup(scope.subscribe(resolve(signal), trigger));
    });
    return {
      get(): T {
        track();
        return resolve(signal).get();
      },
      set: write,
    };
  });
}

function readonlyWrite(): void {
  // Read-only bridge: writes are ignored, matching Vue's `readonly()` runtime behavior.
}

/**
 * Tracks an xwire signal as a Vue ref. The ref reads through to `signal.get()`, so snapshots are
 * never copied or deeply proxied. `signal` may be a ref or getter to switch sources reactively.
 */
export function useSignal<T>(
  signal: MaybeRefOrGetter<ReadableSignal<T>>,
  scope?: ReactiveScope,
): Readonly<Ref<T>> {
  return bridge(signal, useStoreScope(scope), readonlyWrite);
}

export const useAtomValue: typeof useSignal = useSignal;

/** Two-way ref over a writable xwire signal, suitable for `v-model`. */
export function useAtom<T>(
  signal: MaybeRefOrGetter<WritableSignal<T>>,
  scope?: ReactiveScope,
): Ref<T> {
  return bridge(signal, useStoreScope(scope), (value) => {
    resolve(signal).set(() => value);
  });
}

/**
 * Derives a slice of `source`. Dependents re-run only when `equals` reports a changed slice, and
 * an equal slice keeps its previous reference.
 */
export function useSelector<T, S>(
  source: MaybeRefOrGetter<ReadableSignal<T>>,
  selector: (value: T) => S,
  equals?: EqualityFn<S>,
  scope?: ReactiveScope,
): ComputedRef<S> {
  const input = useSignal(source, scope);
  const eq = equals ?? Object.is;
  let has = false;
  let last: S;
  return computed<S>(() => {
    const next = selector(input.value);
    if (has && eq(last, next)) return last;
    has = true;
    last = next;
    return next;
  });
}
