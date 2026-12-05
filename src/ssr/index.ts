import {
  AtomNode,
  ScopeImpl,
  getCommittedValue,
  registerKeyedAtom,
  resolveScope,
  writeAtomBase,
} from '../core/internal.ts';
import type { Atom, AtomOptions, ReactiveScope, WritableSignal } from '../core/types.ts';

export type HydratedState = Record<string, unknown>;

export interface HydratableOptions<T> extends Omit<AtomOptions<T>, 'key'> {
  scope?: ReactiveScope;
}

export function hydratable<T>(key: string, initial: T, options?: HydratableOptions<T>): Atom<T>;
export function hydratable<T, S extends WritableSignal<T>>(signal: S, key: string): S;
export function hydratable<T>(
  keyOrSignal: string | WritableSignal<T>,
  initialOrKey: T | string,
  options?: HydratableOptions<T>,
): Atom<T> | WritableSignal<T> {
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
  if (keyOrSignal instanceof AtomNode) {
    registerKeyedAtom(keyOrSignal._scope, key, keyOrSignal);
    return keyOrSignal;
  }
  throw new TypeError('[@xwire/core/ssr] hydratable() expects a key string or an Atom');
}

export function dehydrate(scope?: ReactiveScope): HydratedState {
  const sc = resolveScope(scope);
  const out: HydratedState = {};
  const keyed = sc._keyed;
  if (keyed !== undefined) {
    for (const [k, atom] of keyed) {
      const val = getCommittedValue(atom);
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
      const atom = keyed?.get(k);
      if (atom !== undefined) {
        const hyd = sc._hydrated;
        if (hyd !== undefined && hyd.delete(k) && hyd.size === 0) {
          sc._hydrated = undefined;
        }
        writeAtomBase(atom, val);
      } else {
        (sc._hydrated ??= new Map()).set(k, val);
      }
    }
  });
}
