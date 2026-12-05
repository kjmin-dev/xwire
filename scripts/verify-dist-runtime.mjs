import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString as renderVueToString } from 'vue/server-renderer';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PKG_PATH = path.join(ROOT_DIR, 'package.json');

// solid-js 2 declares `engines.node >= 22.12`; older Node lines still verify every other subpath.
const [NODE_MAJOR = 0, NODE_MINOR = 0] = process.versions.node.split('.').map(Number);
const SUPPORTS_SOLID = NODE_MAJOR > 22 || (NODE_MAJOR === 22 && NODE_MINOR >= 12);

function verifyManifestAndExportPaths(pkg) {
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

async function loadBuiltModule(rel) {
  return import(pathToFileURL(path.join(DIST_DIR, rel)).href);
}

async function verifyRuntimeExportsAndSmoke() {
  const core = await loadBuiltModule('index.js');
  const ssr = await loadBuiltModule('ssr/index.js');
  const tx = await loadBuiltModule('transactions/index.js');
  const optics = await loadBuiltModule('optics/index.js');
  const obj = await loadBuiltModule('object/index.js');
  const compat = await loadBuiltModule('compat/index.js');
  const protocol = await loadBuiltModule('protocol/index.js');
  const collections = await loadBuiltModule('collections/index.js');
  const react = await loadBuiltModule('react/index.js');
  const vue = await loadBuiltModule('vue/index.js');
  const solid = SUPPORTS_SOLID ? await loadBuiltModule('solid/index.js') : undefined;
  const svelte = await loadBuiltModule('svelte/index.js');

  const expectedExports = [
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
    [
      '@xwire/core/vue',
      vue,
      [
        'ScopeKey',
        'ScopeProvider',
        'provideScope',
        'useAtom',
        'useAtomValue',
        'useSelector',
        'useSignal',
        'useStoreScope',
      ],
    ],
    [
      '@xwire/core/svelte',
      svelte,
      [
        'provideScope',
        'toReadable',
        'toWritable',
        'useAtom',
        'useAtomValue',
        'useSelector',
        'useSignal',
        'useStoreScope',
      ],
    ],
  ];
  if (solid !== undefined) {
    expectedExports.push([
      '@xwire/core/solid',
      solid,
      [
        'ScopeContext',
        'ScopeProvider',
        'useAtomValue',
        'useSelector',
        'useSignal',
        'useStoreScope',
      ],
    ]);
  }

  for (const [pkgName, mod, names] of expectedExports) {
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
  col.upsert({ id: 4, score: 100 });
  assert.deepStrictEqual(
    top2.get().map((r) => r.id),
    [4, 2],
  );

  // 9) @xwire/core/react (SSR renderToString)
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

  // 10) @xwire/core/vue (SSR renderToString)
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

  // 11) @xwire/core/svelte (server runtime: read-through refs + store contract)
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

  // 12) @xwire/core/solid (SSR renderToString; requires the Node line solid-js 2 supports)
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
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  verifyManifestAndExportPaths(pkg);
  await verifyRuntimeExportsAndSmoke();
  const runtime =
    typeof globalThis.Bun !== 'undefined'
      ? `Bun ${globalThis.Bun.version}`
      : `Node ${process.version}`;
  const coverage = SUPPORTS_SOLID
    ? 'all 12 built ESM subpaths'
    : '11 of 12 built ESM subpaths; @xwire/core/solid needs Node >= 22.12';
  console.log(`dist/ runtime verification passed on ${runtime} (${coverage}).`);
}

await main();
