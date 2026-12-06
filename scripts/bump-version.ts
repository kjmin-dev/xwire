// Synchronizes the release semantic version across every TypeScript workspace manifest
// (`ts/packages/{core,adapters/*}/package.json`, including adapter peerDependencies) and every
// Rust workspace/internal crate dependency manifest (`rust/Cargo.toml` + `rust/crates/zwire*/Cargo.toml`).
//
//   node ./scripts/bump-version.ts <X.Y.Z[-prerelease]>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_PACKAGES } from '../ts/scripts/packages.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const RUST_CRATE_MANIFESTS = [
  'rust/crates/zwire-core/Cargo.toml',
  'rust/crates/zwire-derive/Cargo.toml',
  'rust/crates/zwire-collections/Cargo.toml',
  'rust/crates/zwire-tx/Cargo.toml',
  'rust/crates/zwire-protocol/Cargo.toml',
  'rust/crates/zwire/Cargo.toml',
  'bridges/wasm/Cargo.toml',
  'bridges/serde/Cargo.toml',
] as const;

function main(): void {
  const nextVersion = process.argv[2];
  if (nextVersion === undefined || !SEMVER_RE.test(nextVersion)) {
    console.error('Usage: node ./scripts/bump-version.ts <X.Y.Z[-prerelease]>');
    process.exit(2);
  }

  for (const pkg of WORKSPACE_PACKAGES) {
    const manifest = JSON.parse(fs.readFileSync(pkg.manifestPath, 'utf8')) as {
      version: string;
      peerDependencies?: Record<string, string>;
    };
    manifest.version = nextVersion;
    if (!pkg.isCore && manifest.peerDependencies !== undefined) {
      manifest.peerDependencies['@zwire/core'] = `^${nextVersion}`;
    }
    fs.writeFileSync(pkg.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  const rootCargoPath = path.join(ROOT_DIR, 'rust', 'Cargo.toml');
  const rootCargo = fs.readFileSync(rootCargoPath, 'utf8');
  const updatedRootCargo = rootCargo.replace(
    /(\[workspace\.package\][\s\S]*?^version\s*=\s*")[^"]+(")/m,
    `$1${nextVersion}$2`,
  );
  if (updatedRootCargo === rootCargo && !rootCargo.includes(`version = "${nextVersion}"`)) {
    throw new Error('Failed to update [workspace.package].version in rust/Cargo.toml');
  }
  fs.writeFileSync(rootCargoPath, updatedRootCargo, 'utf8');

  for (const rel of RUST_CRATE_MANIFESTS) {
    const abs = path.join(ROOT_DIR, rel);
    const raw = fs.readFileSync(abs, 'utf8');
    const updated = raw.replace(
      /^(zwire(?:-[a-z]+)?\s*=\s*\{[^}]*\bversion\s*=\s*")[^"]+(")/gm,
      `$1${nextVersion}$2`,
    );
    fs.writeFileSync(
      abs,
      rel.startsWith('bridges/')
        ? updated.replace(/^version = "[^"]+"/m, `version = "${nextVersion}"`)
        : updated,
      'utf8',
    );
  }

  const wasmLock = path.join(ROOT_DIR, 'examples/wasm-orderbook/engine/Cargo.lock');
  fs.writeFileSync(
    wasmLock,
    fs
      .readFileSync(wasmLock, 'utf8')
      .replace(/^(name = "zwire(?:-[a-z]+)?"\r?\nversion = ")[^"]+(")/gm, `$1${nextVersion}$2`),
  );

  console.log(
    `Synchronized version ${nextVersion} across ${WORKSPACE_PACKAGES.length} TS packages and ${RUST_CRATE_MANIFESTS.length} Rust crates.`,
  );
  console.log(
    'Next: refresh ts/package-lock.json (`cd ts && npm install --package-lock-only`) if needed, then run `mise run check`.',
  );
}

main();
