import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  latestReleasedVersion,
  parseLatestReleasedVersion,
  syncCargoVersions,
} from "../scripts/rust-versions.ts";

test("parseLatestReleasedVersion reads the topmost semver release heading", () => {
  const sample = "# Changelog\n\n## 0.5.0-rc.1\n\n- Note\n\n## 0.4.0\n\n- Old\n";
  assert.equal(parseLatestReleasedVersion(sample), "0.5.0-rc.1");
  assert.equal(parseLatestReleasedVersion("# Changelog\n\nNo releases yet.\n"), undefined);
});

test("latestReleasedVersion resolves the current released version from CHANGELOG.md", async () => {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const version = await latestReleasedVersion(repoRoot);
  assert.match(version, /^\d+\.\d+\.\d+/);
});

test("syncCargoVersions updates zwire* versions inside toml blocks without touching other code", () => {
  const input = [
    "```toml",
    'zwire = { version = "0.1", default-features = false, features = ["collections"] }',
    'zwire = "0.1"',
    'zwire-collections = { version = "0.2.3", default-features = false }',
    'serde = "1.0"',
    "```",
    "",
    "```rust",
    'let v = "0.1";',
    "```",
  ].join("\n");

  const out = syncCargoVersions(input, "0.4.0");
  assert.ok(out.includes('zwire = { version = "0.4.0", default-features = false, features = ["collections"] }'));
  assert.ok(out.includes('zwire = "0.4.0"'));
  assert.ok(out.includes('zwire-collections = { version = "0.4.0", default-features = false }'));
  assert.ok(out.includes('serde = "1.0"'));
  assert.ok(out.includes('let v = "0.1";'));
});
