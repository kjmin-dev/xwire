# `@xwire/core` Final Architecture Specification

This document specifies the finalized **3-Layer Star-Topology Architecture** of `@xwire/core`, empirically selected and refined across V8 (`Node v26.14.0`) and JavaScriptCore (`Bun 1.3.11`).

---

## 1. Design Principles

1. **Zero Module-Level Mutable State:** Every reactive graph runs inside a `ReactiveScope` (`ScopeImpl`). `defaultScope` provides zero-ceremony client ergonomics, while `createScope({ mode: 'ssr' })` isolates concurrent SSR/Edge requests with silent watcher registration.
2. **GC-Safe Unwatched Computeds Without `O(V+E)` Cliffs:** Unwatched `ComputedNode`s track dependencies using **forward-only links** (`comp._deps -> dep`, NOT inserted into `dep._subs`). Abandoned computeds are immediately eligible for GC (`64/64` `WeakRef` collection). A single-root version fast-path (`_r` / `_rv`) keeps repeated unwatched reads at `O(1)` (`~19 ns`) even under unrelated atom write storms, while subscribing promotes forward links into bidirectional `dep._subs` links and unsubscribing cascades `unlinkSub` back upstream.
3. **Zero-Try Happy-Path Flushing & V8/JSC Monomorphism:**
   - All core nodes share an identical prefix layout (`BaseNode`: `_scope`, `flags`, `_version`, `_m`, `_val`, `_eq`, `_subs`, `_st`) initialized in fixed order with `declare` fields (0 ES2022 `[[DefineOwnProperty]]` overhead).
   - `flushScope()` executes `_drain()` with **zero `try/catch` inside the hot loop**, falling back to recursive `_drainErr()` only when an exception actually occurs so sibling subscribers still drain cleanly without poisoning the queue.
   - `pull()` splits watched-only `checkWatched()` (zero `stamp`/`_r`/`F_EXTERNAL` overhead) from general `pullSlow()`.
   - `linkDep()` uses per-evaluation monotonic `cycle` stamps (`_m`) with predecessor fallback to eliminate duplicate links even on nested re-reads (`C1 -> a -> C2(a) -> a`).
4. **Strict 2-Tier Star Topology (0B Extension Overhead in Core):**
   - `packages/core/src/core/*` never imports any subpath or companion package.
   - Core subpaths never import each other; cross-feature composition (`ObjectStore.field(k)` + `OptimisticLayer`, `focus()` + `Draft`, `Collection.topK(k)` + `batch()`) occurs solely through 5 lazy extension slots in `packages/core/src/core/scope.ts` and shared helpers in `packages/core/src/core/internal.ts`.
   - UI framework adapters live in separate workspace packages (`packages/{react,vue,solid,svelte}/`) and import only `@xwire/core`'s public entrypoint, keeping `@xwire/core` free of UI framework peer dependencies, compiler constraints, and version coupling.

---

## 2. Layer Boundaries & Module Map

```mermaid
flowchart TB
    subgraph L2["Layer 2: Open Protocols & Specialized Engines"]
        PROTO["@xwire/core/protocol (ExternalSource, SyncBridge, Inspector)"]
        COL["@xwire/core/collections (2-Level Chunked B-Tree + Reactive topK)"]
    end

    subgraph L1_UI["Layer 1b: Companion Framework Adapter Packages (peerDep: @xwire/core)"]
        RCT["@xwire/react (React 18/19 Compiler-Safe Hooks + SelectorStabilizer)"]
        VUE["@xwire/vue (Vue 3.5+ Read-Through customRef + v-model Atoms)"]
        SLD["@xwire/solid (Solid 2 Accessors + Owner-Scoped Subscriptions)"]
        SVT["@xwire/svelte (Svelte 5.7+ createSubscriber Refs + Store Contract)"]
    end

    subgraph L1["Layer 1a: Opt-In Tree-Shakeable Core Subpaths (0B in Core)"]
        SSR["@xwire/core/ssr (hydratable, dehydrate, hydrate)"]
        TX["@xwire/core/transactions (OptimisticLayer, runOptimistic, STM Draft)"]
        OPT["@xwire/core/optics (createAtomMap, subscribable DeepPath focus)"]
        OBJ["@xwire/core/object (lazy AtomMap + CoW ObjectStore)"]
        CMP["@xwire/core/compat (WeakMap PathTrie Deep Proxy)"]
    end

    subgraph L0["Layer 0: @xwire/core Core (packages/core/src/core/* & src/index.ts)"]
        CORE["ReactiveScope · Monomorphic Push-Pull · Forward-Only Unwatched Links · 5 Lazy Slots"]
    end

    L2 --> CORE
    L1 --> CORE
    L1_UI --> CORE
```

