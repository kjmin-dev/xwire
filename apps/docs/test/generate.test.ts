import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const docsDir = join(import.meta.dirname, "..");
const repoRoot = join(docsDir, "../..");

test("generate.ts copies spec/v3 JSON artifacts matching spec/", async () => {
  const srcSchema = await readFile(join(repoRoot, "spec/wire.schema.json"), "utf8");
  const pubSchema = await readFile(join(docsDir, "public/spec/v3/wire.schema.json"), "utf8");
  assert.equal(pubSchema, srcSchema);
  assert.doesNotThrow(() => JSON.parse(pubSchema));

  const srcConf = await readFile(join(repoRoot, "spec/conformance.json"), "utf8");
  const pubConf = await readFile(join(docsDir, "public/spec/v3/conformance.json"), "utf8");
  assert.equal(pubConf, srcConf);
  const parsed = JSON.parse(pubConf) as { version?: number };
  assert.equal(typeof parsed.version, "number");
});

test("generate.ts emits expected split API reference and Korean ADR-001", () => {
  for (const rel of [
    "src/content/docs/why-zwire.md",
    "src/content/docs/guides/optimistic-tx.md",
    "src/content/docs/guides/collections.md",
    "src/content/docs/typescript/core.mdx",
    "src/content/docs/typescript/react.mdx",
    "src/content/docs/rust/overview.md",
    "src/content/docs/protocol/specification.md",
    "src/content/docs/reference/ts-core.md",
    "src/content/docs/reference/ts-extensions.md",
    "src/content/docs/reference/ts-adapters.md",
    "src/content/docs/reference/rust.md",
    "src/content/docs/reference/conformance.md",
    "src/content/docs/architecture/overview.md",
    "src/content/docs/architecture/benchmarks.md",
    "src/content/docs/ko/architecture/adr-001.md",
  ]) {
    assert.ok(existsSync(join(docsDir, rel)), `Expected generated page: ${rel}`);
  }
});
