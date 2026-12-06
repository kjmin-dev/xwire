// Mounts each built view in happy-dom and drives the same interactions through the DOM.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(new URL('../../ts/package.json', import.meta.url));
const { Window } = await import(pathToFileURL(require.resolve('happy-dom')).href);
const window = new Window();
for (const key of [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'SVGElement',
  'MathMLElement',
  'DocumentFragment',
  'Text',
  'Comment',
  'Event',
  'CustomEvent',
  'MutationObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? window : window[key],
  });
}

async function expectText(framework, selector, value) {
  // Lists are compared item by item, so markup whitespace between rows does not matter.
  const read = () => {
    const node = document.querySelector(selector);
    const parts = node?.children.length ? Array.from(node.children) : [node];
    return parts.map((part) => part?.textContent.trim().replace(/\s+/g, ' ')).join(' | ');
  };
  for (let i = 0; i < 200 && read() !== value; i++) await sleep(5);
  assert.equal(read(), value, `${framework}: ${selector}`);
}

/** A server whose replies the test releases one at a time. */
function controlledServer(balance) {
  const pending = [];
  const reply = (run) =>
    new Promise((resolve, reject) => {
      pending.push(() => {
        try {
          resolve(run());
        } catch (err) {
          reject(err);
        }
      });
    });
  return {
    pending,
    reserve: (amount) =>
      reply(() => {
        if (amount > balance) throw new Error('Insufficient funds');
        balance -= amount;
        return balance;
      }),
    loadProfile: () => reply(() => 'Ada'),
  };
}

for (const framework of ['vue', 'solid', 'svelte']) {
  const view = await import(new URL(`./dist/${framework}/view.js`, import.meta.url).href);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const server = controlledServer(1000);
  const unmount = view.mount(container, {
    board: view.defineBoard(server),
    state: { balance: 1000 },
  });
  const expect = (selector, value) => expectText(framework, selector, value);
  const click = (selector) => container.querySelector(selector).click();
  try {
    // Hydrated before the first read; the lazy profile request starts on first use
    await expect('#balance', '1000');
    await expect('#profile', 'loading');
    await expect('#size', '3');
    await expect('#top', 'Washers × 60 | Bolts × 40 | Nuts × 25');
    assert.equal(server.pending.length, 1);
    server.pending.shift()();
    await expect('#profile', 'Ada');

    // Optimistic reservation: visible at once, settled with the server's balance
    click('#reserve');
    await expect('#balance', '850');
    await expect('#status', 'pending');
    assert.equal(container.querySelector('#reserve').disabled, true);
    server.pending.shift()();
    await expect('#status', 'ok');
    await expect('#balance', '850');
    assert.equal(container.querySelector('#reserve').disabled, false);

    // A refused reservation reverts its layer and reports the error
    click('#overdraw');
    await expect('#balance', '-99150');
    server.pending.shift()();
    await expect('#status', 'Insufficient funds');
    await expect('#balance', '850');

    // Two overlapping reservations rebase in order and settle independently
    click('#reserve');
    click('#overdraw');
    await expect('#balance', '-99300');
    server.pending.shift()();
    await expect('#balance', '-99300');
    server.pending.shift()();
    await expect('#balance', '700');

    // The incremental collection keeps the Top-3 view and the size current
    click('#add');
    await expect('#size', '4');
    await expect('#top', 'Washers × 60 | Order 4 × 54 | Bolts × 40');
  } finally {
    unmount();
    container.remove();
  }
  console.log(`  ${framework}: hydration, lazy resource, optimistic actions and Top-K passed.`);
}

await window.happyDOM.close();
console.log('Adapter order boards passed on Vue, Solid and Svelte.');
