import assert from 'node:assert/strict';
import { createChildScope, createScope, shallowEqual } from '../packages/core/src/index.ts';
import { createInspectableScope } from '../packages/core/src/devtools/index.ts';
import { focus, lens } from '../packages/core/src/optics/index.ts';
import {
  attachInspector,
  createSyncBridge,
  dehydrate,
  hydratable,
  hydrate,
  type StatePatch,
} from '../packages/core/src/protocol/index.ts';
import { resource } from '../packages/core/src/resource/index.ts';
import {
  createDeepStore,
  createObjectStore,
  createSelector,
} from '../packages/core/src/store/index.ts';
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
  once.refetch();
  await Promise.resolve();
  assert.equal(once.read(), 2);
  once.dispose();
  ssr.dispose();

  // initialValue (defined & undefined), refetch(), and mutate()
  const sc2 = createScope();
  const tag = sc2.atom('v1');
  const pending: {
    tag: string;
    signal: AbortSignal;
    resolve: (value: string) => void;
    reject: (error: Error) => void;
  }[] = [];
  const seeded = resource(
    (signal) => {
      const t = tag.get();
      return new Promise<string>((resolve, reject) => {
        pending.push({ tag: t, signal, resolve, reject });
      });
    },
    { scope: sc2, initialValue: 'hydrated' },
  );
  // Starts in 'refreshing' without Suspense throw
  assert.deepEqual(seeded.state.peek(), { status: 'refreshing', value: 'hydrated' });
  assert.equal(seeded.read(), 'hydrated');
  assert.equal(pending.length, 1);

  // mutate() aborts in-flight request and immediately updates to 'ready'
  seeded.mutate((prev) => `${prev}:local`);
  assert.equal(pending[0]!.signal.aborted, true);
  assert.deepEqual(seeded.state.peek(), { status: 'ready', value: 'hydrated:local' });
  assert.equal(seeded.read(), 'hydrated:local');

  // refetch() starts a fresh load preserving mutated previous value and reactive deps
  seeded.refetch();
  assert.equal(pending.length, 2);
  assert.deepEqual(seeded.state.peek(), { status: 'refreshing', value: 'hydrated:local' });
  pending[1]!.reject(new Error('boom'));
  await Promise.resolve();
  assert.equal(seeded.state.peek().status, 'error');

  // refetch() recovers from error state
  seeded.refetch();
  assert.equal(pending.length, 3);
  pending[2]!.resolve('recovered');
  await Promise.resolve();
  assert.deepEqual(seeded.state.peek(), { status: 'ready', value: 'recovered' });

  // Reactive dependency still tracked after refetch
  tag.set('v2');
  assert.equal(pending.length, 4);
  assert.equal(pending[3]!.tag, 'v2');
  seeded.mutate('direct');
  assert.equal(pending[3]!.signal.aborted, true);
  assert.equal(seeded.read(), 'direct');

  // Post-dispose refetch & mutate are safe no-ops
  seeded.dispose();
  seeded.refetch();
  seeded.mutate('ignored');
  assert.equal(pending.length, 4);
  assert.deepEqual(seeded.state.peek(), { status: 'disposed' });

  // initialValue: undefined is respected via `'initialValue' in options`
  const undefSeed = resource<string | undefined>(() => new Promise(() => {}), {
    scope: sc2,
    initialValue: undefined,
  });
  assert.deepEqual(undefSeed.state.peek(), { status: 'refreshing', value: undefined });
  assert.equal(undefSeed.read(), undefined);
  undefSeed.dispose();
  sc2.dispose();
}

function testShallowEqual(): void {
  // Primitives, NaN, -0/+0
  assert.equal(shallowEqual(1, 1), true);
  assert.equal(shallowEqual(1, 2), false);
  assert.equal(shallowEqual(NaN, NaN), true);
  assert.equal(shallowEqual(-0, 0), false);
  assert.equal(shallowEqual(null, null), true);
  assert.equal(shallowEqual(null, {}), false);
  assert.equal(shallowEqual(undefined, {}), false);

  // Date
  assert.equal(shallowEqual(new Date(1000), new Date(1000)), true);
  assert.equal(shallowEqual(new Date(1000), new Date(2000)), false);
  assert.equal(shallowEqual(new Date(NaN), new Date(NaN)), true);

  // RegExp
  assert.equal(shallowEqual(/abc/gi, /abc/gi), true);
  assert.equal(shallowEqual(/abc/g, /abc/i), false);

  // Map
  assert.equal(
    shallowEqual(
      new Map([
        ['a', 1],
        ['b', 2],
      ]),
      new Map([
        ['a', 1],
        ['b', 2],
      ]),
    ),
    true,
  );
  assert.equal(shallowEqual(new Map([['a', 1]]), new Map([['a', 2]])), false);
  assert.equal(shallowEqual(new Map([['a', undefined]]), new Map([['b', undefined]])), false);
  assert.equal(shallowEqual(new Map([['a', 1]]), new Map()), false);

  // Set
  assert.equal(shallowEqual(new Set([1, 2]), new Set([2, 1])), true);
  assert.equal(shallowEqual(new Set([1, 2]), new Set([1, 3])), false);
  assert.equal(shallowEqual(new Set([1]), new Set([1, 2])), false);

  // Prototype mismatch
  const nullProto = Object.create(null) as Record<string, number>;
  nullProto.a = 1;
  assert.equal(shallowEqual(nullProto, { a: 1 }), false);
  class Box {
    x: number;
    constructor(x: number) {
      this.x = x;
    }
  }
  assert.equal(shallowEqual(new Box(1), { x: 1 }), false);
  assert.equal(shallowEqual(new Box(1), new Box(1)), true);

  // Plain objects & symbol keys
  assert.equal(shallowEqual({ a: 1, b: 2 }, { a: 1, b: 2 }), true);
  assert.equal(shallowEqual({ a: 1 }, { a: 1, b: 2 }), false);
  const sym = Symbol('k');
  const hidden = Symbol('h');
  assert.equal(shallowEqual({ a: 1, [sym]: 2 }, { a: 1, [sym]: 2 }), true);
  assert.equal(shallowEqual({ a: 1, [sym]: 2 }, { a: 1, [sym]: 3 }), false);
  assert.equal(shallowEqual({ a: 1, [sym]: 2 }, { a: 1 }), false);
  const o1 = { a: 1 };
  const o2 = { a: 1 };
  Object.defineProperty(o1, hidden, { value: 1, enumerable: false });
  Object.defineProperty(o2, hidden, { value: 2, enumerable: false });
  assert.equal(shallowEqual(o1, o2), true);

  // .equals() protocol
  const v1 = { id: 1, equals: (o: { id: number }) => o.id === 1 };
  const v2 = { id: 1, equals: (o: { id: number }) => o.id === 1 };
  const v3 = { id: 2, equals: (o: { id: number }) => o.id === 2 };
  assert.equal(shallowEqual(v1, v2), true);
  assert.equal(shallowEqual(v1, v3), false);
}

