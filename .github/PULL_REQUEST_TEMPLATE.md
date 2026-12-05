<!-- All PR titles, descriptions, and commit messages in this repository must be written in English. -->

## Summary

-

## Changes

-

## Verification

### TypeScript (`@xwire/core`)

- [ ] `npm run check`
- [ ] `npm run typecheck:bench`
- [ ] `npm run build`
- [ ] `npm run verify:dist` & `npm run verify:dist:bun`
- [ ] `npm test` & `npm run test:bun`

### Rust (`crates/`, Rust 1.100)

- [ ] `cargo fmt --all -- --check`
- [ ] `cargo clippy --workspace --all-targets --all-features -- -D warnings`
- [ ] `cargo clippy --workspace --no-default-features -- -D warnings`
- [ ] `cargo clippy -p crosswire --no-default-features --features "core tx collections protocol" -- -D warnings`
- [ ] `cargo test --workspace --all-targets --all-features` & `cargo test --workspace --doc`
- [ ] `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps`
- [ ] `cargo check --workspace --target wasm32-unknown-unknown --no-default-features`
- [ ] `cargo check -p crosswire --target wasm32-unknown-unknown --no-default-features --features "core tx collections protocol"`
