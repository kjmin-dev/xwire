import { getContext, setContext } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import type { Readable, Writable } from 'svelte/store';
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

/** A static value, or a getter read on every access to switch sources reactively. */
export type MaybeGetter<T> = T | (() => T);

/** Reactive read-only view of a zwire signal; read `current` inside markup, `$derived` or `$effect`. */
export interface SignalRef<T> {
  readonly current: T;
}

/** Reactive two-way view of a writable zwire signal, suitable for `bind:value={ref.current}`. */
export interface AtomRef<T> {
  current: T;
}

const SCOPE_KEY: unique symbol = /* @__PURE__ */ Symbol('zwire.scope');

/** Provides `scope` to every descendant of the current component (call during component init). */
export function provideScope(scope: ReactiveScope | (() => ReactiveScope)): void {
  setContext(SCOPE_KEY, typeof scope === 'function' ? scope : () => scope);
}

export function useStoreScope(override?: ReactiveScope): ReactiveScope {
  if (override !== undefined) return override;
  try {
    return getContext<(() => ReactiveScope) | undefined>(SCOPE_KEY)?.() ?? defaultScope;
  } catch {
    // Outside component initialisation there is no context to read.
    return defaultScope;
  }
}

/**
 * Returns a reader that resolves the active signal and registers the calling effect with a
 * `createSubscriber` bound to it. The zwire subscription starts with the first tracking reader,
 * stops after the last one is destroyed, and never starts during server rendering.
 */
function tracker<T, Sig extends ReadableSignal<T>>(
  source: MaybeGetter<Sig>,
  scope: ReactiveScope,
): () => Sig {
  let active: Sig | undefined;
  let subscribe: (() => void) | undefined;
  return () => {
    const signal = typeof source === 'function' ? source() : source;
    if (subscribe === undefined || signal !== active) {
      active = signal;
      subscribe = createSubscriber((update) => scope.subscribe(signal, update));
    }
    subscribe();
    return signal;
  };
}

/**
 * Tracks a zwire signal from Svelte 5 runes code. `current` reads through to `signal.get()`.
 * Pass a getter (`() => atom`) to switch sources reactively.
 */
export function useSignal<T>(
  signal: MaybeGetter<ReadableSignal<T>>,
  scope?: ReactiveScope,
): SignalRef<T> {
  const read = tracker<T, ReadableSignal<T>>(signal, useStoreScope(scope));
  return {
    get current(): T {
      return read().get();
    },
  };
}

export const useAtomValue: typeof useSignal = useSignal;

/** Two-way view over a writable zwire signal; assigning `current` writes the signal. */
export function useAtom<T>(
  signal: MaybeGetter<WritableSignal<T>>,
  scope?: ReactiveScope,
): AtomRef<T> {
  const read = tracker<T, WritableSignal<T>>(signal, useStoreScope(scope));
  return {
    get current(): T {
      return read().get();
    },
    set current(value: T) {
      (typeof signal === 'function' ? signal() : signal).set(() => value);
    },
  };
}

/**
 * Derives a slice of `source`. Dependent effects re-run only when `equals` reports a changed
 * slice, and an equal slice keeps its previous reference.
 */
export function useSelector<T, S>(
  source: MaybeGetter<ReadableSignal<T>>,
  selector: (value: T) => S,
  equals?: EqualityFn<S>,
  scope?: ReactiveScope,
): SignalRef<S> {
  const activeScope = useStoreScope(scope);
  const eq = equals ?? Object.is;
  let has = false;
  let last: S;
  let active: ReadableSignal<T> | undefined;
  let subscribe: (() => void) | undefined;

  return {
    get current(): S {
      const signal = typeof source === 'function' ? source() : source;
      if (subscribe === undefined || signal !== active) {
        active = signal;
        subscribe = createSubscriber((update) => {
          if (isFieldSubscribable(signal)) {
            return signal.subscribeField(selector, update, { equals: eq });
          }
          let hasActive = false;
          let activeVal: S;
          try {
            activeVal = selector(signal.get());
            hasActive = true;
          } catch {
            // Initial selector error will be surfaced on read.
          }
          return activeScope.subscribe(signal, (next) => {
            try {
              const nextSel = selector(next);
              if (hasActive && eq(activeVal, nextSel)) return;
              activeVal = nextSel;
              hasActive = true;
              update();
            } catch {
              hasActive = false;
              update();
            }
          });
        });
      }
      subscribe();
      const next = selector(signal.get());
      if (has && eq(last, next)) return last;
      has = true;
      last = next;
      return next;
    },
  };
}

/** Adapts a zwire signal to the Svelte store contract (`$store` auto-subscription). */
export function toReadable<T>(signal: ReadableSignal<T>, scope?: ReactiveScope): Readable<T> {
  const activeScope = useStoreScope(scope);
  return {
    subscribe(run) {
      const stop = activeScope.subscribe(signal, run);
      try {
        run(signal.get());
      } catch (err) {
        stop();
        throw err;
      }
      return stop;
    },
  };
}

/** Adapts a writable zwire signal to a Svelte writable store (`bind:value={$store}`). */
export function toWritable<T>(signal: WritableSignal<T>, scope?: ReactiveScope): Writable<T> {
  return {
    subscribe: toReadable(signal, scope).subscribe,
    set(value) {
      signal.set(() => value);
    },
    update(updater) {
      signal.set(updater);
    },
  };
}
