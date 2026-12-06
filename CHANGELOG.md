# Changelog

Unreleased entries live as individual fragment files under [`changes/`](changes/README.md) to avoid merge conflicts across concurrent pull requests, and are promoted into versioned sections here via `mise run release:changelog` before tagging a release.

## 0.3.0

- **Benchmarks** — Refresh V8 and JSC benchmark snapshots (`ts/bench/results_v8.json`, `ts/bench/results_jsc.json`) and `docs/BENCHMARKS.md` for `@zwire/*`.
- **Collections** — Add Lazy Sorted-Frontier (`W=256` Introselect) + Dense-ID storage to `@zwire/core/collections` (19–22x faster 50k build, 81–91% less heap, 4–11x faster updates) and refactor `createTransactionalCollection` to use an incremental overlay instead of full-map cloning (1,400–2,600x faster single-row edits).
- **Collections** — Replace `O(N)` full-index cloning in small TS `upsertMany` / key-migration edits and Rust `Index::bulk` with atomic incremental updates that preserve `O(1)` Top-K boundary pruning; add a same-block rank-move fast path in Rust `zwire-collections::Collection::upsert`; add `O(1)` per-key reactivity for `getSignal`/`hasSignal` in both TS `QueryCollection` and Rust `ReactiveCollection`; wire Rust `ReactiveCollection::top_k_filtered_signal` to re-entrancy-safe `O(1)` boundary-pruned block-chunked scanning.
- **Core** — Optimize `@zwire/core` hot paths (`_flushFast` zero-try drain, cold `eqSafe`, 1st-hop `propagate` peel, `_hasExt` guard, monomorphic inline `AtomNode.set`/`setValue`, `updateComputedWatched` split) and add `shallowEqual`, `FieldSubscribable`, 2-phase split `effect(compute, apply)`, `watch`, optional `scheduler: 'microtask'` + `scope.flush()`, lexical `Owner` tree (`createRoot`, `onCleanup`, `getOwner`, `runWithOwner`, `catchError`), and `NotReady` / `isNotReady`.
- **Optics** — Replace string path encoding in `focus()` with a nested `Map` trie cache and add a zero-closure `LensSignal.setValue` fast path.
- **Optics** — Add LRU eviction via `AtomMapOptions.maxEntries`, preserving watched and active-intent entries.
- **React** — Route `useSelector` through duck-typed `FieldSubscribable` for `O(1)` `ObjectStore`/`DeepStore` updates and cache `SelectorStabilizer` slices to eliminate duplicate selector evaluations (paired with matching `FieldSubscribable` updates across `@zwire/vue`, `@zwire/solid`, and `@zwire/svelte`, plus `untrack` in `@zwire/solid`'s `useAtom` setter).
- **Release** — Refresh `README.md`, `docs/ARCHITECTURE.md`, `docs/RELEASING.md`, and `scripts/publish-crates.ts` with `zwire-serde` bridge documentation and updated v0.3.0 benchmark baselines.
- **Resource** — Fix `start()` `'pending'` ordering hazard, add `{ lazy: true }` deferred loading, and export `isPending` and `resolve` from `@zwire/core/resource`.
- **Resource** — Add `ResourceOptions<T>` (`initialValue`), `refetch()`, and `mutate()` to `@zwire/core/resource`.
- **Rust** — Optimize `zwire-core`, `zwire-tx`, and `zwire-collections` (`ValSlot` + `PureScalar` single-borrow/single-lock fast paths, `RwLock` + in-place link reuse on `SyncScope`, compact `Node`/`Link`, `NonZeroU64` niche, `BTreeSet`-backed `KeyedCollection` and `PureReactiveCollection`), and add `split_effect`, `watch`, `peek`, `subscribe_selected`, `BatchGuard`, arena-backed `Owner` trees, `Scope::dispose_scope`, `Drop for SyncScopeInner`, `#[derive(ReactiveStore)]`, `MapStore`, `projection`, and `#![no_std]` `Resource<T, E>`.
- **Rust** — Add the optional `#![no_std]` (`alloc`) `zwire-serde` bridge crate under `bridges/serde/` for `WireValue`, `WireCodec`, and `StatePatch` serialization while keeping `rust/` zero-dependency.
- **Rust** — Replace `SyncReactiveCollection`'s `O(N)` full-index cloning with `RwLock<Collection<Arc<T>, K, ...>>` + `O(1)` Top-K boundary pruning (755x–2,220x faster at 50k rows), add `SyncScope::has_commit_observers()`, and add `SyncPureReactiveCollection` backed directly by `RwLock<KeyedCollection>` (794x–2,555x faster at 50k rows). Note: `Collection::watch_top_k_filtered` now requires `Send + Sync` predicates (making `Collection: Send + Sync`) and `SyncReactiveCollection` closures (`Id`, `Cmp`, `Flt`) now require `'static`. Both collections publish their signals as versioned snapshots that `SyncScope` accepts only when newer, so concurrent writers, unwatched reads, resubscriptions, and verified drafts never observe a regressed or stale signal.
- **Rust** — Fix `SyncScope` computeds and effects caching a stale value when a nested evaluation raced another thread's commit of the same dependency.
- **Rust Core** — Eliminate per-node `Rc`/`Arc` equality allocations via `EqFn::Static` / `SyncEqFn::Static`, consolidate `Scope::read_raw` into a single-borrow fast path, skip empty instrumentation borrows in `Scope::set_raw`, and remove per-write disposal pruning and single-view `Vec` allocations in `ReactiveCollection::notify_top_k`.
- **Rust Protocol** — Optimize `zwire-protocol`'s zero-dependency JSON parser and serializer with contiguous UTF-8 span copying and pre-sized buffers.
- **Rust Serde Bridge** — Relax `zwire-serde::from_wire` to zero-copy `Deserialize<'de>`, support integer and boolean map keys, and add `to_wire_json`, `from_wire_json`, and `SerdeWire::try_to_wire`.
- **Spec** — Upgrade `spec/conformance.json` to v4 with diamond error-recovery and shared-seed TS/Rust (`Scope` and `SyncScope`) differential fuzz vectors; expand TS fuzz suites and add automated `docs/API.md` export-drift verification (`check:docs`).
- **Store** — Add lazy Copy-on-Write (`_sh`) to `createDeepStore`, clean `commitKeyAtom` fast path in `createObjectStore`, `createSelector` (`O(1)` key selection), Solid 2.0-style `createProjection`, and keyed `reconcile`.
- **Store** — Add `ObjectStore.deleteKey(key)` and `DeepStore.deleteKey(key)`, and fix optimistic-layer deletion tracking and committed-snapshot comparison in `ObjectStore`.

## 0.2.0

- **Adapters** — Add writable atom tuples for React and Solid, a native Svelte scope provider, and component-owned optimistic, draft and Top-K hooks across all four frameworks.
- **Collections** — Add reactive sorted windows, size and row signals, sorted iteration, runtime filter and comparator changes, and transaction-aware collection edits in TypeScript and Rust. Rust reactive collection policies can inspect or update the collection during evaluation.
- **Collections** — Stage bulk writes and ID changes before publishing sorted queries so a throwing filter or comparator leaves the previous rows intact.
- **Core** — Add cascading child scopes, untracked signal reads with `peek()`, cancellable asynchronous resources with Suspense reads, and opt-in graph snapshots with labels and optimistic intent IDs.
- **Examples** — Exercise React subscriptions, optimistic reservations, Rust order book updates, and bidirectional state patches in a browser.
- **Optics** — Add composable user-defined bidirectional lenses with optimistic rebasing, draft and wire support.
- **Protocol** — Report dedicated store writes and scope-local optimistic layer lifecycle events to inspectors.
- **Protocol** — Add versioned localStorage and IndexedDB persistence, BroadcastChannel, WebSocket and SSE sync adapters, ordered offline retries, and per-bridge transaction replay suppression in TypeScript and Rust.
- **Protocol** — Add an optional dependency-free `WireCodec` derive for named Rust structs and built-in codecs for small integers, pointer-sized integers, floats, maps and tuples.
- **Protocol** — Connect a Rust scope to JavaScript with the optional `zwire-wasm` crate and `@zwire/core/protocol/wasm`; retain transaction boundaries across the WASM connection.
- **Rust** — Add lexical signal owners, coalescing async change streams, cancellable optimistic requests and typed structural lenses for Rust consumers.
- **Rust** — Add thread-safe optimistic layers, verified drafts, keyed hydration, serialized transport, external sources, inspector callbacks and reactive sorted collections on `SyncScope`.
- **Spec** — Run shared v3 conformance vectors for filtered range queries, multi-key deliveries, remote retries, and local echoes in TypeScript and Rust.
- **TX** — Preserve the committed and effective snapshots when an active optimistic updater rejects a proposed authoritative value in TypeScript and Rust.

## 0.1.0

- **Adapters** — First-party companion packages for React 18/19 (`@zwire/react` with `SelectorStabilizer`), Vue 3.5+ (`@zwire/vue`), Solid 2 (`@zwire/solid`), and Svelte 5.7+ (`@zwire/svelte`), depending strictly on `@zwire/core`'s public API.
- **Collections** — Exact incremental 2-level Chunked Sorted Block Index with deterministic tie-breaking and `O(1)` Top-K boundary pruning (`@zwire/core/collections`, standalone zero-`Clone` `zwire-collections`, and `zwire::ReactiveCollection`).
- **Core** — Initial `zwire` release: zero-global scoped push-pull reactive engine (`@zwire/core` and `zwire-core`) with `ReactiveScope` / `Scope` (`client` & `ssr` modes), `scope.dispose()`, auto-tracking `effect()`, forward-only GC-safe unwatched computeds, diamond glitch-freedom, early cutoff, cycle detection, cross-scope guards, exception/panic-safe flush recovery, TC39 `onWatched`/`onUnwatched` hooks with rollback, and 5 lazy extension slots in a strict 2-tier star topology.
- **Protocol** — Unified `@zwire/core/protocol` and `zwire-protocol` implementing `spec/protocol.md` (RFC-8259 sorted-key JSON, lossless 64-bit `i64`/`u64` safe-integer string encoding for JS `BigInt`, out-of-order `hydratable`/`dehydrate`/`hydrate`, `fromExternalSource`, coalesced echo-safe `SyncBridge`, and zero-cost `Inspector`).
- **Release** — Unified language-symmetric monorepo (`spec/`, `ts/`, `rust/`, `examples/`, `docs/`), `mise.toml` task runner, conflict-free `changes/` workflow, version bump automation (`scripts/bump-version.ts`), and OIDC-only Trusted Publishing for npm (`@zwire/*`) and crates.io (`zwire*`).
- **Rust** — Zero-dependency `#![forbid(unsafe_code)]` `#![no_std]` (`alloc` + `wasm32`) Rust 1.100 (Edition 2024) workspace (`zwire`, `zwire-core`, `zwire-tx`, `zwire-collections`, `zwire-protocol`) including deadlock-free multi-threaded `SyncScope` with full lifecycle and `effect` parity.
- **Spec & Examples** — Language-neutral `spec/protocol.md`, `spec/wire.schema.json`, `spec/conformance.json` v2 parity vectors, and a live zero-dependency Rust server ↔ TypeScript client sync demo (`examples/rust-ts-sync/`).
- **Store & Optics** — Tree-shakeable TypeScript extensions under `@zwire/core/store` (lazy Copy-on-Write `createObjectStore` and PathTrie proxy `createDeepStore`) and `@zwire/core/optics` (`createAtomMap` with eviction and type-safe subscribable `focus()` lenses).
- **TX** — Rebaseable `OptimisticLayer` (auto-rebasing overlapping intents on concurrent authoritative writes), surgical `revert()`, zero-flicker atomic `settle()` / `try_settle()`, async `runOptimistic` with `AbortSignal` (`@zwire/core/tx`), RAII `OptimisticGuard` (`zwire-tx`), and STM read-verify `Draft`.
