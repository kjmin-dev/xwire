// Conflict-free changelog fragments under changes/, one file per pull request.
//
//   node ./scripts/changelog.ts check              validate fragments, CHANGELOG.md, and version parity
//   node ./scripts/changelog.ts notes              print sorted release notes for the next version
//   node ./scripts/changelog.ts release [version]  promote fragments into CHANGELOG.md and delete them
//
// Modeled after the fragment workflow in `xds`: pull requests never edit `CHANGELOG.md` directly
// (eliminating merge conflicts on `## Unreleased`). Instead each PR adds `changes/<slug>.md`,
// and `npm run release:changelog` assembles them deterministically by topic right before tagging.

import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { WORKSPACE_PACKAGES } from './packages.ts';

/** Directory holding unreleased changelog fragments relative to repo root. */
export const CHANGES_DIR = 'changes';

/** Guide file inside CHANGES_DIR that is not itself a changelog fragment. */
const GUIDE_FILE = 'README.md';

export interface ChangelogEntry {
  /** Bold topic heading at the start of the entry (e.g. `Core`, `Rust`, `Release`). */
  topic: string;
  /** Full entry markdown from `- ` onward, without a trailing newline. */
  text: string;
  /** Source fragment filename inside `changes/` for deterministic tie-breaking and diagnostics. */
  file: string;
}

export class FragmentError extends Error {}

const FRAGMENT_NAME_RE = /^[a-z0-9][a-z0-9-]*\.md$/;
const ENTRY_START_RE = /^- \*\*([^*]+)\*\* — \S/;
const CONTINUATION_RE = /^ {2,}\S/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const CARGO_WORKSPACE_VERSION_RE = /\[workspace\.package\][\s\S]*?^version\s*=\s*"([^"]+)"/m;

/** Parses one fragment file into one or more changelog entries. */
export function parseFragment(file: string, content: string): ChangelogEntry[] {
  if (!FRAGMENT_NAME_RE.test(file)) {
    throw new FragmentError(
      `${CHANGES_DIR}/${file}: name a fragment using lowercase letters, digits, and dashes ending in .md`,
    );
  }
  const normalized = content.replaceAll('\r\n', '\n');
  if (normalized.trim() === '') {
    throw new FragmentError(`${CHANGES_DIR}/${file}: fragment has no entry`);
  }
  const entries: ChangelogEntry[] = [];
  const lines = normalized.replace(/\n+$/, '').split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const where = `${CHANGES_DIR}/${file}:${index + 1}`;
    const match = ENTRY_START_RE.exec(line);
    const topic = match?.[1];
    const last = entries.at(-1);
    if (topic !== undefined) {
      entries.push({ topic: topic.trim(), text: line.trimEnd(), file });
    } else if (CONTINUATION_RE.test(line) && last !== undefined) {
      last.text += `\n${line.trimEnd()}`;
    } else if (line.trim() === '') {
      // Blank lines would split the rendered markdown list once fragments are joined.
      throw new FragmentError(`${where}: an entry must not contain or be separated by blank lines`);
    } else {
      throw new FragmentError(
        `${where}: entries must start with \`- **Topic** — \` and indent any continuation lines`,
      );
    }
  }
  return entries;
}

/** Deterministic order independent of git history: topic (en, case-insensitive), file, then order. */
export function sortEntries(entries: readonly ChangelogEntry[]): ChangelogEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .toSorted(
      (a, b) =>
        a.entry.topic.localeCompare(b.entry.topic, 'en', { sensitivity: 'base' }) ||
        a.entry.file.localeCompare(b.entry.file, 'en') ||
        a.index - b.index,
    )
    .map(({ entry }) => entry);
}

/** Formats all unreleased entries as a single sorted markdown list. */
export function formatNotes(entries: readonly ChangelogEntry[]): string {
  return sortEntries(entries)
    .map((entry) => `${entry.text}\n`)
    .join('');
}

/** Inserts a new `## <version>` section above prior releases in CHANGELOG.md. */
export function releaseChangelog(
  changelog: string,
  version: string,
  entries: readonly ChangelogEntry[],
): string {
  if (!SEMVER_RE.test(version)) {
    throw new FragmentError(`${version} is not a valid semantic version`);
  }
  if (entries.length === 0) {
    throw new FragmentError(`${CHANGES_DIR}/ has no entries to release`);
  }
  const normalized = changelog.replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  if (lines.includes(`## ${version}`)) {
    throw new FragmentError(`CHANGELOG.md already has a section for ${version}`);
  }
  const section = `## ${version}\n\n${formatNotes(entries)}`;
  const firstHeading = lines.findIndex((line) => line.startsWith('## '));
  if (firstHeading === -1) {
    return `${normalized.replace(/\n*$/, '\n\n')}${section}`;
  }
  return [
    ...lines.slice(0, firstHeading),
    ...section.split('\n'),
    ...lines.slice(firstHeading),
  ].join('\n');
}

