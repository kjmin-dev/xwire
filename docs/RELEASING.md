# Releasing `@xwire/*` & `crosswire` (OIDC Trusted Publishing)

Releases are driven by a single semantic version tag (`vX.Y.Z`) matching every [`packages/*/package.json`](../packages/core/package.json) (including adapter `peerDependencies["@xwire/core"] = "^X.Y.Z"`) and [`crates/Cargo.toml`](../crates/Cargo.toml) (`[workspace.package].version`).

Both **npm** and **crates.io** publish exclusively through **OIDC Trusted Publishing** in [`.github/workflows/release.yml`](../.github/workflows/release.yml): every release uses short-lived tokens issued per run, and the repository holds **zero long-lived registry API tokens** (no `NPM_TOKEN` / `CARGO_REGISTRY_TOKEN` secrets, and no static-token fallback in the publish scripts).

---

## 1. Registry Trusted Publishers

Trusted Publishers are linked on every package with the same GitHub Actions identity:

- **Owner:** `kjmin-dev`
- **Repository:** `xwire`
- **Workflow filename:** `release.yml`
- **Environment:** *(none)*

| Registry | Package | Settings |
| :------- | :------ | :------- |
| npm | `@xwire/core` | https://www.npmjs.com/package/@xwire/core/access |
| npm | `@xwire/react` | https://www.npmjs.com/package/@xwire/react/access |
| npm | `@xwire/vue` | https://www.npmjs.com/package/@xwire/vue/access |
| npm | `@xwire/solid` | https://www.npmjs.com/package/@xwire/solid/access |
| npm | `@xwire/svelte` | https://www.npmjs.com/package/@xwire/svelte/access |
| crates.io | `crosswire-core` | https://crates.io/crates/crosswire-core/settings |
| crates.io | `crosswire-collections` | https://crates.io/crates/crosswire-collections/settings |
| crates.io | `crosswire-tx` | https://crates.io/crates/crosswire-tx/settings |
| crates.io | `crosswire-protocol` | https://crates.io/crates/crosswire-protocol/settings |
| crates.io | `crosswire` | https://crates.io/crates/crosswire/settings |

Renaming `release.yml`, moving the repository, or adding a deployment environment to the publish jobs requires updating every Trusted Publisher above first. A **new** crate or package must be published once manually by an owner before a Trusted Publisher can be linked to it.

### Verifying OIDC Readiness

Run a dry-run rehearsal on `main`:

```bash
gh workflow run release.yml --ref main
```

The publish jobs must log both lines below (for every `@xwire/*` package); a refused OIDC exchange fails the run instead of falling back to a static token:

- `npm OIDC Trusted Publishing active for @xwire/<pkg> (ephemeral token issued).`
- `crates.io OIDC Trusted Publishing active (ephemeral token issued).`

---

## 2. Cutting a New Release (`vX.Y.Z`)

1. Bump the version in all five `packages/*/package.json` manifests (and adapter `peerDependencies["@xwire/core"]`) and [`crates/Cargo.toml`](../crates/Cargo.toml) (plus the internal workspace dependency versions in `crates/crosswire*/Cargo.toml` and `package-lock.json` / `crates/Cargo.lock`).
2. Promote pending fragments under [`changes/`](../changes/README.md) into [`CHANGELOG.md`](../CHANGELOG.md):
   ```bash
   npm run release:changelog
   ```
3. Run verification (`npm run check`), commit, push `main`, and push the tag:
   ```bash
   git add -A
   git commit -m "chore(release): prepare vX.Y.Z"
   git push origin main
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push origin vX.Y.Z
   ```
4. [`.github/workflows/release.yml`](../.github/workflows/release.yml) automatically verifies TS + Rust, publishes all 5 `@xwire/*` packages in topological order with provenance via OIDC, publishes all 5 `crosswire*` crates in topological order via `rust-lang/crates-io-auth-action@v1` (auto-revoked on job exit), and creates the GitHub Release.
