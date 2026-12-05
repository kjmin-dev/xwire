import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const IS_WIN = process.platform === 'win32';
const PACKAGES = [
  { dirName: 'core', name: '@xwire/core' },
  { dirName: 'react', name: '@xwire/react' },
  { dirName: 'vue', name: '@xwire/vue' },
  { dirName: 'solid', name: '@xwire/solid' },
  { dirName: 'svelte', name: '@xwire/svelte' },
];

// @xwire/solid declares `engines.node >= 22.12` (matching solid-js 2); older Node lines still verify every other package.
const [NODE_MAJOR = 0, NODE_MINOR = 0] = process.versions.node.split('.').map(Number);
const SUPPORTS_SOLID = NODE_MAJOR > 22 || (NODE_MAJOR === 22 && NODE_MINOR >= 12);

function verifyManifestAndExportPaths(pkgDir, expectedName, pkg) {
  assert.strictEqual(pkg.name, expectedName);
  assert.strictEqual(pkg.type, 'module');
  assert.strictEqual(pkg.sideEffects, false);
  assert.ok(pkg.files?.includes('dist'), `${expectedName} package.json files must include dist`);

  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (typeof target === 'string') {
      const resolved = path.resolve(pkgDir, target);
      assert.ok(
        fs.existsSync(resolved),
        `Missing export target for "${expectedName}" "${subpath}": ${target}`,
      );
      continue;
    }
    assert.ok(target.types, `Missing "types" condition for "${expectedName}" export "${subpath}"`);
    assert.ok(
      target.default,
      `Missing "default" condition for "${expectedName}" export "${subpath}"`,
    );
    const typesPath = path.resolve(pkgDir, target.types);
    const defaultPath = path.resolve(pkgDir, target.default);
    assert.ok(
      fs.existsSync(typesPath),
      `Missing types file for "${expectedName}" "${subpath}": ${target.types}`,
    );
    assert.ok(
      fs.existsSync(defaultPath),
      `Missing JS file for "${expectedName}" "${subpath}": ${target.default}`,
    );
  }
}

