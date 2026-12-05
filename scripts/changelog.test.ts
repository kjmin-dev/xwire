import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FragmentError,
  checkChangelog,
  formatNotes,
  loadEntries,
  parseFragment,
  readWorkspaceVersion,
  releaseChangelog,
} from './changelog.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assertRefused(file: string, content: string, pattern: RegExp): void {
  assert.throws(
    () => parseFragment(file, content),
    (error: unknown) => {
      assert.ok(error instanceof FragmentError);
      assert.match(error.message, pattern);
      return true;
    },
  );
}

await test('repo changes/ fragments, CHANGELOG.md, and manifest versions are valid', async () => {
  const [entries, changelog, version] = await Promise.all([
    loadEntries(ROOT_DIR),
    readFile(path.join(ROOT_DIR, 'CHANGELOG.md'), 'utf8'),
    readWorkspaceVersion(ROOT_DIR),
  ]);
  assert.ok(entries.length >= 0);
  assert.deepStrictEqual(checkChangelog(changelog), []);
  assert.match(version, /^\d+\.\d+\.\d+/);
});

await test('parseFragment accepts bold topic entries and indented continuation lines (LF & CRLF)', () => {
  const entries = parseFragment(
    'core-fix.md',
    '- **Core** — Isolate error reporters.\r\n  - Drains sibling effects.\r\n- **Rust** — SyncScope rollback.\r\n',
  );
  assert.deepStrictEqual(entries, [
    {
      topic: 'Core',
      text: '- **Core** — Isolate error reporters.\n  - Drains sibling effects.',
      file: 'core-fix.md',
    },
    {
      topic: 'Rust',
      text: '- **Rust** — SyncScope rollback.',
      file: 'core-fix.md',
    },
  ]);
});

await test('parseFragment rejects invalid names, empty files, blank lines, and malformed bullets', () => {
  assertRefused('Core.md', '- **Core** — Fix.\n', /lowercase/);
  assertRefused('core.txt', '- **Core** — Fix.\n', /ending in \.md/);
  assertRefused('core.md', '   \n', /no entry/);
  assertRefused('core.md', 'Core: fix.\n', /changes\/core\.md:1: entries must start/);
  assertRefused('core.md', '- **Core** — Fix.\n\n- **Rust** — Fix.\n', /core\.md:2: .*blank/);
  assertRefused('core.md', '- **Core** — Fix.\nunindented\n', /core\.md:2:/);
});

await test('formatNotes sorts deterministically by topic (case-insensitive), then file, then order', () => {
  const entries = [
    ...parseFragment('z-tx.md', '- **Transactions** — Rebase layers.\n'),
    ...parseFragment('b-rust.md', '- **Rust** — SyncScope recovery.\n'),
    ...parseFragment('a-core.md', '- **core** — Error isolation.\n'),
    ...parseFragment('a-rust.md', '- **Rust** — Watch rollback.\n'),
  ];
  assert.strictEqual(
    formatNotes(entries),
    [
      '- **core** — Error isolation.',
      '- **Rust** — Watch rollback.',
      '- **Rust** — SyncScope recovery.',
      '- **Transactions** — Rebase layers.',
      '',
    ].join('\n'),
  );
});

await test('releaseChangelog inserts above existing releases and rejects duplicates or invalid versions', () => {
  const entries = parseFragment('core.md', '- **Core** — New.\n');
  const initial = '# Changelog\n\n## 0.1.0\n\n- **Rust** — Init.\n';
  assert.strictEqual(
    releaseChangelog(initial, '0.2.0', entries),
    '# Changelog\n\n## 0.2.0\n\n- **Core** — New.\n\n## 0.1.0\n\n- **Rust** — Init.\n',
  );
  assert.strictEqual(
    releaseChangelog('# Changelog\n', '0.1.0-rc.1', entries),
    '# Changelog\n\n## 0.1.0-rc.1\n\n- **Core** — New.\n',
  );
  assert.throws(
    () => releaseChangelog(initial, '0.1.0', entries),
    /already has a section for 0\.1\.0/,
  );
  assert.throws(() => releaseChangelog(initial, 'v0.2.0', entries), /not a valid semantic version/);
  assert.throws(() => releaseChangelog(initial, '0.2.0', []), /no entries to release/);
});

await test('checkChangelog forbids an Unreleased section in CHANGELOG.md', () => {
  assert.strictEqual(
    checkChangelog('# Changelog\n\n## Unreleased\n\n- **Core** — Direct edit.\n').length,
    1,
  );
  assert.strictEqual(
    checkChangelog('# Changelog\n\n## 0.1.0\n\n- **Core** — Shipped.\n').length,
    0,
  );
});
