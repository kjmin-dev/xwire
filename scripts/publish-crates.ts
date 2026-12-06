// Publishes the `zwire*` workspace crates to crates.io in strict dependency order,
// authenticating exclusively through OIDC Trusted Publishing (`CRATES_OIDC_TOKEN` from
// `rust-lang/crates-io-auth-action`); there is no static `CARGO_REGISTRY_TOKEN` fallback.
//
//   node ./scripts/publish-crates.ts [--dry-run]
//
// Topological publish order:
//   1. zwire-derive
//   2. zwire-core
//   3. zwire-collections
//   4. zwire-tx          (depends on zwire-core)
//   5. zwire-protocol    (depends on zwire-core and optionally zwire-derive)
//   6. zwire             (facade)
//   7. zwire-wasm        (optional bridge, depends on zwire)
//   8. zwire-serde       (optional bridge, depends on zwire-protocol)
//
// Already-published versions are detected via the crates.io sparse index and skipped so a rerun
// after a partial failure resumes cleanly.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readWorkspaceVersion } from './changelog.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUST_DIR = path.join(ROOT_DIR, 'rust');
const USER_AGENT = 'zwire-release (https://github.com/kjmin-dev/zwire)';

const CRATES_IN_ORDER = [
  'zwire-derive',
  'zwire-core',
  'zwire-collections',
  'zwire-tx',
  'zwire-protocol',
  'zwire',
  'zwire-wasm',
  'zwire-serde',
] as const;

function sparseIndexUrl(crateName: string): string {
  const lower = crateName.toLowerCase();
  if (lower.length === 1) return `https://index.crates.io/1/${lower}`;
  if (lower.length === 2) return `https://index.crates.io/2/${lower}`;
  if (lower.length === 3) return `https://index.crates.io/3/${lower.slice(0, 1)}/${lower}`;
  return `https://index.crates.io/${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

async function isPublished(crateName: string, version: string): Promise<boolean> {
  const response = await fetch(sparseIndexUrl(crateName), {
    headers: { 'User-Agent': USER_AGENT },
  });
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error(`crates.io sparse index lookup failed for ${crateName} (${response.status})`);
  }
  const body = await response.text();
  return body
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .some((line) => (JSON.parse(line) as { vers?: string }).vers === version);
}

async function waitForIndex(crateName: string, version: string): Promise<void> {
  const maxAttempts = 24;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // oxlint-disable-next-line no-await-in-loop -- sequential polling with backoff against crates.io sparse index
    if (await isPublished(crateName, version)) {
      console.log(`crates.io index now serves ${crateName}@${version}.`);
      return;
    }
    console.log(
      `Waiting for ${crateName}@${version} to appear in crates.io index (${attempt}/${maxAttempts})...`,
    );
    // oxlint-disable-next-line no-await-in-loop -- sequential polling backoff
    await delay(5_000);
  }
  throw new Error(`Timed out waiting for ${crateName}@${version} on index.crates.io`);
}

function runCargo(args: string[], envOverrides?: Record<string, string>): void {
  execFileSync('cargo', args, {
    cwd: RUST_DIR,
    stdio: 'inherit',
    env: { ...process.env, ...envOverrides },
  });
}

function verifyOfflineWorkspacePackaging(): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zwire-crates-dry-run-'));
  try {
    const cargoHome = path.join(tmpDir, 'cargo-home');
    const targetDir = path.join(tmpDir, 'target');
    fs.mkdirSync(cargoHome, { recursive: true });
    runCargo(['package', '--offline', '--workspace'], {
      CARGO_HOME: cargoHome,
      CARGO_TARGET_DIR: targetDir,
    });
    const packagesDir = path.join(targetDir, 'package');
    const facadeDir = fs
      .readdirSync(packagesDir)
      .find((name) => /^zwire-\d/.test(name) && !name.endsWith('.crate'));
    if (facadeDir === undefined) {
      throw new Error(`Packaged zwire facade directory not found in ${packagesDir}`);
    }
    const manifestPath = path.join(packagesDir, facadeDir, 'Cargo.toml');
    const localRegistry = path.join(packagesDir, 'tmp-registry').replaceAll('\\', '/');
    runCargo(
      [
        'test',
        '--locked',
        '--offline',
        '--all-features',
        '--manifest-path',
        manifestPath,
        '--config',
        'source.crates-io.replace-with="archives"',
        '--config',
        `source.archives.local-registry='${localRegistry}'`,
      ],
      {
        CARGO_HOME: cargoHome,
        CARGO_TARGET_DIR: targetDir,
      },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function warn(message: string): void {
  console.log(process.env.GITHUB_ACTIONS ? `::warning::${message}` : `Warning: ${message}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const dryRun = values['dry-run'];
  const version = await readWorkspaceVersion(ROOT_DIR);

  const oidcToken = process.env.CRATES_OIDC_TOKEN || undefined;
  delete process.env.CARGO_REGISTRY_TOKEN;

  if (oidcToken) {
    console.log('crates.io OIDC Trusted Publishing active (ephemeral token issued).');
  } else if (dryRun && !process.env.GITHUB_ACTIONS) {
    warn(
      '[dry-run] crates.io OIDC Trusted Publishing unavailable locally (CRATES_OIDC_TOKEN unset); live publishes only run from GitHub Actions.',
    );
  } else {
    throw new Error(
      'Cannot publish to crates.io: OIDC Trusted Publishing did not issue a token (CRATES_OIDC_TOKEN unset). Check Trusted Publishing (kjmin-dev/zwire, release.yml) on all zwire* crates.',
    );
  }

  console.log(
    `Preparing crates.io ${dryRun ? 'dry-run rehearsal' : 'publish'} for workspace version ${version}...`,
  );

  if (dryRun) {
    verifyOfflineWorkspacePackaging();
    const statuses = await Promise.all(
      CRATES_IN_ORDER.map(async (name) => ({
        name,
        published: await isPublished(name, version),
      })),
    );
    for (const { name, published } of statuses) {
      console.log(
        `  [dry-run] ${name}@${version}: ${published ? 'already on crates.io (would skip)' : 'ready to publish'}`,
      );
    }
    return;
  }

  const cargoAuthEnv = oidcToken ? { CARGO_REGISTRY_TOKEN: oidcToken } : undefined;
  for (const crateName of CRATES_IN_ORDER) {
    // oxlint-disable-next-line no-await-in-loop -- crates must publish strictly in dependency order
    if (await isPublished(crateName, version)) {
      console.log(`Skipping ${crateName}@${version}: already published on crates.io.`);
      continue;
    }
    console.log(`Publishing ${crateName}@${version}...`);
    const selector =
      crateName === 'zwire-wasm'
        ? ['--manifest-path', '../bridges/wasm/Cargo.toml']
        : crateName === 'zwire-serde'
          ? ['--manifest-path', '../bridges/serde/Cargo.toml']
          : ['--locked', '-p', crateName];
    runCargo(['publish', ...selector], cargoAuthEnv);
    // oxlint-disable-next-line no-await-in-loop -- wait for index before publishing dependent crates
    await waitForIndex(crateName, version);
  }
}

await main();