function testCreateSelector(): void {
  const scope = createScope();
  let sourceWatched = 0;
  let sourceUnwatched = 0;
  const selected = scope.atom<number>(0, {
    onWatched: () => {
      sourceWatched++;
    },
    onUnwatched: () => {
      sourceUnwatched++;
    },
  });
  const isSelected = createSelector(selected, scope);
  assert.equal(sourceWatched, 0);

  // Untracked read works without subscribing to source
  assert.equal(isSelected(0).get(), true);
  assert.equal(isSelected(1).get(), false);
  assert.equal(sourceWatched, 0);

  // Watch 50 keys; only old and new key should notify on change
  const counts = Array.from({ length: 50 }, () => 0);
  const unsubs = counts.map((_, idx) =>
    isSelected(idx).subscribe(() => {
      counts[idx]!++;
    }),
  );
  assert.equal(sourceWatched, 1);
  assert.strictEqual(isSelected(0), isSelected(0));

  selected.set(7);
  assert.equal(counts[0], 1);
  assert.equal(counts[7], 1);
  for (let i = 0; i < 50; i++) {
    if (i !== 0 && i !== 7) assert.equal(counts[i], 0);
  }
  assert.equal(isSelected(0).peek(), false);
  assert.equal(isSelected(7).peek(), true);

  // Unwatching all keys prunes map and unsubscribes from source
  for (const stop of unsubs) stop();
  assert.equal(sourceUnwatched, 1);

  // Source changes while unwatched; re-watching picks up latest value
  const key7 = isSelected(7);
  selected.set(12);
  const seen: boolean[] = [];
  const stopRewatch = scope.effect(() => {
    seen.push(key7.get());
  });
  assert.deepEqual(seen, [false]);
  selected.set(7);
  assert.deepEqual(seen, [false, true]);
  stopRewatch();
  assert.equal(sourceUnwatched, 2);

  // Overload createSelector(scope, source)
  const isSelected2 = createSelector(scope, selected);
  assert.equal(isSelected2(7).get(), true);
  scope.dispose();
}

function testFocusTrieAndSetValue(): void {
  const scope = createScope();
  const root = scope.atom<{ a: { b: number }; arr: number[]; '0': string }>({
    a: { b: 1 },
    arr: [10, 20],
    '0': 'str-key',
  });
  const ab1 = focus(root, 'a', 'b');
  const ab2 = focus(root, 'a', 'b');
  assert.strictEqual(ab1, ab2);

  // String '0' vs number 0 are distinct in trie
  const strKey = focus(root, '0');
  const numKey = focus(root, 'arr', 0);
  assert.notStrictEqual(strKey, numKey);
  assert.equal(strKey.get(), 'str-key');
  assert.equal(numKey.get(), 10);

  // Zero-closure setValue fast path
  ab1.setValue(42);
  assert.equal(root.get().a.b, 42);
  assert.equal(ab1.get(), 42);

  // Fallback path during draft and optimistic layer
  const draft = createDraft(scope);
  draft.set(ab1, 99);
  assert.equal(draft.get(ab1), 99);
  draft.commit();
  assert.equal(root.get().a.b, 99);

  const layer = createOptimisticLayer(scope);
  layer.update(ab1, (v) => v + 1);
  assert.equal(ab1.get(), 100);
  ab1.setValue(50);
  assert.equal(ab1.get(), 51);
  layer.revert();
  assert.equal(ab1.get(), 50);

  // Pruning when cache exceeds 256 unwatched paths
  const wide = scope.atom<Record<string, number>>({});
  for (let i = 0; i < 270; i++) {
    focus(wide, `k${i}`);
  }
  const f = focus(wide, 'k269');
  f.setValue(7);
  assert.equal(wide.get().k269, 7);
  scope.dispose();
}

export async function testCorePrimitives(): Promise<void> {
  testHierarchyAndPeek();
  testLensAndGraph();
  testShallowEqual();
  testCreateSelector();
  testFocusTrieAndSetValue();
  await testResource();
}
