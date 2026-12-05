export type EqualityFn<T> = (a: T, b: T) => boolean;
export type Subscriber<T> = (value: T) => void;
export type Unsubscribe = () => void;
export type CleanupFn = () => void;
export type EffectFn = (onCleanup: (fn: CleanupFn) => void) => void | CleanupFn;
export type WatchedHook = () => void | CleanupFn;
export type UnwatchedHook = () => void;
export type ScopeMode = 'client' | 'ssr';

export interface ReadableSignal<T> {
  get(): T;
}

export interface WritableSignal<T> extends ReadableSignal<T> {
  set(next: T | ((prev: T) => T)): void;
  setValue?(value: T): void;
}

export interface ReadonlyAtom<T> extends ReadableSignal<T> {
  subscribe(listener: Subscriber<T>): Unsubscribe;
}

export interface Atom<T> extends WritableSignal<T>, ReadonlyAtom<T> {
  setValue(value: T): void;
}

export type Computed<T> = ReadonlyAtom<T>;

export interface ScopeOptions {
  mode?: ScopeMode;
}

export interface AtomOptions<T> {
  equals?: EqualityFn<T>;
  key?: string;
  onWatched?: WatchedHook;
  onUnwatched?: UnwatchedHook;
}

export interface ComputedOptions<T> {
  equals?: EqualityFn<T>;
  onWatched?: WatchedHook;
  onUnwatched?: UnwatchedHook;
}

export interface EffectOptions {
  scope?: ReactiveScope;
}

export interface ReactiveScope {
  readonly mode: ScopeMode;
  readonly disposed: boolean;
  atom<T>(initial: T, options?: AtomOptions<T>): Atom<T>;
  computed<T>(fn: (prev?: T) => T, options?: ComputedOptions<T>): Computed<T>;
  subscribe<T>(sig: ReadableSignal<T>, listener: Subscriber<T>): Unsubscribe;
  effect(fn: EffectFn): Unsubscribe;
  batch<R>(fn: () => R): R;
  untracked<R>(fn: () => R): R;
  dispose(): void;
}
