import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface WorkspacePackage {
  readonly dirName: string;
  readonly name: string;
  readonly dir: string;
  readonly distDir: string;
  readonly manifestPath: string;
  readonly buildConfigPath: string;
  readonly isCore: boolean;
}

/**
 * Workspace packages in topological build and publish order: `@xwire/core` first, followed by
 * the framework adapter packages that depend on it as a peer.
 */
const PACKAGE_DEFS = [
  { dirName: 'core', name: '@xwire/core', isCore: true },
  { dirName: 'react', name: '@xwire/react', isCore: false },
  { dirName: 'vue', name: '@xwire/vue', isCore: false },
  { dirName: 'solid', name: '@xwire/solid', isCore: false },
  { dirName: 'svelte', name: '@xwire/svelte', isCore: false },
] as const;

export const WORKSPACE_PACKAGES: readonly WorkspacePackage[] = PACKAGE_DEFS.map((def) => {
  const dir = path.join(ROOT_DIR, 'packages', def.dirName);
  return {
    dirName: def.dirName,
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
