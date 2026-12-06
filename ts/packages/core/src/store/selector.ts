import { F_WATCHING } from '../core/flags.ts';
import {
  AtomNode,
  ScopeImpl,
  createAtom,
  registerScopeCleanup,
  resolveDepNode,
  resolveScope,
  runBatch,
  runDetached,
  runUntracked,
  subscribe,
} from '../core/internal.ts';
import type {
  ReactiveScope,
  ReadableSignal,
  ReadonlyAtom,
  Subscriber,
  Unsubscribe,
} from '../core/types.ts';

function readUntracked<T>(source: ReadableSignal<T>, sc: ScopeImpl): T {
  return source.peek !== undefined ? source.peek() : runUntracked(sc, () => source.get());
}

class SelectorAtom<T> implements ReadonlyAtom<boolean> {
  declare _atom: AtomNode<boolean>;
  declare _key: T;
  declare _sync: (atom: AtomNode<boolean>, key: T) => void;

  constructor(atom: AtomNode<boolean>, key: T, sync: (atom: AtomNode<boolean>, key: T) => void) {
    this._atom = atom;
    this._key = key;
    this._sync = sync;
  }

  get _dep(): AtomNode<boolean> {
    return this._atom;
  }

  get(): boolean {
    this._sync(this._atom, this._key);
    return this._atom.get();
  }

  peek(): boolean {
    this._sync(this._atom, this._key);
    return this._atom.peek();
  }

  subscribe(listener: Subscriber<boolean>): Unsubscribe {
    this._sync(this._atom, this._key);
    return this._atom.subscribe(listener);
  }
}

/**
 * Creates an O(1) keyed selection matcher over `source`.
 * Only the previously matched key and newly matched key atoms update when `source` changes,
 * and unwatched keys are automatically pruned via `onUnwatched`.
 */
export function createSelector<T>(
  source: ReadableSignal<T>,
  scope?: ReactiveScope,
): (key: T) => ReadonlyAtom<boolean>;
export function createSelector<T>(
  scope: ReactiveScope,
  source: ReadableSignal<T>,
): (key: T) => ReadonlyAtom<boolean>;
export function createSelector<T>(
  a: ReadableSignal<T> | ReactiveScope,
  b?: ReactiveScope | ReadableSignal<T>,
): (key: T) => ReadonlyAtom<boolean> {
  const isSc = a instanceof ScopeImpl;
  const source = (isSc ? b : a) as ReadableSignal<T>;
  const explicitScope = isSc ? a : (b as ReactiveScope | undefined);
  const sc = resolveScope(explicitScope ?? resolveDepNode(source)?._scope);

  const map = new Map<T, SelectorAtom<T>>();
  let unsub: Unsubscribe | undefined;
  let current: T = undefined as T;

  const stopSource = (): void => {
    const stop = unsub;
    if (stop !== undefined) {
      unsub = undefined;
      stop();
    }
  };

  registerScopeCleanup(sc, () => {
    stopSource();
    map.clear();
  });

  const ensureSub = (): void => {
    if (unsub !== undefined) return;
    current = readUntracked(source, sc);
    unsub = runDetached(sc, () =>
      subscribe(
        source,
        (next) => {
          if (Object.is(current, next)) return;
          const prev = current;
          current = next;
          const prevEntry = map.get(prev);
          const nextEntry = map.get(next);
          if (prevEntry !== undefined || nextEntry !== undefined) {
            runBatch(sc, () => {
              prevEntry?._atom.setValue(false);
              nextEntry?._atom.setValue(true);
            });
          }
        },
        sc,
      ),
    );
  };

  const syncIfUnwatched = (atom: AtomNode<boolean>, key: T): void => {
    if ((atom.flags & F_WATCHING) !== 0) return;
    const live = unsub !== undefined ? current : readUntracked(source, sc);
    const matched = Object.is(live, key);
    if (atom._val !== matched) {
      atom._val = matched;
      atom._version++;
    }
  };

  return (key: T): ReadonlyAtom<boolean> => {
    const hit = map.get(key);
    if (hit !== undefined) return hit;

    const live = unsub !== undefined ? current : readUntracked(source, sc);
    let entry!: SelectorAtom<T>;
    const atom = createAtom(sc, Object.is(live, key), {
      onWatched: () => {
        ensureSub();
        map.set(key, entry);
        const matched = Object.is(current, key);
        if (atom._val !== matched) {
          atom._val = matched;
          atom._version++;
        }
      },
      onUnwatched: () => {
        if (!(atom.flags & F_WATCHING) && map.get(key) === entry) {
          map.delete(key);
          if (map.size === 0) stopSource();
        }
      },
    });
    entry = new SelectorAtom<T>(atom, key, syncIfUnwatched);
    return entry;
  };
}
