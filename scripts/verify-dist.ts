import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR, WORKSPACE_PACKAGES, type WorkspacePackage } from './packages.ts';

const RUNTIME_VERIFY_SCRIPT = path.join(ROOT_DIR, 'scripts', 'verify-dist-runtime.mjs');
const IS_WIN = process.platform === 'win32';

function resolveLocalBin(name: string): string {
  const binPath = path.join(ROOT_DIR, 'node_modules', '.bin', IS_WIN ? `${name}.cmd` : name);
  assert.ok(fs.existsSync(binPath), `${name} binary not found at ${binPath}`);
  return binPath;
}

function normalizeRelPath(from: string, to: string): string {
  return path.relative(from, to).replaceAll('\\', '/');
}

const RELATIVE_SPECIFIER_RE = /(?:\b(?:from|import)\s+|\bimport\s*\(\s*)(['"])(\.\.?\/[^'"]+)\1/g;
const TS_SPECIFIER_RE = /(?<!\.d)\.(m|c)?tsx?$/;

interface ExportTarget {
  types?: string;
  default?: string;
}

interface PackageManifest {
  name: string;
  version?: string;
  type?: string;
  sideEffects?: boolean;
  files?: string[];
  engines?: Record<string, string>;
  peerDependencies?: Record<string, string>;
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

function verifyManifestAndExportPaths(pkgSpec: WorkspacePackage, pkg: PackageManifest): void {
  assert.strictEqual(pkg.name, pkgSpec.name);
  assert.strictEqual(pkg.type, 'module');
  assert.strictEqual(pkg.sideEffects, false);
  assert.ok(pkg.files?.includes('dist'), `${pkgSpec.name} files must include dist`);
  assert.ok(pkg.files?.includes('README.md'), `${pkgSpec.name} files must include README.md`);
  assert.ok(pkg.files?.includes('LICENSE'), `${pkgSpec.name} files must include LICENSE`);
  assert.ok(
    fs.existsSync(path.join(pkgSpec.dir, 'README.md')),
    `${pkgSpec.name} is missing README.md`,
  );
  assert.ok(fs.existsSync(path.join(pkgSpec.dir, 'LICENSE')), `${pkgSpec.name} is missing LICENSE`);

  if (pkgSpec.isCore) {
    assert.strictEqual(
      pkg.peerDependencies,
      undefined,
      '@xwire/core must stay framework-free with no peerDependencies',
    );
  } else {
    assert.ok(
      typeof pkg.peerDependencies?.['@xwire/core'] === 'string',
      `${pkgSpec.name} must declare @xwire/core in peerDependencies`,
    );
  }

  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (typeof target === 'string') {
      const resolved = path.resolve(pkgSpec.dir, target);
      assert.ok(
        fs.existsSync(resolved),
        `Missing export target for "${pkgSpec.name}" "${subpath}": ${target}`,
      );
      continue;
    }
    assert.ok(target.types, `Missing "types" condition for "${pkgSpec.name}" export "${subpath}"`);
    assert.ok(
      target.default,
      `Missing "default" condition for "${pkgSpec.name}" export "${subpath}"`,
    );
    const typesPath = path.resolve(pkgSpec.dir, target.types);
    const defaultPath = path.resolve(pkgSpec.dir, target.default);
    assert.ok(
      fs.existsSync(typesPath),
      `Missing types file for "${pkgSpec.name}" "${subpath}": ${target.types}`,
    );
    assert.ok(
      fs.existsSync(defaultPath),
      `Missing JS file for "${pkgSpec.name}" "${subpath}": ${target.default}`,
    );
  }
}

function verifyDistFilesAndSourceMaps(pkgSpec: WorkspacePackage): void {
  assert.ok(
    fs.existsSync(pkgSpec.distDir),
    `${pkgSpec.name} dist/ directory does not exist (run npm run build first)`,
  );
  const files: string[] = [];
  walkFiles(pkgSpec.distDir, files);
  assert.ok(files.length > 0, `${pkgSpec.name} dist/ directory is empty`);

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

  assert.ok(dtsFiles.length > 0, `No .d.ts files found in ${pkgSpec.name} dist/`);
  assert.ok(jsFiles.length > 0, `No .js files found in ${pkgSpec.name} dist/`);
  assert.strictEqual(
    mapFiles.length,
    jsFiles.length,
    `${pkgSpec.name}: every emitted .js file must have a matching .js.map file`,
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

function extractExportedNames(dtsContent: string): string[] {
  const names = new Set<string>();
  // Match named export lists: `export [type] { a, b as c }`
  for (const m of dtsContent.matchAll(/\bexport\s+(?:type\s+)?\{([^}]+)\}/g)) {
    for (const part of m[1]!.split(',')) {
      const cleaned = part.replace(/^\s*type\s+/, '').trim();
      if (!cleaned) continue;
      const asMatch = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      const name = asMatch ? asMatch[1]! : cleaned;
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  // Match direct exported declarations: `export declare (const|let|var|function|class|type|interface|enum) Name`
  for (const m of dtsContent.matchAll(
    /\bexport\s+(?:declare\s+)?(?:const|let|var|function|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    if (m[1] !== undefined) names.add(m[1]);
  }
  return [...names].toSorted();
}

function verifyDtsCompilerParity(pkgSpec: WorkspacePackage, pkg: PackageManifest): void {
  const tscBin = resolveLocalBin('tsc');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `xwire-tsc-dts-parity-${pkgSpec.dirName}-`));
  try {
    try {
      execFileSync(
        tscBin,
        ['-p', pkgSpec.buildConfigPath, '--emitDeclarationOnly', '--outDir', tmpDir],
        {
          cwd: ROOT_DIR,
          stdio: 'pipe',
          encoding: 'utf8',
          shell: IS_WIN,
        },
      );
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      throw new Error(
        `tsc --emitDeclarationOnly failed on ${pkgSpec.name} (${pkgSpec.buildConfigPath}):\n${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}`,
        { cause: err },
      );
    }

    const distFiles: string[] = [];
    walkFiles(pkgSpec.distDir, distFiles);
    const tsrsDtsRel = distFiles
      .filter((f) => f.endsWith('.d.ts'))
      .map((f) => normalizeRelPath(pkgSpec.distDir, f))
      .toSorted();

    const tscFiles: string[] = [];
    walkFiles(tmpDir, tscFiles);
    const tscDtsRel = tscFiles
      .filter((f) => f.endsWith('.d.ts'))
      .map((f) => normalizeRelPath(tmpDir, f))
      .toSorted();

    assert.deepStrictEqual(
      tsrsDtsRel,
      tscDtsRel,
      `Emitted .d.ts file set differs between tsrs and stock tsc for ${pkgSpec.name}`,
    );

    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (typeof target === 'string' || !target.types) continue;
      const relFromDist = path.relative(pkgSpec.distDir, path.resolve(pkgSpec.dir, target.types));
      const tsrsDts = fs.readFileSync(path.join(pkgSpec.distDir, relFromDist), 'utf8');
      const tscDts = fs.readFileSync(path.join(tmpDir, relFromDist), 'utf8');
      assert.deepStrictEqual(
        extractExportedNames(tsrsDts),
        extractExportedNames(tscDts),
        `Exported declaration symbols differ between tsrs and tsc for "${pkgSpec.name}" "${subpath}" (${relFromDist})`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function verifyRuntimeExports(): void {
  execFileSync(process.execPath, [RUNTIME_VERIFY_SCRIPT], {
    cwd: ROOT_DIR,
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

function runConsumerSuite(
  label: string,
  consumerSource: string,
  packagesToLink: readonly WorkspacePackage[],
  peerDepsToLink: readonly string[],
): void {
  const tsrsBin = resolveLocalBin('tsrs');
  const tscBin = resolveLocalBin('tsc');
  const linkType = IS_WIN ? 'junction' : 'dir';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `xwire-dist-verify-${label}-`));
  try {
    const scopeDir = path.join(tmpDir, 'node_modules', '@xwire');
    fs.mkdirSync(scopeDir, { recursive: true });
    for (const pkg of packagesToLink) {
      fs.symlinkSync(pkg.dir, path.join(scopeDir, pkg.dirName), linkType);
    }
    for (const peer of peerDepsToLink) {
      fs.symlinkSync(
        path.join(ROOT_DIR, 'node_modules', peer),
        path.join(tmpDir, 'node_modules', peer),
        linkType,
      );
    }

    const consumerPkg = {
      name: `xwire-consumer-${label}`,
      private: true,
      type: 'module',
    };
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(consumerPkg, null, 2));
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

    const compilers: [string, string][] = [
      ['tsrs', tsrsBin],
      ['tsc', tscBin],
    ];

    for (const [cfgName, cfg] of configs) {
      const cfgPath = path.join(tmpDir, cfgName);
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      for (const [compilerName, bin] of compilers) {
        try {
          execFileSync(bin, ['-p', cfgPath, '--noEmit'], {
            cwd: tmpDir,
            stdio: 'pipe',
            encoding: 'utf8',
            shell: IS_WIN,
          });
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; message?: string };
          throw new Error(
            `Consumer typecheck (${label}) failed with ${compilerName} (${cfgName}):\n${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}`,
            { cause: err },
          );
        }
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function verifyConsumerTypecheck(): void {
  const coreOnlySource = `
import { atom, batch, computed, createScope, effect, type Atom, type Computed, type EffectFn } from '@xwire/core';
import { dehydrate, hydratable, hydrate } from '@xwire/core/ssr';
import { createDraft, createOptimisticLayer, runOptimistic, StmConflictError } from '@xwire/core/transactions';
import { createAtomMap, focus, type DeepPath, type DeepValue } from '@xwire/core/optics';
import { createObjectStore } from '@xwire/core/object';
import { createDeepStore } from '@xwire/core/compat';
import { attachInspector, createBroadcastAdapter, createStorageAdapter, createSyncBridge, fromExternalSource } from '@xwire/core/protocol';
import { createCollection } from '@xwire/core/collections';
import { createResource } from '@xwire/core/async';

const scope = createScope();
const count: Atom<number> = atom(1, { scope });
const doubled: Computed<number> = computed(() => count.get() * 2, { scope });
const effectFn: EffectFn = (onCleanup) => {
  void doubled.get();
  onCleanup(() => {});
};
const stopEff = effect(effectFn, { scope });
stopEff();
const isDisposed: boolean = scope.disposed;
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
const page = col.range(0, 5);
const rowSig = col.item(1);
const rowAtom = col.itemAtom(1);
const res = createResource(count, (n) => n * 2, { scope });
const bc = createBroadcastAdapter('xwire-test');
const st = createStorageAdapter(undefined, 'xwire-key');

export {
  StmConflictError,
  bc,
  bridge,
  deepStore,
  doubled,
  ext,
  h,
  isDisposed,
  map,
  nameLens,
  namePath,
  objStore,
  page,
  res,
  rowAtom,
  rowSig,
  runOptimistic,
  st,
  top,
  unsubInsp,
};
`;

  const adaptersSource = `
import { atom, computed, createScope, type Atom, type Computed } from '@xwire/core';
import {
  ScopeProvider,
  SelectorStabilizer,
  useAtom as useReactAtom,
  useAtomValue,
  useDeferredAtomValue,
  useDeferredSignal,
  useSelector,
  useSignal,
  useStoreScope,
} from '@xwire/react';
import {
  ScopeKey,
  ScopeProvider as VueScopeProvider,
  provideScope as provideVueScope,
  useAtom as useVueAtom,
  useSelector as useVueSelector,
  useSignal as useVueSignal,
} from '@xwire/vue';
import {
  ScopeContext,
  ScopeProvider as SolidScopeProvider,
  useAtom as useSolidAtom,
  useSelector as useSolidSelector,
  useSignal as useSolidSignal,
  type MaybeAccessor,
} from '@xwire/solid';
import {
  provideScope as provideSvelteScope,
  toReadable,
  toWritable,
  useAtom as useSvelteAtom,
  useSelector as useSvelteSelector,
  useSignal as useSvelteSignal,
  type AtomRef,
  type SignalRef,
} from '@xwire/svelte';
import type { ComputedRef, Ref } from 'vue';
import type { Accessor } from 'solid-js';
import type { Readable, Writable } from 'svelte/store';

const scope = createScope();
const count: Atom<number> = atom(1, { scope });
const doubled: Computed<number> = computed(() => count.get() * 2, { scope });
const nested = atom({ user: { name: 'Ada' } }, { scope });

// Framework adapters: public signatures must resolve against each framework's own types
const vueCount: Readonly<Ref<number>> = useVueSignal(() => count, scope);
const vueModel: Ref<number> = useVueAtom(count, scope);
const vueName: ComputedRef<string> = useVueSelector(nested, (s) => s.user.name);
const solidSource: MaybeAccessor<Atom<number>> = () => count;
const solidCount: Accessor<number> = useSolidSignal(solidSource, scope);
const [solidAtomVal, setSolidAtomVal] = useSolidAtom(count, scope);
const solidName: Accessor<string> = useSolidSelector(nested, (s) => s.user.name);
const svelteCount: SignalRef<number> = useSvelteSignal(() => count, scope);
const svelteModel: AtomRef<number> = useSvelteAtom(count, scope);
const svelteName: SignalRef<string> = useSvelteSelector(nested, (s) => s.user.name);
const svelteReadable: Readable<number> = toReadable(doubled, scope);
const svelteWritable: Writable<number> = toWritable(count, scope);

export {
  ScopeContext,
  ScopeKey,
  ScopeProvider,
  SelectorStabilizer,
  SolidScopeProvider,
  VueScopeProvider,
  provideSvelteScope,
  provideVueScope,
  solidAtomVal,
  setSolidAtomVal,
  solidCount,
  solidName,
  svelteCount,
  svelteModel,
  svelteName,
  svelteReadable,
  svelteWritable,
  useAtomValue,
  useDeferredAtomValue,
  useDeferredSignal,
  useReactAtom,
  useSelector,
  useSignal,
  useStoreScope,
  vueCount,
  vueModel,
  vueName,
};
`;

  // 1) Core-only consumer with zero UI framework packages installed
  const corePkg = WORKSPACE_PACKAGES.find((p) => p.isCore)!;
  runConsumerSuite('core-only', coreOnlySource, [corePkg], []);

  // 2) Full workspace consumer with all 4 UI framework adapter packages
  runConsumerSuite('adapters', adaptersSource, WORKSPACE_PACKAGES, [
    'react',
    'vue',
    'solid-js',
    'svelte',
    '@types',
  ]);
}

function main(): void {
  for (const pkgSpec of WORKSPACE_PACKAGES) {
    const manifest = JSON.parse(fs.readFileSync(pkgSpec.manifestPath, 'utf8')) as PackageManifest;
    verifyManifestAndExportPaths(pkgSpec, manifest);
    verifyDistFilesAndSourceMaps(pkgSpec);
    verifyDtsCompilerParity(pkgSpec, manifest);
  }
  verifyRuntimeExports();
  verifyConsumerTypecheck();
  const runtime =
    typeof (globalThis as { Bun?: { version: string } }).Bun !== 'undefined'
      ? `Bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}`
      : `Node ${process.version}`;
  console.log(
    `packages/*/dist/ verification passed on ${runtime} (${WORKSPACE_PACKAGES.length} packages: exports, .d.ts, sourcemaps, tsrs/tsc declaration parity, runtime smoke, core-only & adapter NodeNext + Bundler consumer typechecks via tsrs + tsc).`,
  );
}

main();
