<!-- All PR titles, descriptions, and commit messages in this repository must be written in English. -->

## Summary

-

## Changes

-

## Verification

### Unified (`mise`)

- [ ] `mise run check` (`check:spec`, `check:changelog`, `check:ts`, `check:rust`)
- [ ] `mise run build:ts` (`build`, `verify:dist`, `verify:dist:bun`, `verify:dist:runtime`)
- [ ] `mise run check:docs` and `mise run check:site`
- [ ] `mise run test` (`test:ts` on Node & Bun, `test:rust`, `test:examples`)

### Benchmarks & Packaging

- [ ] `(cd ts && pnpm run typecheck:bench && node ./bench/run_precision_bench.ts --check-bundles && bun ./bench/run_precision_bench.ts --check-bundles)`
- [ ] `(cd rust && cargo package --offline --workspace)`
