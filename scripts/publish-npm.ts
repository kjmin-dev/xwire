// Publishes `@xwire/core` to npm using OIDC Trusted Publishing first (zero long-lived secrets),
// falling back to `NPM_TOKEN` only when Trusted Publishing is not yet linked on npmjs.com.
//
//   node ./scripts/publish-npm.ts <tarball-path> [--dry-run]
//
// With `--dry-run`, this script verifies the OIDC token exchange against npm (or verifies the
// `NPM_TOKEN` fallback), checks whether the target version is already published, and runs
// `npm publish --dry-run` when the version is new. Raw tokens are never written to disk.

import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://registry.npmjs.org/';
const IS_WIN = process.platform === 'win32';
const NPM_BIN = IS_WIN ? 'npm.cmd' : 'npm';

interface PackageInfo {
  name: string;
  version: string;
}

type OidcResult = { token: string } | { refused: string };

function warn(message: string): void {
  console.log(process.env.GITHUB_ACTIONS ? `::warning::${message}` : `Warning: ${message}`);
}

function readPackageInfo(): PackageInfo {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
    name?: unknown;
    version?: unknown;
  };
  if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
    throw new Error('package.json is missing valid string name/version fields.');
  }
  return { name: pkg.name, version: pkg.version };
}

async function fetchGitHubOidcToken(): Promise<OidcResult> {
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    return {
      refused: process.env.GITHUB_ACTIONS
        ? 'job lacks `id-token: write` permission'
        : 'not running inside GitHub Actions',
    };
  }
  const url = new URL(requestUrl);
  url.searchParams.set('audience', 'npm:registry.npmjs.org');
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${requestToken}`,
    },
  });
  if (!response.ok) {
    return { refused: `GitHub OIDC token request failed (${response.status})` };
  }
  const data = (await response.json()) as { value?: unknown };
  if (typeof data.value !== 'string' || data.value.length === 0) {
    return { refused: 'GitHub OIDC response did not contain a token value' };
  }
  return { token: data.value };
}

async function exchangeNpmOidcToken(packageName: string): Promise<OidcResult> {
  const idToken = await fetchGitHubOidcToken();
  if ('refused' in idToken) return idToken;

  const encodedName = packageName.replace('/', '%2F');
  const response = await fetch(`${REGISTRY}-/npm/v1/oidc/token/exchange/package/${encodedName}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken.token}`,
    },
  });
  if (response.ok) {
    const payload = (await response.json()) as { token?: unknown };
    if (typeof payload.token === 'string' && payload.token.length > 0) {
      return { token: payload.token };
    }
    return { refused: 'npm OIDC exchange returned an empty token' };
  }
  const detail = (await response.text()).trim();
  return {
    refused: `npm refused OIDC exchange (${response.status}${detail ? `: ${detail}` : ''})`,
  };
}

function runNpm(
  args: string[],
  workDir: string,
  userConfigPath: string,
  token: string | undefined,
  inheritOutput: boolean,
): SpawnSyncReturns<string> {
  const result = spawnSync(NPM_BIN, [...args, '--registry', REGISTRY], {
    cwd: workDir,
    shell: IS_WIN,
    encoding: 'utf8',
    stdio: inheritOutput ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NPM_CONFIG_USERCONFIG: userConfigPath,
      XWIRE_NPM_AUTH: token ?? '',
    },
  });
  if (result.error) throw result.error;
  return result;
}

function isVersionPublished(pkg: PackageInfo, workDir: string, anonymousNpmrc: string): boolean {
  const res = runNpm(
    ['view', `${pkg.name}@${pkg.version}`, 'version'],
    workDir,
    anonymousNpmrc,
    undefined,
    false,
  );
  if (res.status === 0) {
    return res.stdout.trim() === pkg.version;
  }
  if (/\bE404\b/.test(res.stderr)) {
    return false;
  }
  throw new Error(`npm view failed for ${pkg.name}@${pkg.version}:\n${res.stderr.trim()}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const dryRun = values['dry-run'];
  const tarballArg = positionals[0];
  if (!tarballArg || positionals.length !== 1) {
    throw new Error('Usage: node ./scripts/publish-npm.ts <tarball-path> [--dry-run]');
  }

  const tarballPath = path.resolve(tarballArg);
  if (!fs.existsSync(tarballPath)) {
    throw new Error(`Tarball not found at ${tarballPath}`);
  }

  const pkg = readPackageInfo();
  const distTag = pkg.version.includes('-') ? 'next' : 'latest';
  const fallbackToken = process.env.NPM_TOKEN || process.env.NODE_AUTH_TOKEN || undefined;

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xwire-npm-publish-'));
  try {
    const anonymousNpmrc = path.join(workDir, 'anonymous.npmrc');
    const authenticatedNpmrc = path.join(workDir, 'authenticated.npmrc');
    fs.writeFileSync(anonymousNpmrc, `registry=${REGISTRY}\n`, 'utf8');
    fs.writeFileSync(
      authenticatedNpmrc,
      `registry=${REGISTRY}\n//registry.npmjs.org/:_authToken=\${XWIRE_NPM_AUTH}\n`,
      'utf8',
    );

    // Always test OIDC Trusted Publishing first so dry-run rehearsals verify OIDC readiness
    // even when the current version is already published on npm.
    const oidc = await exchangeNpmOidcToken(pkg.name);
    let authToken: string | undefined;
    let useProvenance = false;

    if ('token' in oidc) {
      console.log(`npm OIDC Trusted Publishing active for ${pkg.name} (ephemeral token issued).`);
      authToken = oidc.token;
      useProvenance = true;
    } else if (fallbackToken) {
      const whoami = runNpm(['whoami'], workDir, authenticatedNpmrc, fallbackToken, false);
      if (whoami.status !== 0) {
        throw new Error(
          `npm OIDC unavailable (${oidc.refused}) and NPM_TOKEN authentication failed:\n${whoami.stderr.trim()}`,
        );
      }
      warn(
        `${pkg.name} is falling back to NPM_TOKEN (${whoami.stdout.trim()}) because OIDC Trusted Publishing is not active yet (${oidc.refused}). Configure Trusted Publisher at https://www.npmjs.com/package/${pkg.name}/access (kjmin-dev/xwire, release.yml).`,
      );
      authToken = fallbackToken;
      useProvenance = Boolean(process.env.GITHUB_ACTIONS);
    } else if (dryRun) {
      warn(
        `[dry-run] npm OIDC Trusted Publishing not active (${oidc.refused}) and NPM_TOKEN is unset; live publish would fail until Trusted Publisher is linked.`,
      );
    } else {
      throw new Error(
        `Cannot publish ${pkg.name}: OIDC Trusted Publishing failed (${oidc.refused}) and NPM_TOKEN is not set. Configure Trusted Publisher at https://www.npmjs.com/package/${pkg.name}/access.`,
      );
    }

    if (isVersionPublished(pkg, workDir, anonymousNpmrc)) {
      console.log(`${pkg.name}@${pkg.version} is already published on npm; skipping publish.`);
      return;
    }

    const args = ['publish', tarballPath, '--access', 'public', '--tag', distTag];
    if (useProvenance) args.push('--provenance');
    if (dryRun) args.push('--dry-run');

    const npmrc = authToken ? authenticatedNpmrc : anonymousNpmrc;
    const publishRes = runNpm(args, workDir, npmrc, authToken, true);
    if (publishRes.status !== 0) {
      throw new Error(
        `npm publish ${dryRun ? '--dry-run ' : ''}failed for ${pkg.name}@${pkg.version}`,
      );
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
