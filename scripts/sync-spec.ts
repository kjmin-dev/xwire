// Synchronizes `spec/conformance.json` into the packaged Rust facade test directory
// (`rust/crates/zwire/tests/conformance.json`) and validates spec JSON files.
//
//   node ./scripts/sync-spec.ts          copy spec/conformance.json -> rust/crates/zwire/tests/conformance.json
//   node ./scripts/sync-spec.ts --check  verify files parse cleanly and have zero drift

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_SPEC = path.join(ROOT_DIR, 'spec', 'conformance.json');
const SCHEMA_PATH = path.join(ROOT_DIR, 'spec', 'wire.schema.json');
const PROTOCOL_DOC = path.join(ROOT_DIR, 'spec', 'protocol.md');
const RUST_COPY = path.join(ROOT_DIR, 'rust', 'crates', 'zwire', 'tests', 'conformance.json');

function normalizeLf(text: string): string {
  return text.replaceAll('\r\n', '\n');
}

function validateSpecFiles(): string {
  if (!fs.existsSync(PROTOCOL_DOC)) {
    throw new Error('Missing spec/protocol.md');
  }
  const schemaRaw = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const schema = JSON.parse(schemaRaw) as { $defs?: Record<string, unknown> };
  if (schema.$defs === undefined || schema.$defs.StatePatch === undefined) {
    throw new Error('spec/wire.schema.json is missing expected $defs.StatePatch definition');
  }

  const specRaw = fs.readFileSync(SOURCE_SPEC, 'utf8');
  const spec = JSON.parse(specRaw) as {
    version?: number;
    collectionTransaction?: { initial?: unknown[] };
    bridgeReplay?: { steps?: unknown[] };
    optimisticRebaseCases?: unknown[];
    stmDraftCases?: unknown[];
    collectionTopKCases?: unknown[];
    wireFixtures?: Record<string, string>;
    errorRecoveryDiamond?: { depth?: number; modulo?: number };
    differentialFuzz?: { seed?: number; steps?: number; expectedTraceHash?: string };
  };
  if (spec.version !== 4) {
    throw new Error(`Unexpected spec/conformance.json version: ${String(spec.version)}`);
  }
  if (
    !Array.isArray(spec.optimisticRebaseCases) ||
    !Array.isArray(spec.stmDraftCases) ||
    !Array.isArray(spec.collectionTopKCases) ||
    !Array.isArray(spec.collectionTransaction?.initial) ||
    !Array.isArray(spec.bridgeReplay?.steps) ||
    spec.wireFixtures === undefined ||
    spec.errorRecoveryDiamond?.depth === undefined ||
    spec.differentialFuzz?.steps === undefined ||
    typeof spec.differentialFuzz.expectedTraceHash !== 'string'
  ) {
    throw new Error('spec/conformance.json is missing required conformance sections');
  }
  for (const [key, json] of Object.entries(spec.wireFixtures)) {
    JSON.parse(json);
    if (typeof json !== 'string' || json.length === 0) {
      throw new Error(`spec/conformance.json wireFixtures.${key} must be a non-empty JSON string`);
    }
  }
  return specRaw;
}

function main(): void {
  const checkOnly = process.argv.includes('--check');
  const specRaw = validateSpecFiles();

  if (checkOnly) {
    if (!fs.existsSync(RUST_COPY)) {
      throw new Error(
        `Missing packaged Rust conformance copy at ${path.relative(ROOT_DIR, RUST_COPY)}. Run 'node ./scripts/sync-spec.ts'.`,
      );
    }
    const rustRaw = fs.readFileSync(RUST_COPY, 'utf8');
    if (normalizeLf(specRaw) !== normalizeLf(rustRaw)) {
      throw new Error(
        'rust/crates/zwire/tests/conformance.json drifted from spec/conformance.json. Run "node ./scripts/sync-spec.ts".',
      );
    }
    console.log(
      'spec check passed: protocol.md, wire.schema.json, conformance.json, and Rust copy are in sync.',
    );
    return;
  }

  fs.mkdirSync(path.dirname(RUST_COPY), { recursive: true });
  fs.writeFileSync(RUST_COPY, normalizeLf(specRaw), 'utf8');
  console.log('Synchronized spec/conformance.json -> rust/crates/zwire/tests/conformance.json');
}

main();
