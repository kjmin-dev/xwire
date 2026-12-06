// Bundles the Vue, Solid and Svelte views with the compilers the test workspace already has:
// no extra toolchain is installed for this example.
//
//   npm --prefix ts run build && node ./examples/adapter-orders/build.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '../..');
const bench = createRequire(new URL('../../ts/bench/package.json', import.meta.url));
const ts = createRequire(new URL('../../ts/package.json', import.meta.url));
// `require.resolve` may pick a CommonJS build, whose exports arrive under `default`.
const load = async (from, id) => {
  const mod = await import(pathToFileURL(from.resolve(id)).href);
  return mod.default ?? mod;
};

const { rolldown } = await load(bench, 'rolldown');
const svelte = await load(ts, 'svelte/compiler');
const vue = await load(ts, 'vue/compiler-sfc');

/** Compiles `.svelte` components and `.vue` single-file components to plain JavaScript. */
const compileComponents = {
  name: 'zwire-example-components',
  transform(code, id) {
    if (id.endsWith('.svelte')) {
      return { code: svelte.compile(code, { generate: 'client', filename: id }).js.code };
    }
    if (id.endsWith('.vue')) {
      const { descriptor, errors } = vue.parse(code, { filename: id });
      if (errors.length > 0) throw errors[0];
      const script = vue.compileScript(descriptor, { id: 'orders', inlineTemplate: true });
      return { code: script.content };
    }
    return null;
  },
};

const FRAMEWORKS = ['vue', 'solid', 'svelte'];

// Typecheck the TypeScript entry points and the shared model against the built declarations.
// The config is not named tsconfig.json so the bundler does not apply its type-only `paths`.
execFileSync(
  process.execPath,
  [
    path.join(path.dirname(ts.resolve('typescript/package.json')), 'bin/tsc'),
    '-p',
    path.join(dir, 'tsconfig.check.json'),
  ],
  { stdio: 'inherit' },
);

for (const framework of FRAMEWORKS) {
  const output = path.join(dir, 'dist', framework);
  mkdirSync(output, { recursive: true });
  const bundle = await rolldown({
    input: path.join(dir, framework, 'main.ts'),
    platform: 'browser',
    plugins: [compileComponents],
    transform: {
      define: {
        'process.env.NODE_ENV': '"production"',
        __VUE_OPTIONS_API__: 'false',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      },
    },
    resolve: {
      modules: [path.join(root, 'ts/node_modules'), 'node_modules'],
      // `svelte` selects the adapter entry that ships its component as source.
      conditionNames: ['svelte', 'browser', 'import', 'default'],
    },
  });
  try {
    await bundle.write({ format: 'esm', file: path.join(output, 'view.js'), minify: true });
  } finally {
    await bundle.close();
  }
  writeFileSync(
    path.join(output, 'index.html'),
    readFileSync(path.join(dir, 'index.html'), 'utf8').replace('%FRAMEWORK%', framework),
  );
}
console.log(`Built ${FRAMEWORKS.join(', ')} order boards into examples/adapter-orders/dist/.`);
