# Releasing `@xwire/core` & `crosswire` (OIDC Trusted Publishing)

Releases are driven by a single semantic version tag (`vX.Y.Z`) matching both [`package.json`](../package.json) and [`crates/Cargo.toml`](../crates/Cargo.toml) (`[workspace.package].version`).

Both **npm** and **crates.io** are configured for **OIDC Trusted Publishing** in [`.github/workflows/release.yml`](../.github/workflows/release.yml) so releases require **zero long-lived API tokens** once Trusted Publishers are linked on each registry.

---

## 1. One-Time Registry Setup (OIDC Trusted Publishing)

Because Trusted Publishing can only be linked to packages/crates that already exist on the registries, this one-time web UI setup is done right after `0.1.0` is published.

### A. npm (`@xwire/core`)

1. Open **https://www.npmjs.com/package/@xwire/core/access** (Settings → **Trusted Publisher**).
2. Add a **GitHub Actions** trusted publisher with:
   - **Organization or user:** `kjmin-dev`
   - **Repository:** `xwire`
   - **Workflow filename:** `release.yml`
   - **Environment name:** *(leave empty)*

### B. crates.io (All 5 Workspace Crates)

Crates.io enforces Trusted Publishing per crate name. Add the same **GitHub Actions** trusted publisher on all 5 crate settings pages:

- https://crates.io/crates/crosswire-core/settings
- https://crates.io/crates/crosswire-collections/settings
- https://crates.io/crates/crosswire-tx/settings
- https://crates.io/crates/crosswire-protocol/settings
- https://crates.io/crates/crosswire/settings

Use these exact fields on each crate:

- **Repository owner:** `kjmin-dev`
- **Repository name:** `xwire`
- **Workflow filename:** `release.yml`
- **Environment:** *(leave empty)*

### C. Verify & Delete Static Secrets

After linking npm and crates.io above, run a dry-run rehearsal on `main`:

```bash
gh workflow run release.yml --ref main
```

Confirm the logs print both:

- `npm OIDC Trusted Publishing active for @xwire/core (ephemeral token issued).`
- `crates.io OIDC Trusted Publishing active (ephemeral token issued).`

Once both OIDC exchanges succeed with zero warnings, remove the legacy static secrets:

```bash
gh secret delete NPM_TOKEN --repo kjmin-dev/xwire
gh secret delete CARGO_REGISTRY_TOKEN --repo kjmin-dev/xwire
```

---

## 2. Cutting a New Release (`vX.Y.Z`)

1. Bump the version in both [`package.json`](../package.json) and [`crates/Cargo.toml`](../crates/Cargo.toml) (plus the internal workspace dependency versions in `crates/crosswire*/Cargo.toml` and `package-lock.json` / `crates/Cargo.lock`).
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
4. [`.github/workflows/release.yml`](../.github/workflows/release.yml) automatically verifies TS + Rust, publishes `@xwire/core` with provenance via OIDC, publishes all 5 `crosswire*` crates in topological order via `rust-lang/crates-io-auth-action@v1` (auto-revoked on job exit), and creates the GitHub Release.
