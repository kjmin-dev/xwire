import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PKG_PATH = path.join(ROOT_DIR, 'package.json');

const RELATIVE_SPECIFIER_RE = /(?:\b(?:from|import)\s+|\bimport\s*\(\s*)(['"])(\.\.?\/[^'"]+)\1/g;
const TS_SPECIFIER_RE = /(?<!\.d)\.(m|c)?tsx?$/;

interface ExportTarget {
  types?: string;
  default?: string;
}

interface PackageManifest {
  name: string;
  type?: string;
  sideEffects?: boolean;
  files?: string[];
  engines?: Record<string, string>;
  exports: Record<string, string | ExportTarget>;
}

interface SourceMapV3 {
  version: number;
  sources: string[];
  sourcesContent?: unknown[];
}

function walkFiles(dir: string, out: string[]): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
}

function extractRelativeSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const match of source.matchAll(RELATIVE_SPECIFIER_RE)) {
    const spec = match[2];
    if (spec !== undefined) specs.push(spec);
  }
  return specs;
}

function verifyManifestAndExportPaths(pkg: PackageManifest): void {
  assert.strictEqual(pkg.name, '@xwire/core');
  assert.strictEqual(pkg.type, 'module');
  assert.strictEqual(pkg.sideEffects, false);
  assert.ok(pkg.files?.includes('dist'), 'package.json files must include dist');

  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (typeof target === 'string') {
      const resolved = path.resolve(ROOT_DIR, target);
      assert.ok(fs.existsSync(resolved), `Missing export target for "${subpath}": ${target}`);
      continue;
    }
    assert.ok(target.types, `Missing "types" condition for export "${subpath}"`);
    assert.ok(target.default, `Missing "default" condition for export "${subpath}"`);
    const typesPath = path.resolve(ROOT_DIR, target.types);
    const defaultPath = path.resolve(ROOT_DIR, target.default);
    assert.ok(fs.existsSync(typesPath), `Missing types file for "${subpath}": ${target.types}`);
    assert.ok(fs.existsSync(defaultPath), `Missing JS file for "${subpath}": ${target.default}`);
  }
}

function verifyDistFilesAndSourceMaps(): void {
  assert.ok(fs.existsSync(DIST_DIR), 'dist/ directory does not exist (run npm run build first)');
  const files: string[] = [];
  walkFiles(DIST_DIR, files);
  assert.ok(files.length > 0, 'dist/ directory is empty');

  const dtsFiles: string[] = [];
  const jsFiles: string[] = [];
  const mapFiles: string[] = [];

  for (const filePath of files) {
    const rel = path.relative(ROOT_DIR, filePath);
    assert.strictEqual(
      filePath.endsWith('.d.ts.map'),
      false,
      `Unexpected declaration map referencing unshipped src/: ${rel}`,
    );
    if (filePath.endsWith('.d.ts')) dtsFiles.push(filePath);
    else if (filePath.endsWith('.js')) jsFiles.push(filePath);
    else if (filePath.endsWith('.js.map')) mapFiles.push(filePath);
  }

  assert.ok(dtsFiles.length > 0, 'No .d.ts files found in dist/');
  assert.ok(jsFiles.length > 0, 'No .js files found in dist/');
  assert.strictEqual(
    mapFiles.length,
    jsFiles.length,
    'Every emitted .js file must have a matching .js.map file',
  );

  for (const dtsPath of dtsFiles) {
    const rel = path.relative(ROOT_DIR, dtsPath);
    const content = fs.readFileSync(dtsPath, 'utf8');
    const dir = path.dirname(dtsPath);
    for (const spec of extractRelativeSpecifiers(content)) {
      assert.strictEqual(
        TS_SPECIFIER_RE.test(spec),
        false,
        `Declaration file ${rel} contains raw TypeScript specifier "${spec}"`,
      );
      if (spec.endsWith('.js') || spec.endsWith('.mjs') || spec.endsWith('.cjs')) {
        const dtsTarget = path.resolve(dir, spec.replace(/\.(m|c)?js$/, '.d.$1ts'));
        assert.ok(
          fs.existsSync(dtsTarget),
          `Declaration file ${rel} references missing target "${spec}" (expected ${path.relative(ROOT_DIR, dtsTarget)})`,
        );
      }
    }
  }

  for (const jsPath of jsFiles) {
    const rel = path.relative(ROOT_DIR, jsPath);
    const content = fs.readFileSync(jsPath, 'utf8');
    const dir = path.dirname(jsPath);
    const baseName = path.basename(jsPath);
    assert.ok(
      content.includes(`//# sourceMappingURL=${baseName}.map`),
      `JS file ${rel} missing sourceMappingURL comment`,
    );
    for (const spec of extractRelativeSpecifiers(content)) {
      assert.strictEqual(
        TS_SPECIFIER_RE.test(spec),
        false,
        `JS file ${rel} contains raw TypeScript specifier "${spec}"`,
      );
      const target = path.resolve(dir, spec);
      assert.ok(fs.existsSync(target), `JS file ${rel} references missing target "${spec}"`);
    }
  }

  for (const mapPath of mapFiles) {
    const rel = path.relative(ROOT_DIR, mapPath);
    const parsed = JSON.parse(fs.readFileSync(mapPath, 'utf8')) as SourceMapV3;
    assert.strictEqual(parsed.version, 3, `Invalid sourcemap version in ${rel}`);
    assert.ok(
      Array.isArray(parsed.sources) && parsed.sources.length > 0,
      `Sourcemap ${rel} has no sources`,
    );
    assert.ok(
      Array.isArray(parsed.sourcesContent) &&
        parsed.sourcesContent.length === parsed.sources.length,
      `Sourcemap ${rel} must embed sourcesContent (inlineSources: true)`,
    );
    for (const entry of parsed.sourcesContent) {
      assert.ok(
        typeof entry === 'string' && entry.length > 0,
        `Sourcemap ${rel} contains empty sourcesContent entry`,
      );
    }
  }
}

