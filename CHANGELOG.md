# Changelog

Unreleased entries live as individual fragment files under [`changes/`](changes/README.md) to avoid merge conflicts across concurrent pull requests, and are promoted into versioned sections here via `npm run release:changelog` before tagging a release.

## 0.1.0

- **Benchmarks** — Cross-engine 15-run isolated V8 (`Node v26`) and JavaScriptCore (`Bun 1.3`) precision benchmark harness using Rolldown 1.4 virtual tree-shaken bundle budgeting (`--check-bundles`) enforced in CI.
- **Collections** — Incremental 2-level Chunked Sorted Block Index with `O(1)` Top-K boundary pruning and reactive `topK(k)` signals (`@xwire/core/collections`).
- **Conformance** — Shared cross-language test vectors (`spec/conformance.json` v2) validating exact parity across TypeScript (`tests/conformance.test.ts`) and Rust (`crates/crosswire/tests/conformance.rs`) for optimistic rebasing, STM drafts, Top-K collections, and JSON/u64 wire hydration.
- **Core** — Zero-global scoped push-pull reactive engine (`@xwire/core`) with `ReactiveScope` (`client` / `ssr` modes), forward-only GC-safe unwatched computeds (`WeakRef`-verified), diamond glitch-freedom, early cutoff, cycle detection, exception-safe flush recovery, TC39 `onWatched`/`onUnwatched` hooks with rollback, and 5 lazy extension slots in a strict 2-tier star topology.
- **Optics & Stores** — `createAtomMap` and type-safe subscribable `focus()` lenses (`@xwire/core/optics`), lazy Copy-on-Write `createObjectStore` (`@xwire/core/object`), and PathTrie proxy `createDeepStore` (`@xwire/core/compat`).
- **Protocol** — Open `fromExternalSource`, coalesced `createSyncBridge` with echo suppression and optimistic rebasing, and zero-cost `attachInspector` hooks (`@xwire/core/protocol`).
- **React** — React 19 Compiler-safe `ScopeProvider`, `useSignal`, `useDeferredSignal`, `useSelector`, and `SelectorStabilizer` (`@xwire/core/react`).
- **Release** — Conflict-free `changes/` changelog fragment workflow (`scripts/changelog.ts`) and automated tag-driven GitHub Actions release pipeline (`.github/workflows/release.yml`) for `@xwire/core` (npm provenance), the 5 `crosswire*` crates (dependency-ordered crates.io publishing via `scripts/publish-crates.ts`), and GitHub Releases with full `workflow_dispatch` dry-run rehearsal support.
- **Rust** — Zero-dependency, `#![forbid(unsafe_code)]`, `#![no_std]` (`alloc`), Rust 1.100 (Edition 2024) workspace (`crosswire`, `crosswire-core`, `crosswire-tx`, `crosswire-collections`, `crosswire-protocol`) with generational-arena `Scope`, deadlock-free multi-threaded `SyncScope`, rebaseable `OptimisticLayer` + RAII `OptimisticGuard` + STM `Draft`, exact incremental Top-K `Collection` / `ReactiveCollection`, and zero-dep JSON `WireValue` hydration & sync protocols.
- **SSR** — Scoped `hydratable`, `dehydrate`, and out-of-order `hydrate` (`@xwire/core/ssr`) for per-request server isolation and lazy client registration.
- **Transactions** — Rebaseable `createOptimisticLayer`, async `runOptimistic` with `AbortSignal` rollback, zero-flicker atomic `settle()`, and STM read-verify `createDraft` (`@xwire/core/transactions`).
