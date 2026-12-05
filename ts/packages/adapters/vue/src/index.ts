import {
  computed,
  customRef,
  getCurrentScope,
  toRaw,
  toValue,
  watchEffect,
  type ComputedRef,
  type MaybeRefOrGetter,
  type Ref,
} from 'vue';
import {
  type EqualityFn,
  type ReactiveScope,
  type ReadableSignal,
  type WritableSignal,
} from '@zwire/core';

import { scopeSource } from './context.ts';
export {
  ScopeKey,
  ScopeProvider,
  provideScope,
  useStoreScope,
  type ScopeProviderProps,
} from './context.ts';

/** Resolves a possibly reactive source and strips any Vue proxy wrapped around the signal. */
function resolve<Sig extends object>(signal: MaybeRefOrGetter<Sig>): Sig {
  return toRaw(toValue(signal));
}

function bridge<T>(
  signal: MaybeRefOrGetter<ReadableSignal<T>>,
  scope: ReactiveScope | undefined,
  write?: (value: T) => void,
): Ref<T> {
  const sc = scopeSource(scope);
  return customRef<T>((track, trigger) => {
    if (getCurrentScope()) {
      watchEffect((onCleanup) => onCleanup(toValue(sc).subscribe(resolve(signal), trigger)), {
        flush: 'sync',
      });
    }
    return {
      get(): T {
        track();
        return resolve(signal).get();
      },
      set(value: T): void {
        write?.(value);
      },
    };
  });
}

/**
 * Tracks a zwire signal as a Vue ref. The ref reads through to `signal.get()`, so snapshots are
 * never copied or deeply proxied. `signal` may be a ref or getter to switch sources reactively.
 */
export function useSignal<T>(
  signal: MaybeRefOrGetter<ReadableSignal<T>>,
  scope?: ReactiveScope,
): Readonly<Ref<T>> {
  return bridge(signal, scope);
}

export const useAtomValue: typeof useSignal = useSignal;

/** Two-way ref over a writable zwire signal, suitable for `v-model`. */
export function useAtom<T>(
  signal: MaybeRefOrGetter<WritableSignal<T>>,
  scope?: ReactiveScope,
): Ref<T> {
  return bridge(signal, scope, (value) => {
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
