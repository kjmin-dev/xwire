# Repository Agent Guidelines

## Git Commit & Pull Request Language Policy

- **Commit messages**: MUST always be written in **English** using Conventional Commits format (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`).
- **Pull request titles and bodies**: MUST always be written in **English**, regardless of chat language.
- Never include Korean or other non-English prose in commit messages, PR titles, or PR bodies.
- **Conflict-free changelog**: User-visible changes add a dedicated fragment file under `changes/<slug>.md` (see [`changes/README.md`](changes/README.md)); never edit `CHANGELOG.md` directly except via `npm run release:changelog` before tagging.

## Repository Map

| Path                                                                              | Role                                                                                       |
| :-------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| `packages/core/src/core/`                                                         | `@xwire/core` Layer 0 push-pull engine (`scope.ts`, `internal.ts`, `flags.ts`, `types.ts`) |
| `packages/core/src/{ssr,transactions,optics,object,compat,protocol,collections}/` | Tree-shakeable `@xwire/core/*` subpaths (compose with `packages/core/src/core/` only)      |
| `packages/{react,vue,solid,svelte}/`                                              | Companion `@xwire/*` UI adapter packages (peer-depend on `@xwire/core` public API only)    |
| `crates/crosswire{,-core,-tx,-collections,-protocol}/`                            | Zero-dep `#![forbid(unsafe_code)]` `#![no_std]` (`alloc`) Rust 1.100 workspace             |
| `spec/conformance.json`                                                           | Shared cross-language test vectors (TS Suite 20 + Rust `conformance.rs`)                   |
| `tests/`, `bench/`, `scripts/`                                                    | 24-suite Node/Bun tests, 15-run isolated benchmarks, dist verifiers                        |

## Core Invariants (Non-Negotiable)

- **Strict 2-Tier Star Topology**: Core (`packages/core/src/core/`, `crates/crosswire-core/`) never imports companion subpaths/packages/crates, and companions never import each other; cross-feature state uses the 5 lazy extension slots (`packages/core/src/core/internal.ts`, `crosswire_core::internal`), while UI adapter packages (`packages/{react,vue,solid,svelte}/`) depend solely on `@xwire/core`'s public entrypoint.
- **Zero-Global Scopes**: No module-level mutable reactive state; isolate graphs per `ReactiveScope` / `Scope` / `SyncScope`.
- **Re-entrancy & Deadlock Freedom (Rust)**: Release `RefCell` borrows and `MutexGuard` before every user callback; store `WeakScope` (never strong `Scope`) in scope-owned closures; zero external runtime dependencies.
- **Cross-Language Parity**: Any change to optimistic rebase, Top-K collection semantics, or wire JSON format must update `spec/conformance.json` and pass both TS and Rust suites.

## Toolchain & Verification

- Pinned runtimes: `mise.toml` (`node`, `bun`) and `crates/rust-toolchain.toml` (`1.100.0`, Edition 2024).
- Run before committing or opening/updating a PR:
  - **TypeScript**: `npm run check` (`oxfmt --check`, `oxlint` with `tsrs`, `tsrs` typecheck, `check:changelog`), `npm run typecheck:bench`, `npm run build`, `npm run verify:dist`, `npm run verify:dist:bun`, `npm test`, `npm run test:bun`.
  - **Rust (`cd crates`)**: `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --all-features -- -D warnings`, `cargo clippy --workspace --no-default-features -- -D warnings`, `cargo clippy -p crosswire --no-default-features --features "core tx collections protocol" -- -D warnings`, `cargo test --workspace --all-targets --all-features`, `cargo test --workspace --doc`, `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps`, `cargo check --workspace --target wasm32-unknown-unknown --no-default-features`, `cargo check -p crosswire --target wasm32-unknown-unknown --no-default-features --features "core tx collections protocol"`.

## Progressive-Disclosure Docs (Read Only When Relevant)

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): 3-layer star topology, 5 lazy slots, TS & Rust invariants.
- [`docs/RUST-1.100-GUIDELINES.md`](docs/RUST-1.100-GUIDELINES.md): Rust 1.100 patterns, Clippy baseline (`crates/Cargo.toml`, `crates/clippy.toml`), and non-lintable Rust rules.
- [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) & [`docs/ADR-001-empirical-selection.md`](docs/ADR-001-empirical-selection.md): V8/JSC benchmark methodology and architectural ADRs.
