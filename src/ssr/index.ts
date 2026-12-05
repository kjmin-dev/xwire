import {
  ScopeImpl,
  readSignalCommitted,
  registerKeyedSignal,
  resolveDepNode,
  resolveScope,
  writeSignalBase,
} from '../core/internal.ts';
import type { Atom, AtomOptions, ReactiveScope, WritableSignal } from '../core/types.ts';

export type HydratedState = Record<string, unknown>;

export interface HydratableOptions<T> extends Omit<AtomOptions<T>, 'key'> {
  scope?: ReactiveScope;
}

export interface HydratableSignalOptions {
  scope?: ReactiveScope;
}

export function hydratable<T>(key: string, initial: T, options?: HydratableOptions<T>): Atom<T>;
export function hydratable<S extends WritableSignal<any>>(
  signal: S,
  key: string,
  options?: HydratableSignalOptions,
): S;
export function hydratable<T>(
  keyOrSignal: string | WritableSignal<any>,
  initialOrKey: T | string,
  options?: HydratableOptions<T>,
): Atom<T> | WritableSignal<any> {
  if (typeof keyOrSignal === 'string') {
    const sc = resolveScope(options?.scope);
    const atomOpts: AtomOptions<T> =
      options === undefined
        ? { key: keyOrSignal }
        : {
            equals: options.equals,
            onWatched: options.onWatched,
            onUnwatched: options.onUnwatched,
            key: keyOrSignal,
          };
    return sc.atom(initialOrKey as T, atomOpts);
  }
  const key = initialOrKey as string;
  if (
    typeof keyOrSignal === 'object' &&
    keyOrSignal !== null &&
    typeof keyOrSignal.get === 'function' &&
    typeof keyOrSignal.set === 'function'
  ) {
    const dep = resolveDepNode(keyOrSignal);
    const sc =
      options?.scope !== undefined
        ? resolveScope(options.scope)
        : dep !== undefined
          ? dep._scope
          : resolveScope();
    registerKeyedSignal(sc, key, keyOrSignal);
    return keyOrSignal;
  }
  throw new TypeError('[@xwire/core/ssr] hydratable() expects a key string or a WritableSignal');
}

export function dehydrate(scope?: ReactiveScope): HydratedState {
  const sc = resolveScope(scope);
  const out: HydratedState = {};
  const keyed = sc._keyed;
  if (keyed !== undefined) {
    for (const [k, sig] of keyed) {
      const val = readSignalCommitted(sc, sig);
      if (k === '__proto__') {
        Object.defineProperty(out, k, {
          value: val,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[k] = val;
      }
    }
  }
  return out;
}

export function hydrate(scope: ReactiveScope, data: HydratedState): void;
export function hydrate(data: HydratedState): void;
export function hydrate(
  scopeOrData: ReactiveScope | HydratedState,
  maybeData?: HydratedState,
): void {
  const isScope = scopeOrData instanceof ScopeImpl;
  const sc = isScope ? scopeOrData : resolveScope();
  const data = isScope ? maybeData : (scopeOrData as HydratedState);
  if (data == null) return;
  sc.batch(() => {
    const keys = Object.keys(data);
    const keyed = sc._keyed;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (!Object.hasOwn(data, k)) continue;
      const val = data[k];
      const sig = keyed?.get(k);
      if (sig !== undefined) {
        const hyd = sc._hydrated;
        if (hyd !== undefined && hyd.delete(k) && hyd.size === 0) {
          sc._hydrated = undefined;
        }
        writeSignalBase(sc, sig, val);
      } else {
        (sc._hydrated ??= new Map()).set(k, val);
      }
    }
  });
}
