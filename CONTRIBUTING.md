# Contributing to `@xwire/core` & `crosswire`

Thank you for contributing! This monorepo maintains both the TypeScript reactive engine (`@xwire/core`) and its native zero-dependency Rust companion workspace (`crates/crosswire*`).

## Prerequisites

Runtime versions are pinned in [`mise.toml`](mise.toml) and [`crates/rust-toolchain.toml`](crates/rust-toolchain.toml):

```bash
mise install
npm install
npm --prefix bench ci
```

Running `npm install` automatically configures Git hooks in [`.githooks/`](.githooks) (`pre-commit` and `pre-push`).

## Core Architectural Invariants

1. **Strict 2-Tier Star Topology:** Core (`src/core/`, `crates/crosswire-core/`) must never import companion subpaths or crates, and companions must never import each other. Cross-feature integration goes strictly through the 5 lazy extension slots (`src/core/internal.ts`, `crosswire_core::internal`).
2. **Zero-Global Scopes:** Never introduce module-level mutable reactive state. All state must remain isolated per `ReactiveScope` / `Scope` / `SyncScope`.
3. **Zero External Runtime Dependencies:** Both `@xwire/core` and all `crosswire*` crates must ship with zero runtime dependencies. Rust crates enforce `#![forbid(unsafe_code)]` and `#![no_std]` (`alloc`).
4. **Re-entrancy & Deadlock Freedom (Rust):** Release `RefCell` borrows and `MutexGuard` locks before invoking any user callback, and store `WeakScope` (never strong `Scope`) in scope-owned closures.
5. **Cross-Language Parity:** Any change to optimistic rebase semantics, Top-K collection semantics, or wire JSON formats must update both [`spec/conformance.json`](spec/conformance.json) and its packaged copy [`crates/crosswire/tests/conformance.json`](crates/crosswire/tests/conformance.json) together and pass both TypeScript and Rust conformance suites.

## Verification Checklist

### TypeScript (`@xwire/core`)

```bash
npm run check
npm run typecheck:bench
node ./bench/run_precision_bench.ts --check-bundles
bun ./bench/run_precision_bench.ts --check-bundles
npm run build
npm run verify:dist
npm run verify:dist:bun
npm run verify:dist:runtime
npm test
npm run test:bun
```

### Rust (`crates/`)

```bash
cd crates
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo clippy --workspace --no-default-features -- -D warnings
cargo clippy -p crosswire --no-default-features --features "core tx collections protocol" -- -D warnings
cargo test --workspace --all-targets --all-features
cargo test --workspace --doc
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps
cargo check --workspace --target wasm32-unknown-unknown --no-default-features
cargo check -p crosswire --target wasm32-unknown-unknown --no-default-features --features "core tx collections protocol"
cargo bench -p crosswire --bench engine_bench -- --quick
```

## Commits, Pull Requests & Changelog

- **Language & Format:** All commit messages, PR titles, and PR bodies must be written in English using [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `perf:`, `refactor:`, `test:`, `docs:`, `chore:`).
- **Conflict-Free Changelog Entries:** Never edit `CHANGELOG.md` directly in feature or fix PRs. Instead, add a dedicated fragment file under `changes/<short-kebab-name>.md` (one file per PR so concurrent PRs never conflict on the changelog). Release tooling aggregates all fragments into `CHANGELOG.md` at release time.
