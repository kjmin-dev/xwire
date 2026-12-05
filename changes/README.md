# Changes waiting for a release

Each file here is an entry for the next release's section of [CHANGELOG.md](../CHANGELOG.md). A pull request that changes what a library consumer, crate user, or release sees adds its own file named after what it changes (`sync-scope-rollback.md`, `react-stabilizer.md`), so concurrent pull requests never edit the same lines or conflict on `CHANGELOG.md`.

A file holds one entry, or a few closely related entries, in the changelog's exact format:

```md
- **Core** — Isolate throwing error reporters during `flushScope()` so sibling effects always drain.
```

An entry starts with `- **Topic** —`: the area (`Core`, `SSR`, `Transactions`, `Optics`, `Object`, `Compat`, `Protocol`, `Collections`, `React`, `Vue`, `Solid`, `Svelte`, `Rust`, `Conformance`, `Benchmarks`, `Release`) it covers. Continuation lines, if any, must be indented by at least two spaces, and files must contain no blank lines. To revise an unreleased entry, edit its fragment file.

Before tagging a release, run `npm run release:changelog` to write every fragment into `CHANGELOG.md` under the shared version of `packages/*/package.json` and `crates/Cargo.toml`, sorted deterministically by topic, and delete the consumed fragments; commit both changes before tagging. Run `npm run release:notes` to preview the next release's notes, and `npm run check:changelog` to validate all fragments, `CHANGELOG.md`, and manifest version parity.