async function loadBuiltModule(rel: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(path.join(DIST_DIR, rel)).href)) as Record<string, unknown>;
}

async function verifyRuntimeExports(): Promise<void> {
  const core = await loadBuiltModule('index.js');
  const ssr = await loadBuiltModule('ssr/index.js');
  const tx = await loadBuiltModule('transactions/index.js');
  const optics = await loadBuiltModule('optics/index.js');
  const obj = await loadBuiltModule('object/index.js');
  const compat = await loadBuiltModule('compat/index.js');
  const protocol = await loadBuiltModule('protocol/index.js');
  const collections = await loadBuiltModule('collections/index.js');
  const react = await loadBuiltModule('react/index.js');

  const expectedExports: [string, Record<string, unknown>, string[]][] = [
    [
      '@xwire/core',
      core,
      [
        'atom',
        'batch',
        'computed',
        'createScope',
        'defaultScope',
        'onUnwatched',
        'onWatched',
        'subscribe',
        'untracked',
      ],
    ],
    ['@xwire/core/ssr', ssr, ['dehydrate', 'hydratable', 'hydrate']],
    [
      '@xwire/core/transactions',
      tx,
      ['StmConflictError', 'createDraft', 'createOptimisticLayer', 'runOptimistic'],
    ],
    ['@xwire/core/optics', optics, ['createAtomMap', 'focus']],
    ['@xwire/core/object', obj, ['createObjectStore']],
    ['@xwire/core/compat', compat, ['createDeepStore']],
    [
      '@xwire/core/protocol',
      protocol,
      ['attachInspector', 'createSyncBridge', 'fromExternalSource'],
    ],
    ['@xwire/core/collections', collections, ['createCollection']],
    [
      '@xwire/core/react',
      react,
      [
        'ScopeProvider',
        'SelectorStabilizer',
        'useAtomValue',
        'useDeferredAtomValue',
        'useDeferredSignal',
        'useSelector',
        'useSignal',
        'useStoreScope',
      ],
    ],
  ];

  for (const [pkgName, mod, names] of expectedExports) {
    for (const exportName of names) {
      assert.ok(
        exportName in mod && mod[exportName] !== undefined,
        `Built module ${pkgName} is missing export "${exportName}"`,
      );
    }
  }

  // Quick end-to-end runtime smoke test using built ESM modules
  const createScope = core.createScope as () => {
    atom<T>(v: T): { get(): T; set(v: T): void };
    computed<T>(fn: () => T): { get(): T };
  };
  const scope = createScope();
  const count = scope.atom(2);
  const doubled = scope.computed(() => count.get() * 2);
  assert.strictEqual(doubled.get(), 4);
  count.set(5);
  assert.strictEqual(doubled.get(), 10);
}

