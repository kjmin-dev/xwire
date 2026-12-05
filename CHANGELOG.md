# Changelog

Unreleased entries live as individual fragment files under [`changes/`](changes/README.md) to avoid merge conflicts across concurrent pull requests, and are promoted into versioned sections here via `mise run release:changelog` before tagging a release.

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
