import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import init, { OrderBook } from './dist/engine.js';

const require = createRequire(new URL('../../ts/package.json', import.meta.url));
const { Window } = await import(pathToFileURL(require.resolve('happy-dom')).href);
const window = new Window();
Object.assign(globalThis, { window, document: window.document });
await init({ module_or_path: await readFile(new URL('./dist/engine_bg.wasm', import.meta.url)) });
const { mountBook } = await import('./dist/view.js');
const engine = new OrderBook();
const close = mountBook(document.body, engine);

async function expectText(selector, value) {
  for (let i = 0; i < 100; i++) {
    if (document.querySelector(selector)?.textContent === value) return;
    await setTimeout(10);
  }
  assert.equal(document.querySelector(selector)?.textContent, value, selector);
}

try {
  await expectText('#balance', '1000');
  await expectText('#best', '110');
  document.querySelector('#hold').click();
  await expectText('#balance', '850');
  document.querySelector('#market').click();
  await expectText('#balance', '1350');
  await expectText('#best', '125');
  document.querySelector('#hold').click();
  await expectText('#balance', '1500');
  document.querySelector('input').value = 'desk B';
  document.querySelector('form').requestSubmit();
  await expectText('#ack', 'desk B');
  assert.equal(engine.note(), 'desk B');
  const { atom, createScope, disposeScope, subscribe } = await import(
    pathToFileURL(require.resolve('@zwire/core')).href
  );
  const { connectWasm } = await import(
    pathToFileURL(require.resolve('@zwire/core/protocol/wasm')).href
  );
  const checkpoint = createScope();
  const peer = engine.connect(crypto.randomUUID());
  try {
    engine.updateMarket();
    engine.updateMarket();
    const connection = connectWasm(checkpoint, peer);
    const amount = atom(0, { key: 'balance', scope: checkpoint });
    const ticket = atom(0n, { key: 'ticket', scope: checkpoint });
    const observed = [];
    subscribe(amount, (value) => observed.push(value), checkpoint);
    connection.pull();
    assert.equal(amount.get(), 2500);
    assert.deepEqual(observed, []);
    ticket.set(2n ** 60n);
    assert.equal(JSON.parse(peer.snapshot()).ticket, String(2n ** 60n));
    assert.throws(() => peer.applyPatches('[{"key":"ticket"}]'));
    assert.equal(JSON.parse(peer.snapshot()).ticket, String(2n ** 60n));
    connection.dispose();
  } finally {
    disposeScope(checkpoint);
    peer.free();
  }
  console.log(
    'WASM order book passed hydration, reactive Top-K, optimistic rebase, rollback and React-to-Rust write.',
  );
} finally {
  close();
  engine.free();
  await window.happyDOM.close();
}
