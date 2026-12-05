import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TS_ROOT_DIR: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT_DIR: string = path.resolve(TS_ROOT_DIR, '..');

export interface WorkspacePackage {
  readonly dirName: string;
  readonly relDir: string;
  readonly name: string;
  readonly dir: string;
  readonly distDir: string;
  readonly manifestPath: string;
  readonly buildConfigPath: string;
  readonly isCore: boolean;
}

/**
 * Workspace packages in topological build and publish order: `@zwire/core` first, followed by
 * the framework adapter packages that depend on it as a peer.
 */
const PACKAGE_DEFS = [
  { dirName: 'core', relDir: 'packages/core', name: '@zwire/core', isCore: true },
  { dirName: 'react', relDir: 'packages/adapters/react', name: '@zwire/react', isCore: false },
  { dirName: 'vue', relDir: 'packages/adapters/vue', name: '@zwire/vue', isCore: false },
  { dirName: 'solid', relDir: 'packages/adapters/solid', name: '@zwire/solid', isCore: false },
  { dirName: 'svelte', relDir: 'packages/adapters/svelte', name: '@zwire/svelte', isCore: false },
] as const;

export const WORKSPACE_PACKAGES: readonly WorkspacePackage[] = PACKAGE_DEFS.map((def) => {
  const dir = path.join(TS_ROOT_DIR, def.relDir);
  return {
    dirName: def.dirName,
    relDir: def.relDir,
    name: def.name,
    isCore: def.isCore,
    dir,
    distDir: path.join(dir, 'dist'),
    manifestPath: path.join(dir, 'package.json'),
    buildConfigPath: path.join(dir, 'tsconfig.build.json'),
  };
});

export function tarballFileName(pkgName: string, version: string): string {
  const slug = pkgName.replace(/^@/, '').replace('/', '-');
  return `${slug}-${version}.tgz`;
}
