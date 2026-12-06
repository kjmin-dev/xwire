// Package manager selector helpers for TypeScript install blocks (`npm`, `pnpm`, `yarn`, `bun`).
// Shared by `<InstallTabs />`, `scripts/generate.ts`, `scripts/plain-markdown.ts`, and unit tests.

export const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"] as const;
export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export function formatInstallCommands(packages: string): Record<PackageManager, string> {
  const clean = packages.trim();
  return {
    npm: `npm install ${clean}`,
    pnpm: `pnpm add ${clean}`,
    yarn: `yarn add ${clean}`,
    bun: `bun add ${clean}`,
  };
}

const NPM_INSTALL_FENCE = /^```(?:bash|sh|shell)\nnpm install ([^\n`;&|]+)\n```$/gm;

/**
 * Replaces single-line `npm install <packages>` fenced blocks with `<InstallTabs />` MDX tags
 * so repository READMEs remain plain Markdown on GitHub/npm while the docs site renders synced
 * `npm` / `pnpm` / `yarn` / `bun` tabs.
 */
export function replaceNpmInstallBlocks(markdown: string): { body: string; replaced: number } {
  let replaced = 0;
  const body = markdown.replace(NPM_INSTALL_FENCE, (_match, rawPackages: string) => {
    const packages = rawPackages.trim();
    if (!packages) return _match;
    replaced++;
    return `<InstallTabs packages=${JSON.stringify(packages)} />`;
  });
  return { body, replaced };
}

/** Plain-Markdown representation of `<InstallTabs />` for `/*.md` endpoints. */
export function installTabsMarkdown(packages: string): string {
  const cmds = formatInstallCommands(packages);
  return [
    "```sh",
    cmds.npm,
    `# or: ${cmds.pnpm} | ${cmds.yarn} | ${cmds.bun}`,
    "```",
  ].join("\n");
}