---

## 3. Five Zero-Cost Core Extension Slots (`packages/core/src/core/scope.ts`)

| Slot | Location | Initial Value | Consumers | Hot-Path Cost |
| :--- | :--- | :--- | :--- | :--- |
| **`_ext`** | `AtomNode` | `undefined` | `@xwire/core/transactions` (OptimisticLayer intent folding), `@xwire/core/object` (`store.field` CoW sync) | 1 null check in `set()` (~0 ns) |
| **`_draft`** | `ScopeImpl` | `undefined` | `@xwire/core/transactions` (`createDraft` CoW overlay & STM read-set tracking) | 1 null check in `get()`/`set()` |
| **`_flushHooks`** | `ScopeImpl` | `undefined` | `@xwire/core/collections` (1x/batch `topK` materialization), `@xwire/core/protocol` (`SyncBridge` batch push) | 1 null check in `_drain()` |
| **`_keyed` / `_hydrated`** | `ScopeImpl` | `undefined` | `@xwire/core/ssr` (out-of-order hydration w/ delete-on-consume), `@xwire/core/protocol` (`SyncBridge`) | Only touched when `{ key }` passed |
| **`_inst`** | `ScopeImpl` | `undefined` | `@xwire/core/protocol` (`attachInspector`), `@xwire/core/transactions` (`settle` atomic rollback undo log) | 1 null check; `performance.now()` skipped when `undefined` |

---

## 4. Key Architectural Invariants

1. **Snapshot Immutability (`@xwire/core/object`):** `createObjectStore` uses `_sh` (`snapshotShared`) lazy Copy-on-Write: `setKey()` mutates in-place ONLY while no caller has observed the current snapshot (`_sh === false`); once `get()` exposes the snapshot, the next `setKey()` clones once (`_sh = false`), guaranteeing React 19 `useSyncExternalStore` immutability without eager per-write cloning.
2. **Concurrent-Abort-Safe React 19 Selectors (`@xwire/react`):** `SelectorStabilizer` (extracted to `packages/react/src/stabilizer.ts`) separates uncommitted render-phase memoization (`_snapInput`, `_snapSelector`, `_snapOutput`) from committed subscription state (`_committedSelector`, `_committedOutput`, synced strictly inside `useInsertionEffect`). An aborted concurrent render can never corrupt `shouldNotify()` for the still-mounted UI.
3. **Zero-Flicker Atomic `settle()` (`@xwire/core/transactions`):** `layer.settle(serverUpdate)` snapshots committed values/versions of touched atoms + intercepts any writes inside `serverUpdate()` via `scope._inst`, strips the layer inside `batch()`, and restores every base atom atomically if `serverUpdate()` throws.
4. **External Pull Bitflag (`F_EXTERNAL`):** Propagates bitwise during `linkDep` (`sub.flags |= dep.flags & F_EXTERNAL`) so unwatched `computed()` graphs reading `fromExternalSource()` or `col.topK(k)` always observe fresh external snapshots.
5. **Deterministic Total-Order Collection Index (`@xwire/core/collections`):** `createCollection<T, K>` wraps user `compare(a, b)` with deterministic key tie-breaking (`_totalCmp`) over a 2-level Chunked Sorted Block Index (`BLOCK_TARGET = 128`, split `> 256`, merge `< 32`), paired with `O(1)` Top-K boundary checks and `TopKSignal` (`AtomNode` subclass) so `col.topK(k)` is a first-class reactive signal.
6. **Read-Through Framework Adapter Packages (`@xwire/vue`, `@xwire/solid`, `@xwire/svelte`):** Each adapter package keeps only a notification primitive in the host framework (`customRef` trigger, an `ownedWrite` version signal, `createSubscriber`) and always reads the value from `signal.get()`, so there is no second copy of state to tear and CoW snapshots are never deeply proxied. Subscription lifetime is delegated to the host's own ownership model — Vue `watchEffect` (stopped right after setup during SSR), Solid `onCleanup` on the current owner (render roots are disposed after server rendering), Svelte `createSubscriber` (never started on the server) — so no adapter retains a listener past its component or request. Adapters depend solely on `@xwire/core`'s public entrypoint (`defaultScope` and signal types) and never on core internals or each other, preserving the star topology.