/** Loads and validates every fragment file under `changes/`. */
export async function loadEntries(root: string): Promise<ChangelogEntry[]> {
  const dir = path.join(root, CHANGES_DIR);
  const files = (await readdir(dir)).filter((file) => file !== GUIDE_FILE).toSorted();
  const contents = await Promise.all(files.map((file) => readFile(path.join(dir, file), 'utf8')));
  const entries: ChangelogEntry[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const content = contents[i];
    if (file !== undefined && content !== undefined) {
      entries.push(...parseFragment(file, content));
    }
  }
  return entries;
}

/** Checks that CHANGELOG.md has no forbidden `## Unreleased` section. */
export function checkChangelog(changelog: string): string[] {
  const lines = changelog.replaceAll('\r\n', '\n').split('\n');
  return lines.some((line) => /^##\s+unreleased\b/i.test(line.trim()))
    ? [`CHANGELOG.md must not contain "## Unreleased": add fragments in ${CHANGES_DIR}/ instead`]
    : [];
}

/** Reads and asserts matching versions across all workspace package manifests and `crates/Cargo.toml`. */
export async function readWorkspaceVersion(root: string): Promise<string> {
  const pkgPaths = WORKSPACE_PACKAGES.map((pkg) => ({
    name: pkg.name,
    isCore: pkg.isCore,
    rel: path.join('packages', pkg.dirName, 'package.json'),
    abs: path.join(root, 'packages', pkg.dirName, 'package.json'),
  }));
  const [cargoRaw, ...pkgRaws] = await Promise.all([
    readFile(path.join(root, 'crates', 'Cargo.toml'), 'utf8'),
    ...pkgPaths.map((p) => readFile(p.abs, 'utf8')),
  ]);
  const cargoMatch = CARGO_WORKSPACE_VERSION_RE.exec(cargoRaw.replaceAll('\r\n', '\n'));
  const cargoVersion = cargoMatch?.[1];
  if (cargoVersion === undefined || !SEMVER_RE.test(cargoVersion)) {
    throw new FragmentError('crates/Cargo.toml is missing a valid [workspace.package] version');
  }

  let version: string | undefined;
  for (let i = 0; i < pkgPaths.length; i++) {
    const meta = pkgPaths[i]!;
    const parsed = JSON.parse(pkgRaws[i]!) as {
      version?: unknown;
      peerDependencies?: Record<string, unknown>;
    };
    if (typeof parsed.version !== 'string' || !SEMVER_RE.test(parsed.version)) {
      throw new FragmentError(`${meta.rel} has an invalid version: ${String(parsed.version)}`);
    }
    if (version === undefined) {
      version = parsed.version;
    } else if (parsed.version !== version) {
      throw new FragmentError(
        `Version mismatch: ${pkgPaths[0]!.rel} has ${version}, but ${meta.rel} has ${parsed.version}`,
      );
    }
    if (!meta.isCore) {
      const expectedPeer = `^${version}`;
      const actualPeer = parsed.peerDependencies?.['@xwire/core'];
      if (actualPeer !== expectedPeer) {
        throw new FragmentError(
          `Peer range mismatch: ${meta.rel} declares "@xwire/core": ${String(actualPeer)}, expected "${expectedPeer}"`,
        );
      }
    }
  }

  if (version === undefined || version !== cargoVersion) {
    throw new FragmentError(
      `Version mismatch: workspace packages have ${String(version)}, but crates/Cargo.toml has ${cargoVersion}`,
    );
  }
  return version;
}

async function main(): Promise<number> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { positionals } = parseArgs({ allowPositionals: true });
  const [command, explicitVersion] = positionals;
  const changelogPath = path.join(root, 'CHANGELOG.md');
  try {
    const [entries, changelog, workspaceVersion] = await Promise.all([
      loadEntries(root),
      readFile(changelogPath, 'utf8'),
      readWorkspaceVersion(root),
    ]);
    switch (command) {
      case 'check': {
        const problems = checkChangelog(changelog);
        for (const problem of problems) console.error(problem);
        if (problems.length > 0) return 1;
        console.log(
          `changelog: ${entries.length} pending entr${entries.length === 1 ? 'y' : 'ies'} (workspace version ${workspaceVersion})`,
        );
        return 0;
      }
      case 'notes':
        process.stdout.write(formatNotes(entries));
        return 0;
      case 'release': {
        const target = explicitVersion ?? workspaceVersion;
        await writeFile(changelogPath, releaseChangelog(changelog, target, entries), 'utf8');
        const files = [...new Set(entries.map((entry) => entry.file))];
        await Promise.all(files.map((file) => rm(path.join(root, CHANGES_DIR, file))));
        console.log(
          `CHANGELOG.md: promoted ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} under ${target} from ${files.length} fragment file(s)`,
        );
        return 0;
      }
      default:
        console.error('usage: changelog.ts check | notes | release [version]');
        return 2;
    }
  } catch (error) {
    if (!(error instanceof FragmentError)) throw error;
    console.error(error.message);
    return 1;
  }
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  pathToFileURL(path.resolve(invokedPath)).href === import.meta.url
) {
  process.exitCode = await main();
}
