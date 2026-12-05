# `@xwire/core` & `crosswire` API Reference

Complete API reference covering all **9 `@xwire/core` TypeScript ESM subpaths**, **4 `@xwire/*` framework adapter packages**, and all **5 native Rust crates** (`crosswire`, Rust 1.100 / Edition 2024 / `#![forbid(unsafe_code)]` / `#![no_std]` + `alloc`).

---

## Table of Contents

- **Part I — TypeScript (`@xwire/*`)**
  1. [`@xwire/core` (Layer 0 Core)](#1-xwirecore-layer-0-core)
  2. [`@xwire/core/ssr`](#2-xwirecoressr)
  3. [`@xwire/core/transactions`](#3-xwirecoretransactions)
  4. [`@xwire/core/optics`](#4-xwirecoreoptics)
  5. [`@xwire/core/object`](#5-xwirecoreobject)
  6. [`@xwire/core/compat`](#6-xwirecorecompat)
  7. [`@xwire/core/protocol`](#7-xwirecoreprotocol)
  8. [`@xwire/core/collections`](#8-xwirecorecollections)
  9. [`@xwire/core/async`](#9-xwirecoreasync)
  10. [`@xwire/react`](#10-xwirereact)
      - [10.1 `@xwire/vue`](#101-xwirevue)
      - [10.2 `@xwire/solid`](#102-xwiresolid)
      - [10.3 `@xwire/svelte`](#103-xwiresvelte)
- **Part II — Rust (`crosswire` Workspace)**
  10. [`crosswire-core`](#10-crosswire-core)
  11. [`crosswire-tx`](#11-crosswire-tx)
  12. [`crosswire-collections`](#12-crosswire-collections)
  13. [`crosswire-protocol`](#13-crosswire-protocol)
  14. [`crosswire` (Umbrella & `ReactiveCollection`)](#14-crosswire-umbrella--reactivecollection)
- **Part III — Cross-Language Wire Format & Conformance**
  15. [Shared Conformance Spec (`spec/conformance.json`)](#15-shared-conformance-spec-specconformancejson)

---

# Part I — TypeScript (`@xwire/core`)

All subpaths are strict ES2023 ESM with `"sideEffects": false` and zero runtime dependencies. Subpaths never import each other; every extension composes with `@xwire/core` through its 5 lazy extension slots.

## 1. `@xwire/core` (Layer 0 Core)

### Scopes

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createScope` | `createScope(options?: ScopeOptions): ReactiveScope` | Creates an isolated reactive graph (`mode: 'client' \| 'ssr'`). In `'ssr'` mode, subscriptions are silent no-ops and never retain listeners. |
| `defaultScope` | `const defaultScope: ReactiveScope` | Ambient client-mode scope used by top-level `atom()`, `computed()`, `batch()`, etc. when no `scope` option is provided. |

```ts
interface ScopeOptions {
  mode?: 'client' | 'ssr';
}

interface ReactiveScope {
  readonly mode: ScopeMode;
  readonly disposed: boolean;
  atom<T>(initial: T, options?: AtomOptions<T>): Atom<T>;
  computed<T>(fn: (prev?: T) => T, options?: ComputedOptions<T>): Computed<T>;
  subscribe<T>(signal: ReadableSignal<T>, listener: Subscriber<T>): Unsubscribe;
  effect(fn: EffectFn): Unsubscribe;
  batch<R>(fn: () => R): R;
  untracked<R>(fn: () => R): R;
  dispose(): void;
}
```

### Signals, Batching & Lifecycle Hooks

| Export | Signature | Description |
| :--- | :--- | :--- |
| `atom` | `atom<T>(initial: T, options?: AtomOptions<T> & { scope?: ReactiveScope }): Atom<T>` | Creates a writable signal. `set(next)` treats functions as updaters `(prev) => next`; use `setValue(val)` to store function values literally. Safe with `undefined`, `NaN`, and `-0`/`+0` (`Object.is` default equality). |
| `computed` | `computed<T>(fn: (prev?: T) => T, options?: ComputedOptions<T> & { scope?: ReactiveScope }): Computed<T>` | Lazy derived signal with diamond glitch-freedom, early cutoff, cycle detection (throws `Error('Cycle')`), and GC-safe forward-only unwatched links. |
| `subscribe` | `subscribe<T>(signal: ReadableSignal<T>, listener: Subscriber<T>, scope?: ReactiveScope): Unsubscribe` | Subscribes to changes on any `ReadableSignal<T>` (promotes unwatched computeds to bidirectional watched links; unsubscribing cascades `unwatch` upstream). |
| `effect` | `effect(fn: EffectFn, options?: EffectOptions): Unsubscribe` | Auto-tracking side effect that runs eagerly once and re-runs when any tracked dependency changes. Supports both `onCleanup(cb)` registration and returning a `CleanupFn` (invoked in LIFO order before re-runs and on disposal). Silent no-op in `'ssr'` mode or disposed scopes. |
| `batch` | `batch<R>(fn: () => R, scope?: ReactiveScope): R` | Coalesces writes into a single glitch-free flush upon outermost batch exit. Exception-safe: throwing subscribers never poison the queue or skip siblings. |
| `untracked` | `untracked<R>(fn: () => R, scope?: ReactiveScope): R` | Evaluates `fn` without recording dependencies in any enclosing `computed()`. |
| `onWatched` | `onWatched(sig: ReadableSignal<any>, listener: WatchedHook): Unsubscribe` | Fires when `sig` transitions from 0 → ≥1 subscribers. May return a `CleanupFn` invoked on unwatch. |
| `onUnwatched` | `onUnwatched(sig: ReadableSignal<any>, listener: UnwatchedHook): Unsubscribe` | Fires when `sig` transitions from ≥1 → 0 subscribers. |

```ts
interface AtomOptions<T> {
  equals?: EqualityFn<T>;
  key?: string; // Registers atom in scope._keyed for SSR / SyncBridge
  onWatched?: WatchedHook;
  onUnwatched?: UnwatchedHook;
}

interface ComputedOptions<T> {
  equals?: EqualityFn<T>;
  onWatched?: WatchedHook;
  onUnwatched?: UnwatchedHook;
}
```

---

## 2. `@xwire/core/ssr`

Out-of-order request-scoped SSR serialization and client hydration (supports `Atom`, `ObjectStore`, `DeepStore`, and `focus()` lenses; `__proto__`-safe).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `hydratable` | `hydratable<T>(key: string, initial: T, options?: HydratableOptions<T>): Atom<T>` | Creates a keyed `Atom<T>` and immediately consumes any pre-buffered hydrated value for `key`. |
| `hydratable` | `hydratable<S extends WritableSignal<any>>(signal: S, key: string, options?: HydratableSignalOptions): S` | Binds an existing `WritableSignal` (`ObjectStore`, `DeepStore`, `focus()`, `Atom`) to `key` in the signal's scope (or `options.scope`). |
| `dehydrate` | `dehydrate(scope?: ReactiveScope): HydratedState` | Snapshots committed (non-optimistic) values of all keyed signals in `scope` into a plain JSON-serializable object. |
| `hydrate` | `hydrate(scope: ReactiveScope, data: HydratedState): void` / `hydrate(data: HydratedState): void` | Applies hydrated values to registered signals inside a single batch and buffers unregistered keys until lazy routes call `hydratable()` (delete-on-consume). |

---

## 3. `@xwire/core/transactions`

Rebaseable overlapping optimistic layers, async `AbortSignal` transactions, and detached Software Transactional Memory (STM) drafts.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createOptimisticLayer` | `createOptimisticLayer(scope?: ReactiveScope): OptimisticLayer` | Creates a composable optimistic intent layer (`update`, `revert`, `settle`). Concurrent server pushes automatically rebase active layers in creation order. |
| `runOptimistic` | `runOptimistic<R>(scope, fn, options?): Promise<R>` / `runOptimistic<R>(fn, options?): Promise<R>` | Runs an async mutation with an `OptimisticTx` (`layer`, `signal`, `update`, `settle`, `revert`). Automatically reverts on rejection or `AbortSignal` abort, and atomically settles on resolve if `options.settle` is provided. |
| `createDraft` | `createDraft(scope?, options?): Draft` / `createDraft(options): Draft` | Creates a detached Copy-on-Write speculative draft (`base: 'committed' \| 'effective'`). Supports `get`, `set`, `run`, `commit({ verifyReads?: boolean })`, and `discard()`. |
| `StmConflictError` | `class StmConflictError extends Error` (`code: 'ERR_STM_CONFLICT'`) | Thrown by `draft.commit({ verifyReads: true })` when any read atom or store version changed since it was read in the draft. |

**Atomic `settle(serverUpdate?)` invariant:** If `serverUpdate()` throws, every atom touched by the layer or written inside `serverUpdate()` is rolled back to its pre-settle committed state while re-folding remaining sibling layers.

---

## 4. `@xwire/core/optics`

Fine-grained keyed atom maps and type-safe subscribable lenses.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createAtomMap` | `createAtomMap<K, V>(createInitial, options?): AtomMap<K, V>` / `createAtomMap<K, V>(scope, createInitial, options?): AtomMap<K, V>` | `O(1)` lazy keyed atom collection (`get`, `peek`, `has`, `set`, `delete`, `clear`, `keys`, `size`). Supports automatic unwatched-key eviction (`eviction: 'unchanged' \| 'unwatched' \| 'none'`, `equals`, `ttl`, `maxEntries` LRU eviction protecting watched & optimistic entries). |
| `focus` | `focus<T extends object, const P extends DeepPath<T>>(root: WritableSignal<T>, ...path: P): Atom<DeepValue<T, P>>` | Recursive type-safe subscribable lens (`ComputedNode` + `WritableSignal` + `_lift` for `OptimisticLayer` and `SyncBridge` interop over both `Atom` and `ObjectStore`). Handles arrays via immutable `Array.prototype.with`, null-prototype objects, and `__proto__` keys safely. |

---

## 5. `@xwire/core/object`

Flat fine-grained object store with lazy key allocation, `O(1)` swap-remove pruning, and Lazy Copy-on-Write immutable snapshots for React `useSyncExternalStore`.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createObjectStore` | `createObjectStore<T extends Record<string, any>>(initial: T, scope?): ObjectStore<T>` / `createObjectStore(scope, initial): ObjectStore<T>` | Creates an `ObjectStore<T>` implementing `Atom<T>` plus `setKey(key, value)`, `deleteKey(key)`, `field(key): Atom<T[K]>` (composable with `OptimisticLayer`/`Draft` and `focus()`), and `subscribeField(selector, listener, { equals? })` (tracks only accessed keys, including `in` / `Object.keys` / `Object.getOwnPropertyDescriptor`). |

---

## 6. `@xwire/core/compat`

Opt-in deep auto-tracking `PathTrie` proxy store for migrating legacy deeply nested state trees.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createDeepStore` | `createDeepStore<T extends Record<string, any>>(initial: T, scope?): DeepStore<T>` / `createDeepStore(scope, initial): DeepStore<T>` | Creates a `DeepStore<T>` implementing `Atom<T>` plus `setKey(key, value)`, `deleteKey(key)`, `select(selector, { equals? }): Computed<R>`, and `subscribeField(selector, listener, { equals? })`. Unwraps proxies cleanly and handles `Date`, `Map`, `Set`, frozen objects, and cyclic graphs safely. |

---

## 7. `@xwire/core/protocol`

Open push/pull external source bridge, coalesced state sync bridge, and zero-cost DevTools instrumentation.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `fromExternalSource` | `fromExternalSource<TView>(source: ExternalSource<TView>, optionsOrScope?): Computed<TView>` | Bridges any push/pull external store (`{ getSnapshot(), subscribe(onUpdate) }`) into a reactive `Computed<TView>` (`F_EXTERNAL` pulls fresh snapshots when unwatched and subscribes lazily on watch). |
| `createSyncBridge` | `createSyncBridge(scope, adapter, options?): SyncBridgeHandle` / `createSyncBridge(adapter, options?): SyncBridgeHandle` | Coalesces local committed writes per batch into `StatePatch[]` pushed to `adapter.push`, deduplicates echoed `txId`s (256-entry FIFO ring, `dedupeTxIds` default `true`), supports `onPushError(err, patches, retry)`, applies incoming remote patches into `scope` (rebasing active optimistic layers), and buffers unregistered keys in `scope._hydrated`. |
| `createBroadcastAdapter` | `createBroadcastAdapter(channelName: string, options?: BroadcastAdapterOptions): SyncAdapter` | Zero-dependency multi-tab `BroadcastChannel` transport adapter for `createSyncBridge` (graceful SSR no-op). |
| `createStorageAdapter` | `createStorageAdapter(storage: StorageLike \| undefined, key: string, options?: StorageAdapterOptions): SyncAdapter` | Zero-dependency `localStorage`/`Storage` persistence & cross-tab `'storage'` event sync adapter for `createSyncBridge`. |
| `attachInspector` | `attachInspector(scope, inspector: InspectorHook): Unsubscribe` / `attachInspector(inspector): Unsubscribe` | Attaches zero-cost-when-detached tracing callbacks (`onWrite`, `onCompute`, `onFlush`, `onLayerEvent`, `onError(err, 'compute' \| 'effect' \| 'flushHook')`). Multiple inspectors compose safely via an internal `InstHub`. |

---

## 8. `@xwire/core/collections`

Generalized 2-level Chunked Sorted Block Index (`BLOCK_TARGET = 128`) with deterministic key tie-breaking and `O(1)` Top-K boundary pruning.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createCollection` | `createCollection<T, K = number>(options: CollectionOptions<T, K>): Collection<T, K>` | Creates an incrementally maintained filtered + sorted collection (`get`, `has`, `insert`, `insertMany`, `upsert`, `upsertMany`, `update`, `delete`, `clear`, `size`, `indexedSize`, `sizeSignal`, `indexedSizeSignal`, `item(id)`, `itemAtom(id)`, `values()`, `iterSorted()`, `[Symbol.iterator]()`). |
| `col.topK` / `col.range` | `col.topK(k, opts?)` / `col.range(offset, limit, opts?): Computed<readonly T[]>` | Returns a first-class reactive `Computed<readonly T[]>` signal updated once per batch with `O(1)` boundary pruning (`F_EXTERNAL`-aware, safe inside `computed()` and `createDraft()`). |
| `col.getTopK` / `col.getRange` | `getTopK(k, opts?)` / `getRange(offset, limit, opts?)` / `subscribeTopK` / `subscribeRange` | Imperative snapshot reads (with block-length offset skipping) and direct subscription helpers. |
| `col.item` / `col.itemAtom` | `col.item(id): Computed<T \| undefined>` / `col.itemAtom(id): WritableSignal<T \| undefined>` | Fine-grained per-key reactive read signal (`item`) and optimistic-composable writable handle (`itemAtom`, rebasing seamlessly with `OptimisticLayer`). |

---

## 9. `@xwire/core/async`

Opt-in reactive async resource primitive with automatic `AbortController` race-condition cancellation and SSR hydration support (0 bytes added to `@xwire/core`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createResource` | `createResource<T, S>(source, fetcher, options?): Resource<T>` / `createResource<T>(fetcher, options?): Resource<T>` | Tracks reactive `source` (`ReadableSignal<S>` or `() => S`), cancels superseded in-flight fetches via `AbortSignal`, exposes `ResourceState<T>` + derived `.data`/`.error`/`.loading`/`.status` signals, imperative `.refetch()`/`.mutate()`/`.abort()`/`.dispose()`, optional `{ key }` SSR hydration, and automatic teardown on `scope.dispose()`. |

---

## 10. `@xwire/react`

React 18/19 Compiler-safe hooks (`peerDependencies: { "@xwire/core": "^0.1.0", "react": ">=18.0.0" }`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `ScopeProvider` | `<ScopeProvider scope={scope}>{children}</ScopeProvider>` | Provides a `ReactiveScope` to descendant hooks (enables per-request SSR isolation). |
| `useStoreScope` | `useStoreScope(override?: ReactiveScope): ReactiveScope` | Returns `override`, or the nearest `ScopeProvider` scope, or `defaultScope`. |
| `useSignal` / `useAtomValue` | `useSignal<T>(signal: ReadableSignal<T>, scope?): T` | Urgent tearing-free `useSyncExternalStore` read. |
| `useAtom` | `useAtom<T>(signal: WritableSignal<T>, scope?): readonly [T, (next: T \| ((prev: T) => T)) => void]` | Two-way `[value, setValue]` tuple hook matching React `useState` ergonomics. |
| `useDeferredSignal` / `useDeferredAtomValue` | `useDeferredSignal<T>(signal: ReadableSignal<T>, scope?): DeferredSignalResult<T>` | Concurrent `useDeferredValue`-backed read returning `{ value, isPending }` with zero tearing. |
| `useSelector` | `useSelector<T, S>(signal: ReadableSignal<T>, selector: (v: T) => S, equals?: EqualityFn<S>, scope?): S` | Memoized fine-grained selector backed by `SelectorStabilizer` + `useInsertionEffect` (immune to aborted concurrent render corruption). |
| `SelectorStabilizer` | `class SelectorStabilizer<T, S>` | Pure state holder separating render-phase snapshot memoization from committed subscription comparison. |

The Vue, Solid and Svelte adapter packages below share the same vocabulary and depend only on `@xwire/core`'s public API. All of them read through to `signal.get()`, accept a reactive source (ref / accessor / getter) wherever a signal is expected, and release their subscriptions with the owning component or effect scope, including after server rendering.

### 10.1 `@xwire/vue`

Vue 3 composables (`peerDependencies: { "@xwire/core": "^0.1.0", "vue": ">=3.5.0" }`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `ScopeProvider` | `<ScopeProvider :scope="scope"><slot /></ScopeProvider>` | Provides a `ReactiveScope` to descendant composables. |
| `provideScope` | `provideScope(scope: ReactiveScope): void` | Same as `ScopeProvider`, called from a component's `setup()`. |
| `ScopeKey` | `const ScopeKey: InjectionKey<ReactiveScope>` | Injection key for app-level provision: `app.provide(ScopeKey, scope)`. |
| `useStoreScope` | `useStoreScope(override?: ReactiveScope): ReactiveScope` | Returns `override`, or the injected scope, or `defaultScope` (also outside any injection context). |
| `useSignal` / `useAtomValue` | `useSignal<T>(signal: MaybeRefOrGetter<ReadableSignal<T>>, scope?): Readonly<Ref<T>>` | Read-through `customRef`; values are never copied or deeply proxied. Signals held in `ref()` / `reactive()` state are unwrapped with `toRaw`. |
| `useAtom` | `useAtom<T>(signal: MaybeRefOrGetter<WritableSignal<T>>, scope?): Ref<T>` | Two-way ref for `v-model`; assignment stores the value literally (function values included). |
| `useSelector` | `useSelector<T, S>(source: MaybeRefOrGetter<ReadableSignal<T>>, selector: (v: T) => S, equals?: EqualityFn<S>, scope?): ComputedRef<S>` | Lazy `computed` slice; an equal slice keeps its previous reference so dependents do not re-run. |

### 10.2 `@xwire/solid`

Solid 2 primitives (`peerDependencies: { "@xwire/core": "^0.1.0", "solid-js": ">=2.0.0" }`, `engines.node >= 22.12.0`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `ScopeProvider` | `<ScopeProvider scope={scope}>{children}</ScopeProvider>` | Provides a `ReactiveScope` to descendant primitives. |
| `ScopeContext` | `const ScopeContext: Context<ReactiveScope>` | The underlying context, usable directly as `<ScopeContext value={scope}>`. |
| `useStoreScope` | `useStoreScope(override?: ReactiveScope): ReactiveScope` | Returns `override`, or the nearest provided scope, or `defaultScope`. |
| `useSignal` / `useAtomValue` | `useSignal<T>(signal: MaybeAccessor<ReadableSignal<T>>, scope?): Accessor<T>` | Read-through accessor. The subscription is owned by the current owner (`onCleanup`); notifications use an `ownedWrite` signal, so `atom.set()` is safe from inside memos and effects. |
| `useAtom` | `useAtom<T>(signal: MaybeAccessor<WritableSignal<T>>, scope?): readonly [Accessor<T>, (next: T \| ((prev: T) => T)) => void]` | `[accessor, setter]` tuple matching Solid's `createSignal` ergonomics. |
| `useSelector` | `useSelector<T, S>(source: MaybeAccessor<ReadableSignal<T>>, selector: (v: T) => S, equals?: EqualityFn<S>, scope?): Accessor<S>` | `createMemo` slice with `equals` (default `Object.is`) as its cutoff. |

### 10.3 `@xwire/svelte`

Svelte 5 runes-compatible refs and store adapters (`peerDependencies: { "@xwire/core": "^0.1.0", "svelte": ">=5.7.0" }`). Plain TypeScript: no Svelte compiler step is required to consume the package.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `provideScope` | `provideScope(scope: ReactiveScope): void` | Provides a `ReactiveScope` to descendants via `setContext` (call during component initialisation). |
| `useStoreScope` | `useStoreScope(override?: ReactiveScope): ReactiveScope` | Returns `override`, or the provided scope, or `defaultScope` (also outside component initialisation). |
| `useSignal` / `useAtomValue` | `useSignal<T>(signal: MaybeGetter<ReadableSignal<T>>, scope?): SignalRef<T>` | `{ readonly current }` backed by `createSubscriber`: subscribes with the first tracking reader, unsubscribes after the last, never on the server. Do not destructure `current`. |
| `useAtom` | `useAtom<T>(signal: MaybeGetter<WritableSignal<T>>, scope?): AtomRef<T>` | `{ current }` with a setter, for `bind:value={ref.current}`. |
| `useSelector` | `useSelector<T, S>(source: MaybeGetter<ReadableSignal<T>>, selector: (v: T) => S, equals?: EqualityFn<S>, scope?): SignalRef<S>` | Slice whose readers are only invalidated when `equals` reports a change; an equal slice keeps its previous reference. |
| `toReadable` | `toReadable<T>(signal: ReadableSignal<T>, scope?): Readable<T>` | Svelte store contract (`$store`), emitting the current value synchronously on subscribe. |
| `toWritable` | `toWritable<T>(signal: WritableSignal<T>, scope?): Writable<T>` | Writable store (`set` / `update`) for `bind:value={$store}`. |

---

# Part II — Rust (`crosswire` Workspace)

All 5 crates under `crates/` enforce `#![forbid(unsafe_code)]`, `#![no_std]` (`alloc`, except `SyncScope` behind `feature = "sync"`), Edition 2024 (`rustc 1.100.0`), zero external runtime dependencies, and strict Clippy (`all`/`pedantic`/`nursery`/`cargo`) + rustdoc checks (`-D warnings`).

## 10. `crosswire-core`

- **Single-threaded arena (`Scope`, `no_std + alloc`):**
  - `Scope::new()`, `Scope::ssr()`, `Scope::with_mode(ScopeMode)`
  - `scope.atom(val)` / `scope.atom_with(val, AtomOptions)` / `scope.atom_with_eq(val, AtomOptions)` -> `Atom<T>` (scope-bound `Copy` generational handle)
  - `scope.computed(|cx| ...)` / `scope.computed_with_prev(|cx, prev| ...)` / `scope.computed_with(|cx, prev| ..., ComputedOptions)` -> `Computed<T>` (scope-bound `Copy`)
  - Zero-`Clone` reads: `scope.with(sig, |v| ...)`, `scope.get_rc(sig)`, plus `scope.get(sig)` (`T: Clone`), `scope.try_get(sig) -> Result<T, CoreError>`
  - Writes & batching: `scope.set(atom, val)`, `scope.update(atom, |v| ...)`, `scope.batch(|| ...)`, `scope.untracked(|| ...)`
  - Lifecycle & RAII guards (`#[must_use]`): `scope.subscribe(sig, |v| ...) -> Subscription`, `scope.effect(|cx| ...) -> Subscription`, `scope.on_watched(sig, ...) -> HookGuard`, `scope.on_unwatched(sig, ...) -> HookGuard`, `scope.dispose(sig) -> bool`
  - Weak back-references: `scope.downgrade() -> WeakScope` (mandatory inside scope-owned closures to prevent `Rc` cycles)
- Handles identify their owning arena. A foreign or disposed handle returns `CoreError::Disposed` on fallible reads. Scope identity allocation requires pointer-width atomic compare-and-swap.
- **Thread-safe arena (`SyncScope`, `feature = "sync"`, `Send + Sync`):**
  - `SyncScope::new()`, `SyncScope::ssr()`, `SyncScope::with_mode(ScopeMode)`, `sync.downgrade() -> WeakSyncScope`
  - `sync.atom(val)` / `sync.atom_with(val, SyncAtomOptions)` / `sync.atom_with_eq(val, SyncAtomOptions)` -> `SyncAtom<T>`
  - `sync.computed(|cx| ...)` / `sync.computed_with_prev(|cx, prev| ...)` / `sync.computed_with(|cx, prev| ..., SyncComputedOptions)` -> `SyncComputed<T>`
  - `sync.get`, `sync.try_get`, `sync.get_arc`, `sync.try_get_arc`, `sync.with`, `sync.try_with`, `sync.set`, `sync.update`, `sync.mutate`, `sync.try_update_once`, `sync.batch` (per-thread isolated batching), `sync.untracked`
  - Lifecycle & RAII guards (`#[must_use]`): `sync.subscribe(sig, |v| ...) -> SyncSubscription`, `sync.effect(|cx| ...) -> SyncSubscription`, `sync.on_watched(sig, ...) -> SyncHookGuard`, `sync.on_unwatched(sig, ...) -> SyncHookGuard`, `sync.on_error(|msg, src| ...) -> SyncHookGuard`, `sync.dispose(sig) -> bool`, `sync.live_node_count()`
  - `sync.update(atom, updater)` and `sync.mutate(atom, f)` retry their `FnMut` callback on a version conflict. Use `sync.try_update_once(atom, updater)` for a consuming or side-effecting callback and handle `Ok(false)` when another writer wins.
  - Every user callback (computeds, equality checks, updaters, hooks, and subscribers) executes strictly outside the internal mutex with optimistic concurrency validation on `pull()` and `update_computed()`. Per-thread `batch()` never blocks unrelated threads from flushing their own writes.
- **Errors:** `CoreError::{Cycle, Disposed, TypeMismatch}` (unconditional `core::error::Error`).

## 11. `crosswire-tx`

- **`OptimisticLayer`:** `OptimisticLayer::new(&scope)`, `update(atom, |v| ...)`, `revert()`, `settle()`, `settle_with(|| ...)`, `try_settle(|| -> Result<R, E>)` (atomic `DropGuard`-backed rollback on both `Err` and panic, re-folding remaining sibling layers).
- **`OptimisticGuard` (`#[must_use]`):** RAII wrapper auto-reverting on drop / early `?` return unless explicitly consumed via `settle()`, `settle_with()`, or `try_settle()`.
- **`Draft` (Detached STM):** `Draft::new(&scope)`, `Draft::with_base(&scope, DraftBase::Committed | DraftBase::Effective)`, `get`, `get_rc`, `with`, `set`, `update`, `run`, `commit()`, `commit_verified()`, `discard()`.
- **Errors:** `DraftError::{Closed, StmConflict { node }, Core(CoreError)}`.

## 12. `crosswire-collections`

- **`Collection<T, K, Cmp, Flt>`:** Standalone 2-level Chunked B-Tree (`BLOCK_TARGET = 128`, single-copy generational slot arena — no `T: Clone` required!).
  - Constructors: `Collection::new(get_id, compare)`, `Collection::with_filter(get_id, compare, filter)`
  - Mutations: `insert`, `upsert`, `upsert_many`, `update`, `mutate`, `delete`, `clear`
  - Queries & incremental views: `get`, `get_with_revision`, `contains_key`, `iter_sorted`, `len`, `indexed_len`, `top_k(k)`, `top_k_refs(k)`, `top_k_filtered_refs(k, pred)`, `range(offset, limit)`, `range_refs(offset, limit)`, `range_filtered_refs(offset, limit, pred)`, `watch_top_k(k) -> TopKViewId`, `watch_top_k_filtered(k, pred) -> TopKViewId`, `watch_range(offset, limit) -> TopKViewId`, `watch_range_filtered(offset, limit, pred) -> TopKViewId`, `unwatch_top_k(id)`, `sync_view(id)`, `sync_dirty_views()`

## 13. `crosswire-protocol`

- The `u64` codec emits JSON numbers through `2^53 − 1` and decimal strings above it. JavaScript consumers can pass either representation to `BigInt`. Rust also accepts earlier integer encodings and integral floats within range.
- **Zero-dep RFC-8259 JSON Codec:** `WireValue::{Null, Bool, Int(i64), Float(f64), String(String), Array(Vec<WireValue>), Object(BTreeMap<String, WireValue>)}` with deterministic sorted-key `to_json()` and strict `from_json()` (`JsonError`), plus `WireCodec` trait (`bool`, `i64`, `u64`, `f64`, `String`, `Option<T>`, `Vec<T>`, `WireValue`).
- **SSR Hydration:** `hydratable(&scope, key, initial)`, `register_hydratable`, `dehydrate(&scope)`, `dehydrate_json(&scope)`, `hydrate(&scope, state)`, `hydrate_json(&scope, json)`.
- **External Sources:** `from_external_source(&scope, source)` / `from_external_source_with_eq` implementing `ExternalSource<T>`.
- **Sync Bridge:** `create_sync_bridge(&scope, adapter, SyncBridgeOptions)` producing RAII `SyncBridge` (`pending_count()`, `flush()`, `dispose()`, with `dedupe_tx_ids(bool)` default `true` 256-entry echo ring); `StatePatch` (`PatchOrigin::{Local, Remote}`, `slice_to_json`, `vec_from_json`).
- **Inspector:** `attach_inspector(&scope, InspectorHook) -> HookGuard` (`on_write`, `on_compute`, `on_flush`, `on_error`).

## 14. `crosswire` (Umbrella & `ReactiveCollection`)

- **Cargo features:** `default = ["std", "sync", "core", "tx", "collections", "protocol"]`.
  - Pure `no_std + alloc` / `wasm32-unknown-unknown`: `default-features = false, features = ["core", "tx", "collections", "protocol"]`.
- **`ReactiveCollection<T, K>`:** Bridges `crosswire-collections` + `crosswire-core` via `Scope`'s `_flushHooks` slot, exposing reactive `col.top_k_signal(k)`, `col.top_k_filtered_signal(k, pred)`, `col.range_signal(offset, limit)`, `col.range_filtered_signal(offset, limit, pred)`, `col.size_signal()`, `col.indexed_size_signal()`, `col.item_signal(id)`, `col.iter_sorted()`, `col.get_range(offset, limit)`, and `col.dispose_top_k_signal(sig)` with 1x/batch coalesced materialization and STM `Draft` compatibility.
- **`crosswire::prelude::*`:** Ergonomic re-export of all enabled crates' primary types and functions.

---

# Part III — Cross-Language Wire Format & Conformance

## 15. Shared Conformance Spec (`spec/conformance.json`)

[`spec/conformance.json`](../spec/conformance.json) (v2) defines language-agnostic test vectors executed identically by:
- **TypeScript:** [`tests/conformance.test.ts`](../tests/conformance.test.ts) (Suite 20 on both Node V8 and Bun JSC)
- **Rust:** [`crates/crosswire/tests/conformance.rs`](../crates/crosswire/tests/conformance.rs)

Covered parity domains:
1. **`optimisticRebaseCases`:** Overlapping layer rebasing, out-of-order intent insertion, surgical revert, zero-flicker settle, atomic rollback on failed `settle` / `try_settle` preserving sibling layers, and 3-layer interleaved server pushes.
2. **`stmDraftCases`:** `DraftBase::Committed` vs. `DraftBase::Effective` reads under active optimistic layers, read-set conflict detection (`StmConflictError` / `DraftError::StmConflict`), and verified commit rebasing.
3. **`collectionTopKCases` & `collectionRangeCases`:** Deterministic ID tie-breaking, filter promotion/demotion, boundary pruning, paginated window offsets, duplicate-ID initial deduplication, and empty view transitions.
4. **`syncBridgeEchoDedupeCases`:** Cross-language `txId` echo suppression vs distinct remote patch application in `createSyncBridge` / `create_sync_bridge`.
5. **`wireFixtures`:** Exact sorted-key JSON hydration/dehydration, `StatePatch[]` wire format (`{ key, origin, txId, value }`), and nested escaped/Unicode JSON round-trips.
