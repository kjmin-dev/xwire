// Keeps Rust Cargo.toml snippets in generated documentation aligned with the latest released
// version in `CHANGELOG.md` (falling back to the current workspace version).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readWorkspaceVersion } from "../../../scripts/changelog.ts";

const RELEASE_HEADING_RE = /^## (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/m;
const TOML_FENCE_RE = /(```toml\n)([\s\S]*?)(\n```)/g;

/** Extracts the topmost released semantic version heading (`## X.Y.Z`) from `CHANGELOG.md`. */
export function parseLatestReleasedVersion(changelog: string): string | undefined {
  const match = RELEASE_HEADING_RE.exec(changelog.replaceAll("\r\n", "\n"));
  return match?.[1];
}

/** Reads the latest released version from `CHANGELOG.md`, falling back to workspace manifests. */
export async function latestReleasedVersion(repoRoot: string): Promise<string> {
  try {
    const raw = await readFile(join(repoRoot, "CHANGELOG.md"), "utf8");
    const released = parseLatestReleasedVersion(raw);
    if (released !== undefined) return released;
  } catch {
    // Fall back to workspace version if CHANGELOG.md is unavailable.
  }
  return readWorkspaceVersion(repoRoot);
}

/** Rewrites `zwire*` Cargo dependency version strings inside ```toml blocks to `version`. */
export function syncCargoVersions(markdown: string, version: string): string {
  return markdown.replace(
    TOML_FENCE_RE,
    (_full, open: string, block: string, close: string) => {
      const updated = block
        .replace(/^(\s*zwire(?:-[a-z]+)?\s*=\s*")[^"]+(")/gm, `$1${version}$2`)
        .replace(
          /^(\s*zwire(?:-[a-z]+)?\s*=\s*\{[^}]*\bversion\s*=\s*")[^"]+(")/gm,
          `$1${version}$2`,
        );
      return `${open}${updated}${close}`;
    },
  );
}
