export type EqualityFn<T> = (a: T, b: T) => boolean;
export type Subscriber<T> = (value: T) => void;
export type Unsubscribe = () => void;
export type CleanupFn = () => void;
export type EffectFn = (onCleanup: (fn: CleanupFn) => void) => void | CleanupFn;
export type WatchedHook = () => void | CleanupFn;
export type UnwatchedHook = () => void;
export type ScopeMode = 'client' | 'ssr';
export type FlushScheduler = 'sync' | 'microtask' | ((flush: () => void) => void);

export interface ReadableSignal<T> {
  get(): T;
  /** Library signals expose an untracked read. External get-only signals remain compatible. */
  peek?(): T;
}

export interface FieldSubscribable<T> extends ReadableSignal<T> {
  subscribeField<R>(
    selector: (state: T) => R,
    listener: Subscriber<R>,
    options?: { readonly equals?: EqualityFn<R> },
  ): Unsubscribe;
}

export interface WritableSignal<T> extends ReadableSignal<T> {
  set(next: T | ((prev: T) => T)): void;
  setValue?(value: T): void;
}

export interface ReadonlyAtom<T> extends ReadableSignal<T> {
  peek(): T;
  subscribe(listener: Subscriber<T>): Unsubscribe;
}

export interface Atom<T> extends WritableSignal<T>, ReadonlyAtom<T> {
  peek(): T;
  setValue(value: T): void;
}

export type Computed<T> = ReadonlyAtom<T>;

export interface ScopeOptions {
  mode?: ScopeMode;
  scheduler?: FlushScheduler;
}

export interface AtomOptions<T> {
  label?: string;
  equals?: EqualityFn<T>;
  key?: string;
  onWatched?: WatchedHook;
  onUnwatched?: UnwatchedHook;
}

export interface ComputedOptions<T> {
  label?: string;
  equals?: EqualityFn<T>;
  onWatched?: WatchedHook;
  onUnwatched?: UnwatchedHook;
}

export interface EffectOptions {
  scope?: ReactiveScope;
}

export interface SplitEffectOptions<T> {
  readonly equals?: EqualityFn<T>;
}

export interface WatchOptions<T> {
  readonly immediate?: boolean;
  readonly equals?: EqualityFn<T>;
}

export type WatchCallback<T> = (
  next: T,
  prev: T | undefined,
  onCleanup: (fn: CleanupFn) => void,
) => CleanupFn | void;

export interface ReactiveScope {
  readonly mode: ScopeMode;
  readonly disposed: boolean;
  atom<T>(initial: T, options?: AtomOptions<T>): Atom<T>;
  computed<T>(fn: (prev?: T) => T, options?: ComputedOptions<T>): Computed<T>;
  subscribe<T>(sig: ReadableSignal<T>, listener: Subscriber<T>): Unsubscribe;
  effect(fn: EffectFn): Unsubscribe;
  effect<T>(
    compute: (prev: T | undefined) => T,
    apply: (value: T, prev: T | undefined) => CleanupFn | void,
    options?: SplitEffectOptions<T>,
  ): Unsubscribe;
  watch<T>(
    source: ReadableSignal<T>,
    callback: WatchCallback<T>,
    options?: WatchOptions<T>,
  ): Unsubscribe;
  batch<R>(fn: () => R): R;
  untracked<R>(fn: () => R): R;
  flush(): void;
  dispose(): void;
}