function verifyConsumerTypecheck(): void {
  const tsrsBin = path.join(ROOT_DIR, 'node_modules', '.bin', 'tsrs');
  assert.ok(fs.existsSync(tsrsBin), `tsrs binary not found at ${tsrsBin}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xwire-dist-verify-'));
  try {
    const scopeDir = path.join(tmpDir, 'node_modules', '@xwire');
    fs.mkdirSync(scopeDir, { recursive: true });
    fs.symlinkSync(ROOT_DIR, path.join(scopeDir, 'core'), 'dir');
    fs.symlinkSync(
      path.join(ROOT_DIR, 'node_modules', 'react'),
      path.join(tmpDir, 'node_modules', 'react'),
      'dir',
    );
    fs.symlinkSync(
      path.join(ROOT_DIR, 'node_modules', '@types'),
      path.join(tmpDir, 'node_modules', '@types'),
      'dir',
    );

    const consumerPkg = {
      name: 'xwire-consumer-smoke',
      private: true,
      type: 'module',
    };
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(consumerPkg, null, 2));

    const consumerSource = `
import { atom, batch, computed, createScope, type Atom, type Computed } from '@xwire/core';
import { dehydrate, hydratable, hydrate } from '@xwire/core/ssr';
import { createDraft, createOptimisticLayer, runOptimistic, StmConflictError } from '@xwire/core/transactions';
import { createAtomMap, focus, type DeepPath, type DeepValue } from '@xwire/core/optics';
import { createObjectStore } from '@xwire/core/object';
import { createDeepStore } from '@xwire/core/compat';
import { attachInspector, createSyncBridge, fromExternalSource } from '@xwire/core/protocol';
import { createCollection } from '@xwire/core/collections';
import {
  ScopeProvider,
  SelectorStabilizer,
  useAtomValue,
  useDeferredAtomValue,
  useDeferredSignal,
  useSelector,
  useSignal,
  useStoreScope,
} from '@xwire/core/react';

const scope = createScope();
const count: Atom<number> = atom(1, { scope });
const doubled: Computed<number> = computed(() => count.get() * 2, { scope });
batch(() => count.set(2), scope);

const h = hydratable('k', 'v', { scope });
const snap = dehydrate(scope);
hydrate(scope, snap);

const layer = createOptimisticLayer(scope);
layer.update(count, (n) => n + 1);
layer.revert();
const draft = createDraft(scope);
draft.discard();

const map = createAtomMap(scope, (k: string) => k.length);
const nested = atom({ user: { name: 'Ada' } }, { scope });
type NamePath = DeepPath<{ user: { name: string } }>;
type NameVal = DeepValue<{ user: { name: string } }, readonly ['user', 'name']>;
const namePath: NamePath = ['user', 'name'];
const nameLens: Atom<NameVal> = focus(nested, 'user', 'name');

const objStore = createObjectStore(scope, { a: 1, b: 'x' });
const deepStore = createDeepStore(scope, { nested: { flag: true } });

const ext = fromExternalSource({
  getSnapshot: () => 1,
  subscribe: () => () => {},
}, { scope });
const unsubInsp = attachInspector(scope, {});
const bridge = createSyncBridge(scope, {
  push: () => {},
  subscribe: () => () => {},
});

const col = createCollection({
  scope,
  getId: (r: { id: number; score: number }) => r.id,
  compare: (a, b) => b.score - a.score,
});
const top = col.topK(5);

export {
  ScopeProvider,
  SelectorStabilizer,
  StmConflictError,
  bridge,
  deepStore,
  doubled,
  ext,
  h,
  map,
  nameLens,
  namePath,
  objStore,
  runOptimistic,
  top,
  unsubInsp,
  useAtomValue,
  useDeferredAtomValue,
  useDeferredSignal,
  useSelector,
  useSignal,
  useStoreScope,
};
`;
    fs.writeFileSync(path.join(tmpDir, 'consumer.ts'), consumerSource);

    const configs: [string, Record<string, unknown>][] = [
      [
        'tsconfig.nodenext.json',
        {
          compilerOptions: {
            target: 'ES2023',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            allowImportingTsExtensions: false,
          },
          include: ['consumer.ts'],
        },
      ],
      [
        'tsconfig.bundler.json',
        {
          compilerOptions: {
            target: 'ES2023',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            allowImportingTsExtensions: false,
          },
          include: ['consumer.ts'],
        },
      ],
    ];

    for (const [cfgName, cfg] of configs) {
      const cfgPath = path.join(tmpDir, cfgName);
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      execFileSync(tsrsBin, ['-p', cfgPath, '--noEmit'], {
        cwd: tmpDir,
        stdio: 'pipe',
        encoding: 'utf8',
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8')) as PackageManifest;
  verifyManifestAndExportPaths(pkg);
  verifyDistFilesAndSourceMaps();
  await verifyRuntimeExports();
  verifyConsumerTypecheck();
  const runtime =
    typeof (globalThis as { Bun?: { version: string } }).Bun !== 'undefined'
      ? `Bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}`
      : `Node ${process.version}`;
  console.log(
    `dist/ package verification passed on ${runtime} (exports, .d.ts, sourcemaps, consumer NodeNext + Bundler typecheck).`,
  );
}

await main();
