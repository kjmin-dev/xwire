import assert from 'node:assert/strict';
import { createChildScope, createScope } from '../packages/core/src/index.ts';
import { createInspectableScope } from '../packages/core/src/devtools/index.ts';
import { lens } from '../packages/core/src/optics/index.ts';
import {
  attachInspector,
  createSyncBridge,
  dehydrate,
  hydratable,
  hydrate,
  type StatePatch,
} from '../packages/core/src/protocol/index.ts';
import { resource } from '../packages/core/src/resource/index.ts';
import { createDeepStore, createObjectStore } from '../packages/core/src/store/index.ts';
import { createDraft, createOptimisticLayer } from '../packages/core/src/tx/index.ts';

function testHierarchyAndPeek(): void {
  const parent = createScope();
  const child = createChildScope(parent);
  const grandchild = createChildScope(child);
  const early = createChildScope(parent);
  const outside = parent.atom(1);
  const watched: number[] = [];
  early.subscribe(outside, (value) => watched.push(value));
  outside.set(2);
  early.dispose();
  outside.set(3);
  assert.deepEqual(watched, [2]);

  const a = child.atom(1);
  const d = child.computed(() => a.get() * 2);
  const s = createObjectStore({ n: 1 }, child);
  const deep = createDeepStore({ n: 2 }, child);
  const tick = child.atom(0);
  const seen: number[] = [];
  child.effect(() => {
    seen.push(tick.get() + a.peek() + d.peek() + s.peek().n + deep.peek().n);
  });
  a.set(5);
  s.setKey('n', 3);
  deep.setKey('n', 4);
  assert.deepEqual(seen, [6]);
  tick.set(1);
  assert.deepEqual(seen, [6, 23]);
  parent.dispose();
  assert.equal(child.disposed && grandchild.disposed, true);
  assert.throws(() => createChildScope(parent), /disposed/);
  tick.set(2);
  assert.deepEqual(seen, [6, 23]);

  const ssr = createScope({ mode: 'ssr' });
  assert.equal(createChildScope(ssr).mode, 'ssr');
  ssr.dispose();
}

function testLensAndGraph(): void {
  const scope = createInspectableScope();
  const source = scope.atom({ nested: { n: 1 }, other: true }, { label: 'source' });
  const nested = lens(source, {
    get: (root) => root.nested,
    set: (root, value) => ({ ...root, nested: value }),
  });
  const n = lens(nested, { get: (v) => v.n, set: (v, next) => ({ ...v, n: next }) });
  const plus = scope.computed(() => n.get() + 1, { label: 'next' });
  const stop = plus.subscribe(() => {});
  const snapshot = scope.inspectGraph();
  const raw = snapshot.find((v) => v.label === 'source')!;
  const derived = snapshot.find((v) => v.label === 'next')!;
  assert.equal(raw.kind, 'atom');
  assert.equal(derived.kind, 'computed');
  assert.equal(derived.dependencies.length, 1);
  assert.deepEqual(snapshot.find((v) => v.id === derived.dependencies[0])?.subscribers, [
    derived.id,
  ]);
  assert.equal(snapshot.find((v) => v.id === derived.subscribers[0])?.kind, 'subscription');

  const detachInspector = attachInspector(scope, { onWrite: () => {} });
  const operations: StatePatch[] = [];
  const bridge = createSyncBridge(scope, {
    push(patches) {
      operations.push(...patches);
    },
    subscribe() {
      return () => {};
    },
  });
  hydratable(n, 'n', { scope });
  const overlay = createOptimisticLayer(scope);
  overlay.update(n, (value) => value + 7);
  assert.equal(plus.get(), 9);
  assert.equal(scope.inspectGraph().find((v) => v.id === raw.id)?.optimisticLayers.length, 1);
  assert.deepEqual(dehydrate(scope), { n: 1 });
  hydrate(scope, { n: 2 });
  assert.deepEqual(source.get(), { nested: { n: 9 }, other: true });
  const draft = createDraft(scope, { base: 'committed' });
  draft.set(n, (value) => value + 10);
  assert.equal(draft.get(n), 12);
  draft.commit({ verifyReads: true });
  assert.equal(n.peek(), 19);
  overlay.revert();
  assert.equal(n.peek(), 12);
  assert.equal(operations.at(-1)?.key, 'n');
  assert.equal(operations.at(-1)?.value, 12);
  bridge.dispose();
  detachInspector();
  scope.atom(0, { label: 'after detach' });
  assert.ok(scope.inspectGraph().some((node) => node.label === 'after detach'));
  assert.equal(scope.inspectGraph().find((v) => v.id === raw.id)?.optimisticLayers.length, 0);
  stop();
  assert.equal(
    scope.inspectGraph().some((v) => v.kind === 'subscription'),
    false,
  );
  scope.dispose();
  const late: unknown[] = [];
  attachInspector(scope, { onWrite: (event) => late.push(event) });
  source.set({ nested: { n: 0 }, other: false });
  assert.deepEqual(late, []);
  assert.deepEqual(scope.inspectGraph(), []);
}

async function testResource(): Promise<void> {
  const scope = createScope();
  const key = scope.atom('first');
  const ignored = scope.atom(0);
  const requests: {
    key: string;
    signal: AbortSignal;
    resolve: (value: string) => void;
    reject: (error: Error) => void;
  }[] = [];
  const user = resource(
    (signal) => {
      ignored.peek();
      signal.addEventListener('abort', () => {
        ignored.get();
      });
      const id = key.get();
      return new Promise<string>((resolve, reject) => {
        requests.push({ key: id, signal, resolve, reject });
      });
    },
    { scope },
  );
  const initial = user.state.peek();
  assert.ok(initial.status === 'pending');
  assert.throws(
    () => user.read(),
    (e) => e === initial.promise,
  );
  ignored.set(1);
  assert.equal(requests.length, 1);
  key.set('second');
  assert.equal(requests[0]!.signal.aborted, true);
  ignored.set(2);
  assert.equal(requests.length, 2);
  await initial.promise;
  const second = user.state.peek();
  assert.ok(second.status === 'pending');
  requests[0]!.resolve('obsolete');
  requests[1]!.resolve('current');
  await second.promise;
  assert.equal(user.read(), 'current');
  key.set('third');
  assert.deepEqual(user.state.get(), { status: 'refreshing', value: 'current' });
  assert.equal(user.read(), 'current');
  const failure = Error('failed');
  requests[2]!.reject(failure);
  await Promise.resolve();
  assert.deepEqual(user.state.get(), { status: 'error', error: failure, value: 'current' });
  assert.throws(
    () => user.read(),
    (e) => e === failure,
  );
  key.set('fourth');
  assert.equal(user.read(), 'current');
  scope.dispose();
  assert.equal(requests[3]!.signal.aborted, true);
  requests[3]!.resolve('disposed');
  await Promise.resolve();
  assert.deepEqual(user.state.get(), { status: 'disposed' });
  assert.throws(() => user.read(), /disposed/);

  const ssr = createScope({ mode: 'ssr' });
  const count = ssr.atom(1);
  const once = resource(() => Promise.resolve(count.get()), { scope: ssr });
  const waiting = once.state.peek();
  assert.ok(waiting.status === 'pending');
  await waiting.promise;
  count.set(2);
  assert.equal(once.read(), 1);
  once.dispose();
  ssr.dispose();
}

export async function testCorePrimitives(): Promise<void> {
  testHierarchyAndPeek();
  testLensAndGraph();
  await testResource();
}