---

## 5. Native Rust Workspace (`crates/`, `crosswire`) & Cross-Language Parity

The pure-Rust workspace under `crates/` (`rustc 1.100.0`, Edition 2024, `#![forbid(unsafe_code)]`, `#![no_std]` + `alloc`, zero external runtime dependencies) mirrors the exact same 2-tier star topology:

| Crate | TS Equivalent | Core Responsibility |
| :--- | :--- | :--- |
| `crosswire-core` | `packages/core/src/core/` | Generational arena `Scope` (`Copy` scope-bound handles), forward-only unwatched links, 5 extension slots + `get_or_init_scope_ext`, deadlock-free `SyncScope` (`Send + Sync`, `std`) |
| `crosswire-tx` | `packages/core/src/transactions/` | `OptimisticLayer`, RAII `OptimisticGuard`, zero-flicker atomic `try_settle` (`DropGuard`), detached STM `Draft` |
| `crosswire-collections` | `packages/core/src/collections/` | Standalone 2-level Chunked B-Tree + `O(1)` Top-K boundary pruning (single-copy slot arena, zero `T: Clone`) |
| `crosswire-protocol` | `packages/core/src/protocol/` + `ssr/` | Zero-dep RFC-8259 JSON `WireValue`/`WireCodec`, out-of-order `hydrate`/`dehydrate`, `ExternalSource`, `SyncBridge`, `InspectorHook` |
| `crosswire` | `packages/core/src/index.ts` | Feature-gated umbrella facade + `ReactiveCollection` bridge |

- **Cross-language conformance:** Shared vectors in [`spec/conformance.json`](../spec/conformance.json) validate identical optimistic rebase, Top-K ordering/pruning, and JSON wire round-trips across both TypeScript (`tests/conformance.test.ts`) and Rust (`crates/crosswire/tests/conformance.rs`).
- **Rust engineering & lint guidelines:** See [`docs/RUST-1.100-GUIDELINES.md`](RUST-1.100-GUIDELINES.md).

---

## 6. TypeScript Compiler Pipeline (`tsrs` + `tsc` Parity & `.d.ts` Rewrite)

- **Why `scripts/rewrite-dts-extensions.ts` is required:** Source files use explicit `.ts` relative specifiers for native TypeScript execution on Node 26+ and Bun 1.3+, with `"rewriteRelativeImportExtensions": true` in `tsconfig.json` and `"isolatedDeclarations": true` in each `packages/*/tsconfig.build.json`. Both `tsrs@7.1.0-beta.tsrs9` and stock `tsc` rewrite relative `.ts` specifiers to `.js` in emitted `.js` files while preserving `.ts` specifiers inside emitted `.d.ts` declaration files. Consumers compiling with default `"allowImportingTsExtensions": false` and `"skipLibCheck": false` reject `.ts` specifiers inside `node_modules/**/*.d.ts`, so `npm run build` runs `node ./scripts/rewrite-dts-extensions.ts` immediately after `tsrs`.
- **Self-detecting compiler upgrade check:** `scripts/rewrite-dts-extensions.ts` logs an explicit retirement notice whenever `0/N` files require rewriting after a fresh `tsrs` emit, and supports `--check` for non-mutating CI/local audits.
- **Continuous `tsrs` vs. `tsc` parity guard:** Because `tsrs` is pinned to a beta release (`7.1.0-beta.tsrs9`), `scripts/verify-dist.ts` runs both producer parity (`tsc -p packages/*/tsconfig.build.json --emitDeclarationOnly`, verifying 0 diagnostics, identical emitted `.d.ts` file sets, and identical exported symbol surfaces for every package and subpath) and consumer parity (`NodeNext` + `Bundler` typechecks under both `tsrs` and `tsc`, covering both a framework-free `@xwire/core`-only consumer and a full adapter consumer). When a stable `tsrs` release ships, upgrade `devDependencies.tsrs`, run `npm run build && npm run verify:dist`, and retire `scripts/rewrite-dts-extensions.ts` only if `rewrite-dts-extensions.ts` reports `0/N` rewritten files on a clean build.
