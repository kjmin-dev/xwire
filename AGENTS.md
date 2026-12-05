# Repository Agent Guidelines

## Git Commit & Pull Request Language Policy

- **Commit messages**: MUST always be written in **English** using Conventional Commits format (e.g. `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`).
- **Pull request titles and bodies**: MUST always be written in **English**, regardless of the language used in chat prompts.
- Do not include Korean (or other non-English prose) in commit messages, PR titles, or PR bodies.

## Toolchain & Verification

- JavaScript/TypeScript runtime versions are pinned in `mise.toml` (`node`, `bun`), and the Rust workspace toolchain is pinned in `crates/rust-toolchain.toml` (`1.100.0`, Edition 2024).
- Before committing or opening/updating a PR, run:
  - TypeScript: `npm run check` (`oxfmt --check`, `oxlint` with `tsrs`, `tsrs` typecheck), `npm run typecheck:bench`, `npm run build`, `npm run verify:dist`, `npm run verify:dist:bun`, `npm test`, and `npm run test:bun`.
  - Rust (`crates/`): `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --all-features -- -D warnings`, `cargo test --workspace --all-targets --all-features`, `cargo test --workspace --doc`, and `cargo check --workspace --target wasm32-unknown-unknown --no-default-features`.
