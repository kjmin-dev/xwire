# `zwire` API Reference

Complete API reference covering all **6 `@zwire/core` TypeScript ESM subpaths**, **4 `@zwire/*` framework adapter packages**, all **5 native Rust crates** (`zwire`, Rust 1.100 / Edition 2024 / `#![forbid(unsafe_code)]` / `#![no_std]` + `alloc`), and the shared **`spec/` wire specification**.

---

## Table of Contents

- **Part I — TypeScript (`@zwire/*`)**
  1. [`@zwire/core` (Layer 0 Core)](#1-zwirecore-layer-0-core)
  2. [`@zwire/core/tx`](#2-zwirecoretx)
  3. [`@zwire/core/collections`](#3-zwirecorecollections)
  4. [`@zwire/core/protocol`](#4-zwirecoreprotocol)
  5. [`@zwire/core/store`](#5-zwirecorestore)
  6. [`@zwire/core/optics`](#6-zwirecoreoptics)
  7. [UI Framework Adapter Packages](#7-ui-framework-adapter-packages)
     - [7.1 `@zwire/react`](#71-zwirereact)
     - [7.2 `@zwire/vue`](#72-zwirevue)
     - [7.3 `@zwire/solid`](#73-zwiresolid)
     - [7.4 `@zwire/svelte`](#74-zwiresvelte)
- **Part II — Rust (`zwire` Workspace)**
  8. [`zwire-core`](#8-zwire-core)
  9. [`zwire-tx`](#9-zwire-tx)
  10. [`zwire-collections`](#10-zwire-collections)
  11. [`zwire-protocol`](#11-zwire-protocol)
  12. [`zwire` (Umbrella & `ReactiveCollection`)](#12-zwire-umbrella--reactivecollection)
- **Part III — Cross-Language Wire Format & Conformance**
  13. [Shared Spec & Conformance (`spec/`)](#13-shared-spec--conformance-spec)

---

# Part I — TypeScript (`@zwire/*`)

All subpaths are strict ES2023 ESM with `"sideEffects": false` and zero runtime dependencies. Subpaths never import each other; every extension composes with `@zwire/core` through its 5 lazy extension slots.

## 1. `@zwire/core` (Layer 0 Core)

### Scopes

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createScope` | `createScope(options?: ScopeOptions): ReactiveScope` | Creates an isolated reactive graph (`mode: 'client' \| 'ssr'`). In `'ssr'` mode, subscriptions and effects are silent no-ops and never retain listeners. |
| `defaultScope` | `const defaultScope: ReactiveScope` | Ambient client-mode scope used by top-level helpers when no `scope` option is provided. |

```ts
interface ScopeOptions {
  mode?: 'client' | 'ssr';
}

interface ReactiveScope {
  readonly mode: ScopeMode;
  readonly disposed: boolean;
  atom<T>(initial: T, options?: AtomOptions<T>): Atom<T>;
  computed<T>(fn: (prev?: T) => T, options?: ComputedOptions<T>): Computed<T>;
  effect(fn: EffectFn, options?: EffectOptions): Unsubscribe;
  subscribe<T>(signal: ReadableSignal<T>, listener: Subscriber<T>): Unsubscribe;
  batch<R>(fn: () => R): R;
  untracked<R>(fn: () => R): R;
  dispose(): void;
}
```

### Signals, Effects, Batching & Lifecycle Hooks

| Export | Signature | Description |
| :--- | :--- | :--- |
| `atom` | `atom<T>(initial: T, options?: AtomOptions<T> & { scope?: ReactiveScope }): Atom<T>` | Creates a writable signal. `set(next)` treats functions as updaters `(prev) => next`; use `setValue(val)` to store function values literally. Safe with `undefined`, `NaN`, and `-0`/`+0` (`Object.is` default equality). |
| `computed` | `computed<T>(fn: (prev?: T) => T, options?: ComputedOptions<T> & { scope?: ReactiveScope }): Computed<T>` | Lazy derived signal with diamond glitch-freedom, early cutoff, cycle detection (`Error('Cycle')`), and GC-safe forward-only unwatched links. |
| `effect` | `effect(fn: EffectFn, options?: EffectOptions & { scope?: ReactiveScope }): Unsubscribe` | Auto-tracking side effect with `onCleanup(cb)` registration; automatically re-tracks dynamic dependencies and cleans up on re-run, manual unsubscribe, or `scope.dispose()`. |
| `subscribe` | `subscribe<T>(signal: ReadableSignal<T>, listener: Subscriber<T>, scope?: ReactiveScope): Unsubscribe` | Subscribes to changes on any `ReadableSignal<T>`. Cross-scope subscriptions are rejected. |
| `batch` | `batch<R>(fn: () => R, scope?: ReactiveScope): R` | Coalesces writes into a single glitch-free flush upon outermost batch exit. Exception-safe: throwing subscribers never poison the queue or skip siblings. |
| `untracked` | `untracked<R>(fn: () => R, scope?: ReactiveScope): R` | Evaluates `fn` without recording dependencies in any enclosing `computed()` or `effect()`. |
| `onWatched` | `onWatched(sig: ReadableSignal<any>, listener: WatchedHook): Unsubscribe` | Fires when `sig` transitions from 0 → ≥1 subscribers. May return a `CleanupFn` invoked on unwatch. |
| `onUnwatched` | `onUnwatched(sig: ReadableSignal<any>, listener: UnwatchedHook): Unsubscribe` | Fires when `sig` transitions from ≥1 → 0 subscribers. |

---

## 2. `@zwire/core/tx`

Rebaseable overlapping optimistic layers, async `AbortSignal` transactions, and detached Software Transactional Memory (STM) drafts.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createOptimisticLayer` | `createOptimisticLayer(scope?: ReactiveScope): OptimisticLayer` | Creates a composable optimistic intent layer (`update`, `revert`, `settle`). Concurrent authoritative writes automatically rebase active layers in creation order. |
| `runOptimistic` | `runOptimistic<R>(scope, fn, options?): Promise<R>` / `runOptimistic<R>(fn, options?): Promise<R>` | Runs an async mutation with an `OptimisticTx` (`layer`, `signal`, `update`, `settle`, `revert`). Automatically reverts on rejection or `AbortSignal` abort, and atomically settles on resolve if `options.settle` is provided. |
| `createDraft` | `createDraft(scope?, options?): Draft` / `createDraft(options): Draft` | Creates a detached Copy-on-Write speculative draft (`base: 'committed' \| 'effective'`). Supports `get`, `set`, `run`, `commit({ verifyReads?: boolean })`, and `discard()`. |
| `StmConflictError` | `class StmConflictError extends Error` (`code: 'ERR_STM_CONFLICT'`) | Thrown by `draft.commit({ verifyReads: true })` when any read atom or store version changed since it was read in the draft. |

---

## 3. `@zwire/core/collections`

Generalized 2-level Chunked Sorted Block Index (`BLOCK_TARGET = 128`) with deterministic key tie-breaking and `O(1)` Top-K boundary pruning.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createCollection` | `createCollection<T, K = number>(options: CollectionOptions<T, K>): Collection<T, K>` | Creates an incrementally maintained filtered + sorted collection (`get`, `has`, `insert`, `insertMany`, `upsert`, `upsertMany`, `update`, `delete`, `clear`, `size`, `indexedSize`). |
| `col.topK` | `col.topK(k: number, options?: TopKOptions<T>): Computed<readonly T[]>` | Returns a first-class reactive `Computed<readonly T[]>` signal updated once per batch (`F_EXTERNAL`-aware, safe inside `computed()` and `createDraft()`). |
| `col.getTopK` / `col.subscribeTopK` | `getTopK(k, opts?)` / `subscribeTopK(k, listener, opts?)` | Imperative snapshot read and direct subscription helper. |

---

## 4. `@zwire/core/protocol`

Open wire-compatible hydration, push/pull external source bridge, coalesced state sync bridge, and zero-cost DevTools instrumentation (100% parity with `zwire-protocol` and [`spec/protocol.md`](../spec/protocol.md)).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `hydratable` | `hydratable<T>(key: string, initial: T, options?): Atom<T>` / `hydratable<S>(signal: S, key: string, options?): S` | Registers a keyed signal in `scope` (`Atom`, `ObjectStore`, `DeepStore`, `focus()`) and immediately consumes any pre-buffered hydrated value for `key`. |
| `dehydrate` | `dehydrate(scope?: ReactiveScope): HydratedState` | Snapshots committed (non-optimistic) base values of all keyed signals in `scope` into a plain JSON-serializable object (`__proto__`-safe). |
| `hydrate` | `hydrate(scope: ReactiveScope, data: HydratedState): void` / `hydrate(data: HydratedState): void` | Applies hydrated values inside a single batch and buffers unregistered keys until lazy routes call `hydratable()` (delete-on-consume). |
| `fromExternalSource` | `fromExternalSource<TView>(source: ExternalSource<TView>, optionsOrScope?): Computed<TView>` | Bridges any push/pull external store (`{ getSnapshot(), subscribe(onUpdate) }`) into a reactive `Computed<TView>`. |
| `createSyncBridge` | `createSyncBridge(scope, adapter, options?): SyncBridgeHandle` / `createSyncBridge(adapter, options?): SyncBridgeHandle` | Coalesces local committed writes per batch into `StatePatch[]` pushed to `adapter.push`, suppresses remote echo loops, applies remote patches (rebasing active optimistic layers), and buffers unregistered keys. |
| `attachInspector` | `attachInspector(scope, inspector: InspectorHook): Unsubscribe` / `attachInspector(inspector): Unsubscribe` | Attaches zero-cost-when-detached tracing callbacks (`onWrite`, `onCompute`, `onFlush`, `onError`). Multiple inspectors compose safely via an internal hub. |

---

## 5. `@zwire/core/store`

TypeScript-specific fine-grained object and legacy deep-tree stores (tree-shakeable: importing `createObjectStore` never pulls in `createDeepStore`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createObjectStore` | `createObjectStore<T extends Record<string, any>>(initial: T, scope?): ObjectStore<T>` / `createObjectStore(scope, initial): ObjectStore<T>` | Flat lazy-key store with `O(1)` swap-remove pruning and Lazy Copy-on-Write immutable snapshots for React `useSyncExternalStore`. Implements `Atom<T>` plus `setKey`, `field(key)` (composable with `OptimisticLayer`/`Draft`), and `subscribeField`. |
| `createDeepStore` | `createDeepStore<T extends Record<string, any>>(initial: T, scope?): DeepStore<T>` / `createDeepStore(scope, initial): DeepStore<T>` | Opt-in deep auto-tracking `PathTrie` proxy store for migrating deeply nested legacy state trees. Implements `Atom<T>` plus `setKey`, `select`, and `subscribeField`. |

---

## 6. `@zwire/core/optics`

TypeScript-specific fine-grained keyed atom maps and type-safe subscribable lenses.

| Export | Signature | Description |
| :--- | :--- | :--- |
| `createAtomMap` | `createAtomMap<K, V>(createInitial, options?): AtomMap<K, V>` / `createAtomMap<K, V>(scope, createInitial, options?): AtomMap<K, V>` | `O(1)` lazy keyed atom collection (`get`, `peek`, `has`, `set`, `delete`, `clear`, `keys`, `size`) with automatic unwatched-key eviction (`eviction: 'unchanged' \| 'unwatched' \| 'none'`, `ttl`). |
| `focus` | `focus<T extends object, const P extends DeepPath<T>>(root: WritableSignal<T>, ...path: P): Atom<DeepValue<T, P>>` | Recursive type-safe subscribable lens composable with `OptimisticLayer`, `Draft`, and `SyncBridge`. Handles arrays via immutable `Array.prototype.with`, null-prototype objects, and `__proto__` keys safely. |

---

## 7. UI Framework Adapter Packages

All 4 UI adapter packages depend strictly on `@zwire/core`'s public entrypoint (`peerDependencies: { "@zwire/core": "^0.1.0" }`), share the `useSignal` / `useSelector` / `useStoreScope` vocabulary, read through to `signal.get()`, and release subscriptions with their owning component or SSR request.

### 7.1 `@zwire/react`

React 18/19 Compiler-safe hooks (`peerDependencies: { "@zwire/core": "^0.1.0", "react": ">=18.0.0" }`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `ScopeProvider` | `<ScopeProvider scope={scope}>{children}</ScopeProvider>` | Provides a `ReactiveScope` to descendant hooks. |
| `useStoreScope` | `useStoreScope(override?: ReactiveScope): ReactiveScope` | Returns `override`, nearest `ScopeProvider` scope, or `defaultScope`. |
| `useSignal` / `useAtomValue` | `useSignal<T>(signal: ReadableSignal<T>, scope?): T` | Urgent tearing-free `useSyncExternalStore` read. |
| `useDeferredSignal` / `useDeferredAtomValue` | `useDeferredSignal<T>(signal: ReadableSignal<T>, scope?): DeferredSignalResult<T>` | Concurrent `useDeferredValue`-backed read returning `{ value, isPending }` with zero tearing. |
| `useSelector` | `useSelector<T, S>(signal: ReadableSignal<T>, selector: (v: T) => S, equals?: EqualityFn<S>, scope?): S` | Memoized fine-grained selector backed by `SelectorStabilizer` + `useInsertionEffect`. |
| `SelectorStabilizer` | `class SelectorStabilizer<T, S>` | Pure state holder separating render-phase snapshot memoization from committed subscription comparison. |

### 7.2 `@zwire/vue`

Vue 3.5+ composables (`peerDependencies: { "@zwire/core": "^0.1.0", "vue": ">=3.5.0" }`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `ScopeProvider` / `provideScope` / `ScopeKey` | `<ScopeProvider :scope="scope">` / `provideScope(scope)` / `app.provide(ScopeKey, scope)` | Scope provision at component or app level. |
| `useStoreScope` | `useStoreScope(override?: ReactiveScope): ReactiveScope` | Resolves active scope (safe outside injection context). |
| `useSignal` / `useAtomValue` | `useSignal<T>(signal: MaybeRefOrGetter<ReadableSignal<T>>, scope?): Readonly<Ref<T>>` | Read-through `customRef` (unwraps signals via `toRaw`). |
| `useAtom` | `useAtom<T>(signal: MaybeRefOrGetter<WritableSignal<T>>, scope?): Ref<T>` | Two-way ref for `v-model` (stores values literally, functions included). |
| `useSelector` | `useSelector<T, S>(source, selector, equals?, scope?): ComputedRef<S>` | Lazy `computed` slice with early cutoff. |

### 7.3 `@zwire/solid`

Solid 2 primitives (`peerDependencies: { "@zwire/core": "^0.1.0", "solid-js": ">=2.0.0" }`, `engines.node >= 22.12.0`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `ScopeProvider` / `ScopeContext` | `<ScopeProvider scope={scope}>{children}</ScopeProvider>` | Provides a `ReactiveScope` to descendant primitives. |
| `useStoreScope` | `useStoreScope(override?: ReactiveScope): ReactiveScope` | Resolves active scope. |
| `useSignal` / `useAtomValue` | `useSignal<T>(signal: MaybeAccessor<ReadableSignal<T>>, scope?): Accessor<T>` | Read-through accessor with owner-scoped `onCleanup` and `ownedWrite` signal. |
| `useSelector` | `useSelector<T, S>(source, selector, equals?, scope?): Accessor<S>` | `createMemo` slice with custom `equals`. |

### 7.4 `@zwire/svelte`

Svelte 5.7+ runes-compatible refs and store adapters (`peerDependencies: { "@zwire/core": "^0.1.0", "svelte": ">=5.7.0" }`).

| Export | Signature | Description |
| :--- | :--- | :--- |
| `provideScope` / `useStoreScope` | `provideScope(scope)` / `useStoreScope(override?)` | Svelte context-based scope provision and resolution. |
| `useSignal` / `useAtomValue` | `useSignal<T>(signal: MaybeGetter<ReadableSignal<T>>, scope?): SignalRef<T>` | `{ readonly current }` backed by `createSubscriber` (never attaches on server). |
| `useAtom` | `useAtom<T>(signal: MaybeGetter<WritableSignal<T>>, scope?): AtomRef<T>` | `{ current }` with setter for `bind:value={ref.current}`. |
| `useSelector` | `useSelector<T, S>(source, selector, equals?, scope?): SignalRef<S>` | Slice ref with `equals` cutoff. |
| `toReadable` / `toWritable` | `toReadable(signal, scope?)` / `toWritable(signal, scope?)` | Svelte store contract (`$store`, `bind:value={$store}`). |

---

# Part II — Rust (`zwire` Workspace)

All 5 crates under `rust/crates/` enforce `#![forbid(unsafe_code)]`, `#![no_std]` (`alloc`, except `SyncScope` behind `feature = "sync"`), Edition 2024 (`rustc 1.100.0`), zero external runtime dependencies, and strict Clippy (`all`/`pedantic`/`nursery`/`cargo`) + rustdoc checks (`-D warnings`).

## 8. `zwire-core`

- **Single-threaded arena (`Scope`, `no_std + alloc`):**
  - `Scope::new()`, `Scope::ssr()`, `Scope::with_mode(ScopeMode)`, `scope.dispose()`, `scope.is_disposed()`
  - `scope.atom(val)` / `scope.atom_with_options(val, AtomOptions)` -> `Atom<T>` (scope-bound `Copy` generational handle)
  - `scope.computed(|cx| ...)` / `scope.computed_with_options(...)` -> `Computed<T>` (scope-bound `Copy`)
  - Auto-tracking effects: `scope.effect(|cx| ...) -> Subscription` (with `cx.on_cleanup(...)`)
  - Zero-`Clone` reads: `scope.with(sig, |v| ...)`, `scope.get_rc(sig)`, plus `scope.get(sig)` (`T: Clone`), `scope.try_get(sig) -> Result<T, CoreError>`
  - Writes & batching: `scope.set(atom, val)`, `scope.update(atom, |v| ...)`, `scope.batch(|| ...)`, `scope.untracked(|| ...)`
  - Lifecycle & RAII guards (`#[must_use]`): `scope.subscribe(sig, |v| ...) -> Subscription`, `scope.on_watched(sig, ...) -> HookGuard`, `scope.on_unwatched(sig, ...) -> HookGuard`
  - Weak back-references: `scope.downgrade() -> WeakScope`
- **Thread-safe arena (`SyncScope`, `feature = "sync"`, `Send + Sync`):**
  - `SyncScope::new()`, `SyncScope::ssr()`, `sync.dispose()`, `sync.is_disposed()`, `sync.downgrade() -> WeakSyncScope`
  - `sync.atom` / `atom_with_options` -> `SyncAtom<T>`, `sync.computed` / `computed_with_options` -> `SyncComputed<T>`, `sync.effect` -> `SyncSubscription`
  - `sync.get`, `sync.try_get`, `sync.get_arc`, `sync.with`, `sync.set`, `sync.update` (optimistic retry), `sync.try_update_once`, `sync.batch`, `sync.subscribe`, `sync.on_watched`, `sync.on_unwatched`
  - Every user callback executes strictly outside the internal mutex with optimistic concurrency validation.
- **Errors:** `CoreError::{Cycle, Disposed, TypeMismatch}` (unconditional `core::error::Error`).

## 9. `zwire-tx`

- **`OptimisticLayer`:** `OptimisticLayer::new(&scope)`, `update(atom, |v| ...)`, `revert()`, `settle()`, `settle_with(|| ...)`, `try_settle(|| -> Result<R, E>)` (atomic `DropGuard`-backed rollback on both `Err` and panic).
- **`OptimisticGuard` (`#[must_use]`):** RAII wrapper auto-reverting on drop / early `?` return unless explicitly settled.
- **`Draft` (Detached STM):** `Draft::new(&scope)`, `Draft::with_base(&scope, DraftBase::Committed | DraftBase::Effective)`, `get`, `get_rc`, `with`, `set`, `update`, `run`, `commit()`, `commit_verified()`, `discard()`.
- **Errors:** `DraftError::{Closed, StmConflict { node }, Core(CoreError)}`.

## 10. `zwire-collections`

- **`Collection<T, K, Cmp, Flt>`:** Standalone 2-level Chunked B-Tree (`BLOCK_TARGET = 128`, single-copy slot arena — zero `T: Clone` required).
  - Constructors: `Collection::new(get_id, compare)`, `Collection::with_filter(get_id, compare, filter)`
  - Mutations: `insert`, `upsert`, `upsert_many`, `update_in_place`, `delete`, `clear`
  - Queries & incremental views: `get`, `contains_key`, `len`, `indexed_len`, `top_k(k)`, `watch_top_k(k) -> TopKViewId`, `unwatch_top_k(id)`, `sync_view(id)`, `view_items(id)`

## 11. `zwire-protocol`

- **Zero-dep RFC-8259 JSON Codec:** `WireValue::{Null, Bool, Int(i64), Float(f64), String(String), Array(Vec<WireValue>), Object(BTreeMap<String, WireValue>)}` with deterministic sorted-key `to_json()` and strict `from_json()` (`JsonError`), plus `WireCodec` trait (`bool`, `i64`, `u64`, `f64`, `String`, `Option<T>`, `Vec<T>`, `WireValue`). Both `i64` and `u64` outside `±(2^53 - 1)` emit decimal strings for lossless JS `BigInt` interop.
- **Hydration:** `hydratable(&scope, key, initial)`, `register_hydratable`, `dehydrate(&scope)`, `dehydrate_json(&scope)`, `hydrate(&scope, state)`, `hydrate_json(&scope, json)`.
- **External Sources:** `from_external_source(&scope, source)` / `from_external_source_with_eq` implementing `ExternalSource<T>`.
- **Sync Bridge:** `create_sync_bridge(&scope, adapter, SyncBridgeOptions)` -> RAII `SyncBridge` (`pending_count()`, `flush()`, `dispose()`); `StatePatch` (`PatchOrigin::{Local, Remote}`, `slice_to_json`, `vec_from_json`).
- **Inspector:** `attach_inspector(&scope, InspectorHook) -> HookGuard` (`on_write`, `on_compute`, `on_flush`, `on_error`).

## 12. `zwire` (Umbrella & `ReactiveCollection`)

- **Cargo features:** `default = ["std", "sync", "core", "tx", "collections", "protocol"]`.
  - Pure `no_std + alloc` / `wasm32-unknown-unknown`: `default-features = false, features = ["core", "tx", "collections", "protocol"]`.
- **`ReactiveCollection<T, K>`:** Bridges `zwire-collections` + `zwire-core` via `Scope`'s `_flushHooks` slot, exposing reactive `col.top_k_signal(k)` with 1x/batch coalesced materialization and STM `Draft` compatibility.
- **`zwire::prelude::*`:** Ergonomic re-export of all enabled crates' primary types and functions.

---

# Part III — Cross-Language Wire Format & Conformance

## 13. Shared Spec & Conformance (`spec/`)

- [`spec/protocol.md`](../spec/protocol.md) — normative wire format & hydration/sync rules
- [`spec/wire.schema.json`](../spec/wire.schema.json) — JSON Schema for `HydratedState`, `StatePatch[]`, and `conformance.json`
- [`spec/conformance.json`](../spec/conformance.json) — shared v2 test vectors executed identically by `ts/tests/conformance.test.ts` (Node V8 + Bun JSC) and `rust/crates/zwire/tests/conformance.rs`, covering:
  1. `optimisticRebaseCases`
  2. `stmDraftCases`
  3. `collectionTopKCases`
  4. `wireFixtures` (`unsignedJson`, `signedJson`, `hydratedJson`, `statePatchesJson`, `nestedEscapedJson`)
