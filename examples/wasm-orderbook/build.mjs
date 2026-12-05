import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '../..');
const output = path.join(dir, 'dist');
const target = path.join(dir, 'engine/target');
const bench = createRequire(new URL('../../ts/bench/package.json', import.meta.url));
const { rolldown } = await import(pathToFileURL(bench.resolve('rolldown')).href);

mkdirSync(output, { recursive: true });
execFileSync(
  'cargo',
  [
    'build',
    '--locked',
    '--release',
    '--target',
    'wasm32-unknown-unknown',
    '--target-dir',
    target,
    '--manifest-path',
    path.join(dir, 'engine/Cargo.toml'),
  ],
  { cwd: path.join(root, 'rust'), stdio: 'inherit' },
);
execFileSync(
  'wasm-bindgen',
  [
    path.join(target, 'wasm32-unknown-unknown/release/orderbook_engine.wasm'),
    '--target',
    'web',
    '--out-dir',
    output,
    '--out-name',
    'engine',
  ],
  { stdio: 'inherit' },
);
const ts = createRequire(new URL('../../ts/package.json', import.meta.url));
execFileSync(
  process.execPath,
  [
    path.join(path.dirname(ts.resolve('typescript/package.json')), 'bin/tsc'),
    '-p',
    path.join(dir, 'tsconfig.view.json'),
  ],
  {
    stdio: 'inherit',
  },
);
const bundle = await rolldown({
  input: path.join(dir, 'view.ts'),
  platform: 'browser',
  transform: { define: { 'process.env.NODE_ENV': '"production"' } },
  resolve: { modules: [path.join(root, 'ts/node_modules'), 'node_modules'] },
});
try {
  await bundle.write({ format: 'esm', file: path.join(output, 'view.js'), minify: true });
} finally {
  await bundle.close();
}
copyFileSync(path.join(dir, 'index.html'), path.join(output, 'index.html'));