function runStagedSmoke(rootDir) {
  const linkType = IS_WIN ? 'junction' : 'dir';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xwire-runtime-smoke-'));
  try {
    const tmpNodeModules = path.join(tmpDir, 'node_modules');
    const tmpScope = path.join(tmpNodeModules, '@xwire');
    fs.mkdirSync(tmpScope, { recursive: true });

    // Stage only the shipped `package.json` + `dist/` of each workspace package so both Node
    // and Bun resolve bare `@xwire/*` specifiers exclusively against built artifacts.
    for (const pkgSpec of PACKAGES) {
      const srcPkgDir = path.join(rootDir, 'packages', pkgSpec.dirName);
      const dstPkgDir = path.join(tmpScope, pkgSpec.dirName);
      fs.mkdirSync(dstPkgDir, { recursive: true });
      fs.copyFileSync(path.join(srcPkgDir, 'package.json'), path.join(dstPkgDir, 'package.json'));
      fs.cpSync(path.join(srcPkgDir, 'dist'), path.join(dstPkgDir, 'dist'), { recursive: true });
    }

    // Link peer/runtime dependencies from root node_modules (excluding @xwire and hidden caches).
    const rootNodeModules = path.join(rootDir, 'node_modules');
    for (const entry of fs.readdirSync(rootNodeModules, { withFileTypes: true })) {
      if (entry.name === '@xwire' || entry.name.startsWith('.')) continue;
      fs.symlinkSync(
        path.join(rootNodeModules, entry.name),
        path.join(tmpNodeModules, entry.name),
        linkType,
      );
    }

    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'xwire-runtime-smoke', private: true, type: 'module' }, null, 2),
    );
    const stagedScript = path.join(tmpDir, 'smoke.mjs');
    fs.copyFileSync(THIS_FILE, stagedScript);

    execFileSync(process.execPath, [stagedScript, '--staged'], {
      cwd: tmpDir,
      stdio: 'inherit',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function verifyRuntimeExportsAndSmoke() {
  const { createElement } = await import('react');
  const { renderToString } = await import('react-dom/server');
  const { createSSRApp, defineComponent, h } = await import('vue');
  const { renderToString: renderVueToString } = await import('vue/server-renderer');

  const core = await import('@xwire/core');
  const ssr = await import('@xwire/core/ssr');
  const tx = await import('@xwire/core/transactions');
  const optics = await import('@xwire/core/optics');
  const obj = await import('@xwire/core/object');
  const compat = await import('@xwire/core/compat');
  const protocol = await import('@xwire/core/protocol');
  const collections = await import('@xwire/core/collections');
  const asyncMod = await import('@xwire/core/async');
  const react = await import('@xwire/react');
  const vue = await import('@xwire/vue');
  const solid = SUPPORTS_SOLID ? await import('@xwire/solid') : undefined;
  const svelte = await import('@xwire/svelte');

  const expectedExports = [
    {
      pkgName: '@xwire/core',
      mod: core,
      names: [
        'atom',
        'batch',
        'computed',
        'createScope',
        'defaultScope',
        'effect',
        'onUnwatched',
        'onWatched',
        'subscribe',
        'untracked',
      ],
    },
    { pkgName: '@xwire/core/ssr', mod: ssr, names: ['dehydrate', 'hydratable', 'hydrate'] },
    {
      pkgName: '@xwire/core/transactions',
      mod: tx,
      names: ['StmConflictError', 'createDraft', 'createOptimisticLayer', 'runOptimistic'],
    },
    { pkgName: '@xwire/core/optics', mod: optics, names: ['createAtomMap', 'focus'] },
    { pkgName: '@xwire/core/object', mod: obj, names: ['createObjectStore'] },
    { pkgName: '@xwire/core/compat', mod: compat, names: ['createDeepStore'] },
    {
      pkgName: '@xwire/core/protocol',
      mod: protocol,
      names: [
        'attachInspector',
        'createBroadcastAdapter',
        'createStorageAdapter',
        'createSyncBridge',
        'fromExternalSource',
      ],
    },
    { pkgName: '@xwire/core/collections', mod: collections, names: ['createCollection'] },
    { pkgName: '@xwire/core/async', mod: asyncMod, names: ['createResource'] },
    {
      pkgName: '@xwire/react',
      mod: react,
      names: [
        'ScopeProvider',
        'SelectorStabilizer',
        'useAtom',
        'useAtomValue',
        'useDeferredAtomValue',
        'useDeferredSignal',
        'useSelector',
        'useSignal',
        'useStoreScope',
      ],
    },
    {
      pkgName: '@xwire/vue',
      mod: vue,
      names: [
        'ScopeKey',
        'ScopeProvider',
        'provideScope',
        'useAtom',
        'useAtomValue',
        'useSelector',
        'useSignal',
        'useStoreScope',
      ],
    },
    {
      pkgName: '@xwire/svelte',
      mod: svelte,
      names: [
        'provideScope',
        'toReadable',
        'toWritable',
        'useAtom',
        'useAtomValue',
        'useSelector',
        'useSignal',
        'useStoreScope',
      ],
    },
  ];
  if (solid !== undefined) {
    expectedExports.push({
      pkgName: '@xwire/solid',
      mod: solid,
      names: [
        'ScopeContext',
        'ScopeProvider',
        'useAtom',
        'useAtomValue',
        'useSelector',
        'useSignal',
        'useStoreScope',
      ],
    });
  }

  for (const { pkgName, mod, names } of expectedExports) {
    for (const exportName of names) {
      assert.ok(
        exportName in mod && mod[exportName] !== undefined,
        `Built module ${pkgName} is missing export "${exportName}"`,
      );
    }
  }

  // 1) @xwire/core
  const scope = core.createScope();
  const count = scope.atom(2);
  const doubled = scope.computed(() => count.get() * 2);
  const seen = [];
  const stopDoubled = doubled.subscribe((v) => seen.push(v));
  assert.strictEqual(doubled.get(), 4);
  scope.batch(() => {
    count.set(3);
    count.set(5);
  });
  assert.strictEqual(doubled.get(), 10);
  assert.deepStrictEqual(seen, [10]);
  stopDoubled();

  const tempScope = core.createScope();
  const tempAtom = tempScope.atom(1);
  const effectLog = [];
  tempScope.effect((onCleanup) => {
    const val = tempAtom.get();
    effectLog.push(`run:${val}`);
    onCleanup(() => effectLog.push(`clean:${val}`));
  });
  tempAtom.set(2);
  tempScope.dispose();
  assert.strictEqual(tempScope.disposed, true);
  assert.deepStrictEqual(effectLog, ['run:1', 'clean:1', 'run:2', 'clean:2']);

  // 2) @xwire/core/ssr
  const ssrScope = core.createScope({ mode: 'ssr' });
  const srvUser = ssr.hydratable('user', 'Ada', { scope: ssrScope });
  srvUser.set('Grace');
  const dehydrated = ssr.dehydrate(ssrScope);
  const clientScope = core.createScope();
  ssr.hydrate(clientScope, dehydrated);
  const cliUser = ssr.hydratable('user', '', { scope: clientScope });
  assert.strictEqual(cliUser.get(), 'Grace');

  // 3) @xwire/core/transactions
  const likes = scope.atom(10);
  const layer = tx.createOptimisticLayer(scope);
  layer.update(likes, (n) => n + 1);
  likes.set(15); // auto-rebase
  assert.strictEqual(likes.get(), 16);
  layer.revert();
  assert.strictEqual(likes.get(), 15);

  const draft = tx.createDraft(scope);
  assert.strictEqual(draft.get(likes), 15);
  draft.set(likes, 20);
  likes.set(16);
  assert.throws(() => draft.commit({ verifyReads: true }), tx.StmConflictError);

  // 4) @xwire/core/optics
  const fields = optics.createAtomMap(scope, () => '');
  fields.set('email', 'ada@example.com');
  assert.strictEqual(fields.get('email').get(), 'ada@example.com');
  const form = scope.atom({ user: { name: 'Ada' } });
  const nameLens = optics.focus(form, 'user', 'name');
  const lensSeen = [];
  const stopLens = nameLens.subscribe((v) => lensSeen.push(v));
  nameLens.set('Linus');
  assert.deepStrictEqual(lensSeen, ['Linus']);
  stopLens();

  // 5) @xwire/core/object
  const objStore = obj.createObjectStore(scope, { a: 1, b: 'x' });
  const prevSnap = objStore.get();
  objStore.setKey('a', 2);
  assert.strictEqual(prevSnap.a, 1);
  assert.strictEqual(objStore.get().a, 2);

  // 6) @xwire/core/compat
  const deepStore = compat.createDeepStore(scope, { nested: { ok: false } });
  const okSel = deepStore.select((s) => s.nested.ok);
  assert.strictEqual(okSel.get(), false);
  deepStore.setKey('nested', { ok: true });
  assert.strictEqual(okSel.get(), true);

  // 7) @xwire/core/protocol
  let extVal = 1;
  const extListeners = new Set();
  const extSig = protocol.fromExternalSource(
    {
      getSnapshot: () => extVal,
      subscribe: (cb) => {
        extListeners.add(cb);
        return () => extListeners.delete(cb);
      },
    },
    { scope },
  );
  assert.strictEqual(extSig.get(), 1);
  const extSeen = [];
  const stopExt = extSig.subscribe((v) => extSeen.push(v));
  extVal = 2;
  for (const cb of extListeners) cb(extVal);
  assert.deepStrictEqual(extSeen, [2]);
  stopExt();

  const writes = [];
  const unsubInsp = protocol.attachInspector(scope, {
    onWrite: (ev) => writes.push(ev.nextValue),
  });
  const pushed = [];
  const syncAtom = ssr.hydratable('syncKey', 'v1', { scope });
  const bridge = protocol.createSyncBridge(scope, {
    push: (patches) => pushed.push(...patches),
    subscribe: () => () => {},
  });
  syncAtom.set('v2');
  assert.strictEqual(pushed.length, 1);
  assert.strictEqual(pushed[0].value, 'v2');
  assert.ok(writes.includes('v2'));
  bridge.dispose();
  unsubInsp();

  // 8) @xwire/core/collections
  const col = collections.createCollection({
    scope,
    getId: (r) => r.id,
    compare: (a, b) => b.score - a.score,
    initial: [
      { id: 1, score: 10 },
      { id: 2, score: 50 },
      { id: 3, score: 30 },
    ],
  });
  const top2 = col.topK(2);
  assert.deepStrictEqual(
    top2.get().map((r) => r.id),
    [2, 3],
  );
  assert.deepStrictEqual(
    col.getRange(1, 2).map((r) => r.id),
    [3, 1],
  );
  assert.strictEqual(col.sizeSignal.get(), 3);

  // 8b) @xwire/core/async
  const resSrc = scope.atom(10);
  const resource = asyncMod.createResource(resSrc, (n) => n * 2, { scope });
  assert.strictEqual(resource.status.get(), 'ready');
  assert.strictEqual(resource.data.get(), 20);
  resource.dispose();
  col.upsert({ id: 4, score: 100 });
  assert.deepStrictEqual(
    top2.get().map((r) => r.id),
    [4, 2],
  );

  // 9) @xwire/react (SSR renderToString)
  const reactSsrScope = core.createScope({ mode: 'ssr' });
  const reactUser = reactSsrScope.atom({ name: 'Ada', score: 42 });
  function ProfileView() {
    const activeScope = react.useStoreScope();
    assert.strictEqual(activeScope, reactSsrScope);
    const full = react.useSignal(reactUser);
    const deferred = react.useDeferredSignal(reactUser);
    const name = react.useSelector(reactUser, (u) => u.name);
    return createElement('span', null, `${name}:${full.score}:${deferred.value.score}`);
  }
  const html = renderToString(
    createElement(react.ScopeProvider, { scope: reactSsrScope }, createElement(ProfileView)),
  );
  assert.strictEqual(html, '<span>Ada:42:42</span>');

  // 10) @xwire/vue (SSR renderToString)
  const vueSsrScope = core.createScope({ mode: 'ssr' });
  const vueUser = vueSsrScope.atom({ name: 'Ada', score: 42 });
  const VueProfile = defineComponent({
    setup() {
      assert.strictEqual(vue.useStoreScope(), vueSsrScope);
      const full = vue.useSignal(vueUser);
      const model = vue.useAtom(vueUser);
      const name = vue.useSelector(vueUser, (u) => u.name);
      return () => h('span', `${name.value}:${full.value.score}:${model.value.score}`);
    },
  });
  const vueHtml = await renderVueToString(
    createSSRApp({
      render: () => h(vue.ScopeProvider, { scope: vueSsrScope }, () => h(VueProfile)),
    }),
  );
  assert.ok(vueHtml.includes('<span>Ada:42:42</span>'), vueHtml);

  // 11) @xwire/svelte (server runtime: read-through refs + store contract)
  const svelteScope = core.createScope();
  const svelteUser = svelteScope.atom({ name: 'Ada', score: 42 });
  assert.strictEqual(svelte.useStoreScope(), core.defaultScope);
  assert.strictEqual(svelte.useSignal(svelteUser).current.score, 42);
  assert.strictEqual(svelte.useSelector(svelteUser, (u) => u.name).current, 'Ada');
  const svelteModel = svelte.useAtom(svelteUser);
  svelteModel.current = { name: 'Grace', score: 43 };
  assert.strictEqual(svelteModel.current.name, 'Grace');
  const svelteSeen = [];
  const svelteStore = svelte.toWritable(svelteUser);
  const stopSvelteStore = svelteStore.subscribe((u) => svelteSeen.push(u.score));
  svelteStore.update((u) => ({ ...u, score: u.score + 1 }));
  stopSvelteStore();
  svelteStore.set({ name: 'Hopper', score: 0 });
  assert.deepStrictEqual(svelteSeen, [43, 44]);

  // 12) @xwire/solid (SSR renderToString; requires Node >= 22.12 per @xwire/solid engines.node)
  if (solid !== undefined) {
    const { createComponent } = await import('solid-js');
    const { renderToString: renderSolidToString } = await import('@solidjs/web');
    const solidSsrScope = core.createScope({ mode: 'ssr' });
    const solidUser = solidSsrScope.atom({ name: 'Ada', score: 42 });
    const SolidProfile = () => {
      assert.strictEqual(solid.useStoreScope(), solidSsrScope);
      const full = solid.useSignal(solidUser);
      const name = solid.useSelector(solidUser, (u) => u.name);
      return `${name()}:${full().score}`;
    };
    const solidHtml = renderSolidToString(
      () =>
        createComponent(solid.ScopeProvider, {
          scope: solidSsrScope,
          get children() {
            return createComponent(SolidProfile, {});
          },
        }),
      { noScripts: true },
    );
    assert.strictEqual(solidHtml, 'Ada:42');
  }
}

async function main() {
  if (process.argv.includes('--staged')) {
    await verifyRuntimeExportsAndSmoke();
    return;
  }

  const rootDir = path.resolve(path.dirname(THIS_FILE), '..');
  for (const pkgSpec of PACKAGES) {
    const pkgDir = path.join(rootDir, 'packages', pkgSpec.dirName);
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    verifyManifestAndExportPaths(pkgDir, pkgSpec.name, pkg);
  }
  runStagedSmoke(rootDir);
  const runtime =
    typeof globalThis.Bun !== 'undefined'
      ? `Bun ${globalThis.Bun.version}`
      : `Node ${process.version}`;
  const coverage = SUPPORTS_SOLID
    ? 'all 5 built ESM packages (12 entrypoints)'
    : '4 of 5 built ESM packages (11 of 12 entrypoints); @xwire/solid needs Node >= 22.12';
  console.log(`packages/*/dist/ runtime verification passed on ${runtime} (${coverage}).`);
}

await main();
