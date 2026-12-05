import assert from 'node:assert/strict';
import { createScope, type Atom } from '../src/index.ts';
import { StmConflictError, createDraft, createOptimisticLayer } from '../src/transactions/index.ts';
import { createAtomMap, focus, type DeepPath, type DeepValue } from '../src/optics/index.ts';
import { createObjectStore } from '../src/object/index.ts';
import { createDeepStore } from '../src/compat/index.ts';
import { createCollection } from '../src/collections/index.ts';

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const returnOne = (): number => 1;
const returnTwo = (): number => 2;

function testOpticsEdgeCasesAndTypes(): void {
  // Compile-time DeepPath / DeepValue assertions (objects, tuples, arrays, optional, builtins)
  interface ComplexState {
    user: {
      name: string;
      profile?: { bio: string };
      createdAt: Date;
    };
    pair: [number, { label: string }];
    items: { id: number; tags: string[] }[];
  }

  type UserNamePath = DeepPath<ComplexState>;
  const validPaths: UserNamePath[] = [
    ['user'],
    ['user', 'name'],
    ['user', 'profile', 'bio'],
    ['user', 'createdAt'],
    ['pair', 0],
    ['pair', 1, 'label'],
    ['items', 0, 'tags', 0],
  ];
  assert.strictEqual(validPaths.length, 7);

  const typeChecks: [
    AssertExact<DeepValue<ComplexState, readonly ['user', 'name']>, string>,
    AssertExact<DeepValue<ComplexState, readonly ['user', 'profile', 'bio']>, string | undefined>,
    AssertExact<DeepValue<ComplexState, readonly ['pair', 1, 'label']>, string>,
    AssertExact<DeepValue<ComplexState, readonly ['items', number, 'tags', number]>, string>,
    AssertExact<DeepValue<ComplexState, readonly ['user', 'createdAt']>, Date>,
  ] = [true, true, true, true, true];
  assert.deepStrictEqual(typeChecks, [true, true, true, true, true]);

  const scope = createScope();

  // Array focus: in-bounds Array.with, out-of-bounds append, structural sharing, equal no-op
  const listRoot = scope.atom({
    rows: [
      { id: 1, title: 'a' },
      { id: 2, title: 'b' },
    ],
    untouched: { keep: true },
  });
  const row0Title = focus(listRoot, 'rows', 0, 'title');
  const prevRow1 = listRoot.get().rows[1];
  const prevUntouched = listRoot.get().untouched;

  // Equal write is a referential no-op
  const snapBefore = listRoot.get();
  row0Title.set('a');
  assert.strictEqual(listRoot.get(), snapBefore);

  row0Title.set('alpha');
  assert.strictEqual(row0Title.get(), 'alpha');
  assert.strictEqual(listRoot.get().rows[1], prevRow1);
  assert.strictEqual(listRoot.get().untouched, prevUntouched);

  // Out-of-bounds index write & nested intermediate auto-vivification
  const sparseRoot = scope.atom<{ nested?: { arr?: string[] } }>({});
  const item2Lens = focus(sparseRoot, 'nested', 'arr', 2);
  assert.strictEqual(item2Lens.get(), undefined);
  item2Lens.set('hello');
  assert.strictEqual(item2Lens.get(), 'hello');
  assert.strictEqual(sparseRoot.get().nested?.arr?.[2], 'hello');

  // Null-prototype & __proto__ safety
  const nullProto: Record<string, unknown> = Object.assign(
    Object.create(null) as Record<string, unknown>,
    { a: 1 },
  );
  const nullRoot = scope.atom<Record<string, unknown>>(nullProto);
  const protoLens = focus<Record<string, unknown>, string>(nullRoot, '__proto__');
  protoLens.set('safe');
  assert.strictEqual(Object.getPrototypeOf(nullRoot.get()), null);
  assert.strictEqual(Object.hasOwn(nullRoot.get(), '__proto__'), true);
  assert.strictEqual(protoLens.get(), 'safe');

  // Nested focus(focus(...)) + setValue(fn) + chained _lift with OptimisticLayer
  const deep = scope.atom({ a: { b: { fn: returnOne, count: 10 } } });
  const aLens = focus(deep, 'a');
  const bLens = focus(aLens, 'b');
  const countLens = focus(bLens, 'count');
  const fnLens = focus(bLens, 'fn');

  fnLens.setValue(returnTwo);
  assert.strictEqual(fnLens.get()(), 2);

  const layer = createOptimisticLayer(scope);
  layer.update(countLens, (n) => n + 5);
  assert.strictEqual(countLens.get(), 15);
  assert.strictEqual(deep.get().a.b.count, 15);
  deep.set((prev) => ({ a: { b: { ...prev.a.b, count: 20 } } }));
  assert.strictEqual(countLens.get(), 25); // rebased through chained _lift!
  layer.settle(() => {
    countLens.set(25);
  });
  assert.strictEqual(countLens.get(), 25);

  // Focus cache eviction beyond MAX_FOCUS_CACHE (256) preserves watched lenses
  const wide = scope.atom<Record<string, number>>({ watched: 1 });
  const watchedLens = focus(wide, 'watched');
  const stopWatched = watchedLens.subscribe(() => {});
  const unwatchedFirst = focus(wide, 'k0');
  for (let i = 1; i <= 270; i++) {
    focus(wide, `k${i}`);
  }
  assert.strictEqual(focus(wide, 'watched'), watchedLens); // watched lens retained
  assert.notStrictEqual(focus(wide, 'k0'), unwatchedFirst); // early unwatched lens evicted
  stopWatched();

  // AtomMap full API: peek, has, delete, clear, keys, optimistic retention guard
  const map = createAtomMap(scope, (k: string) => k.length, { eviction: 'unwatched' });
  assert.strictEqual(map.peek('abc'), undefined);
  assert.strictEqual(map.has('abc'), false);
  const abc: Atom<number> = map.get('abc');
  assert.strictEqual(map.peek('abc'), abc);
  assert.strictEqual(map.has('abc'), true);
  assert.deepStrictEqual([...map.keys()], ['abc']);

  // Active optimistic intent prevents eviction on unwatch
  const mapLayer = createOptimisticLayer(scope);
  const stopAbc = abc.subscribe(() => {});
  mapLayer.update(abc, (n) => n + 10);
  stopAbc();
  assert.strictEqual(map.has('abc'), true); // retained while intent active
  mapLayer.revert();
  assert.strictEqual(map.delete('abc'), true);
  assert.strictEqual(map.delete('abc'), false);
  assert.strictEqual(map.size, 0);

  map.set('x', 1);
  map.set('y', 2);
  assert.strictEqual(map.size, 2);
  map.clear();
  assert.strictEqual(map.size, 0);
}

function testCollectionsEdgeCases(): void {
  const scope = createScope();

  // 1) update() changing item ID (both clean rename and displacing an existing ID)
  interface Item {
    id: string;
    score: number;
    active: boolean;
  }
  const col = createCollection<Item, string>({
    scope,
    getId: (r) => r.id,
    compare: (a, b) => b.score - a.score,
    filter: (r) => r.active,
    initial: [
      { id: 'a', score: 10, active: true },
      { id: 'b', score: 20, active: true },
      { id: 'c', score: 20, active: true },
    ],
  });

  const subSnapshots: (readonly Item[])[] = [];
  const unsubSub = col.subscribeTopK(2, (rows) => subSnapshots.push(rows));

  // String key deterministic tie-break: 'b' < 'c' at score 20
  assert.deepStrictEqual(
    col.getTopK(3).map((r) => r.id),
    ['b', 'c', 'a'],
  );

  // Rename 'a' -> 'd' with higher score
  assert.strictEqual(
    col.update('a', (prev) => ({ ...prev, id: 'd', score: 30 })),
    true,
  );
  assert.strictEqual(col.has('a'), false);
  assert.strictEqual(col.has('d'), true);
  assert.deepStrictEqual(
    col.getTopK(2).map((r) => r.id),
    ['d', 'b'],
  );
  assert.strictEqual(subSnapshots.length, 1);

  // Rename 'c' -> 'b' displacing existing 'b'
  assert.strictEqual(
    col.update('c', (prev) => ({ ...prev, id: 'b', score: 5 })),
    true,
  );
  assert.strictEqual(col.size, 2);
  assert.strictEqual(col.indexedSize, 2);
  assert.deepStrictEqual(
    col.getTopK(5).map((r) => `${r.id}:${r.score}`),
    ['d:30', 'b:5'],
  );
  unsubSub();

  // Edge k values: 0, negative, fractional
  assert.deepStrictEqual(col.getTopK(0), []);
  assert.deepStrictEqual(col.getTopK(-3), []);
  assert.deepStrictEqual(col.topK(0).get(), []);
  assert.strictEqual(col.getTopK(1.9).length, 1);

  // Unwatched topK read inside Draft with STM verifyReads detects collection mutation!
  const top1 = col.topK(1);
  const sink = scope.atom('none');
  const draft = createDraft(scope);
  const currentLeader = draft.run(() => top1.get()[0]?.id ?? '');
  assert.strictEqual(currentLeader, 'd');
  draft.set(sink, currentLeader);
  col.upsert({ id: 'z', score: 100, active: true }); // mutates top1 while unwatched
  assert.throws(() => draft.commit({ verifyReads: true }), StmConflictError);
  assert.strictEqual(sink.get(), 'none');

  // 2) BigInt keys, object keys (_ko fallback), and NaN numeric key tie-breaking
  const bigCol = createCollection<{ id: bigint; v: number }, bigint>({
    scope,
    getId: (r) => r.id,
    compare: (a, b) => a.v - b.v,
    initial: [
      { id: 20n, v: 1 },
      { id: 10n, v: 1 },
    ],
  });
  assert.deepStrictEqual(
    bigCol.getTopK(2).map((r) => r.id),
    [10n, 20n],
  );

  const k1 = { name: 'first' };
  const k2 = { name: 'second' };
  const objKeyCol = createCollection<{ id: { name: string }; v: number }, { name: string }>({
    scope,
    getId: (r) => r.id,
    compare: (a, b) => a.v - b.v,
    initial: [
      { id: k1, v: 5 },
      { id: k2, v: 5 },
    ],
  });
  assert.strictEqual(objKeyCol.getTopK(2).length, 2);
  assert.strictEqual(objKeyCol.delete(k1), true);
  assert.deepStrictEqual(
    objKeyCol.getTopK(2).map((r) => r.id),
    [k2],
  );

  const nanCol = createCollection<{ id: number; v: number }, number>({
    scope,
    getId: (r) => r.id,
    compare: (a, b) => a.v - b.v,
    initial: [
      { id: Number.NaN, v: 1 },
      { id: 1, v: 1 },
    ],
  });
  assert.strictEqual(nanCol.getTopK(2)[0]!.id, 1);
  assert.ok(Number.isNaN(nanCol.getTopK(2)[1]!.id));
}

function testObjectAndCompatEdgeCases(): void {
  const scope = createScope();

  // ObjectStore: symbol keys, __proto__, 'key' in state, Object.keys(state), setKey(undefined) on missing key, field + Draft
  const sym = Symbol('tag');
  const obj = createObjectStore<Record<PropertyKey, unknown>>(scope, { a: 1, [sym]: 's0' });

  const hasSeen: boolean[] = [];
  const valSeen: unknown[] = [];
  const keysSeen: PropertyKey[][] = [];
  const uHas = obj.subscribeField(
    (s) => 'opt' in s,
    (v) => hasSeen.push(v),
  );
  const uVal = obj.subscribeField(
    (s) => s.opt,
    (v) => valSeen.push(v),
  );
  const uKeys = obj.subscribeField(
    (s) => Reflect.ownKeys(s),
    (v) => keysSeen.push(v),
  );

  // Pinning field('opt') then setting undefined on previously absent key notifies 'in' trap
  // while s => s.opt still early-cutoffs (undefined -> undefined)
  const optField = obj.field('opt');
  obj.setKey('opt', undefined);
  assert.strictEqual(Object.hasOwn(obj.get(), 'opt'), true);
  assert.strictEqual(optField.get(), undefined);
  assert.deepStrictEqual(hasSeen, [true]);
  assert.deepStrictEqual(valSeen, []);
  assert.strictEqual(keysSeen.length, 1);

  // Removing undefined-valued key via full set() notifies 'in' trap (true -> false)
  obj.set({ a: 1, [sym]: 's0' });
  assert.deepStrictEqual(hasSeen, [true, false]);
  assert.deepStrictEqual(valSeen, []);

  // Unpinned absent key setKey('opt2', undefined) also notifies 'in' trap
  const has2Seen: boolean[] = [];
  const uHas2 = obj.subscribeField(
    (s) => 'opt2' in s,
    (v) => has2Seen.push(v),
  );
  obj.setKey('opt2', undefined);
  assert.deepStrictEqual(has2Seen, [true]);
  uHas2();
  uVal();

  // Symbol key & __proto__ safety
  obj.setKey(sym, 's1');
  assert.strictEqual(obj.get()[sym], 's1');
  obj.setKey('__proto__', 'safe-proto');
  assert.strictEqual(Object.hasOwn(obj.get(), '__proto__'), true);
  assert.strictEqual(Object.getOwnPropertyDescriptor(obj.get(), '__proto__')?.value, 'safe-proto');

  // field(k) + Draft STM isolation & commit
  const aField = obj.field('a');
  const draft = createDraft(scope);
  assert.strictEqual(draft.get(aField), 1);
  draft.set(aField, 42);
  assert.strictEqual(obj.get().a, 1);
  draft.commit({ verifyReads: true });
  assert.strictEqual(obj.get().a, 42);
  uHas();
  uKeys();

  // DeepStore: 'in' trap, ownKeys trap, symbol keys, __proto__, null-prototype, array mutation, trie pruning
  const dsSym = Symbol('ds');
  const ds = createDeepStore<Record<PropertyKey, any>>(scope, {
    box: Object.assign(Object.create(null) as Record<string, unknown>, { x: 1 }),
    list: [10, 20],
    [dsSym]: 'init',
  });

  const boxHas: boolean[] = [];
  const boxKeys: string[][] = [];
  const symSeen: string[] = [];
  const list0Seen: number[] = [];

  const uBoxHas = ds.subscribeField(
    (s) => 'y' in s.box,
    (v) => boxHas.push(v),
  );
  const uBoxKeys = ds.subscribeField(
    (s) => Object.keys(s.box),
    (v) => boxKeys.push(v),
  );
  const uSym = ds.subscribeField(
    (s) => s[dsSym] as string,
    (v) => symSeen.push(v),
  );
  const uList0 = ds.subscribeField(
    (s) => s.list[0] as number,
    (v) => list0Seen.push(v),
  );

  ds.setKey(dsSym, 'updated');
  assert.deepStrictEqual(symSeen, ['updated']);

  ds.setKey('box', Object.assign(Object.create(null) as Record<string, unknown>, { x: 1, y: 2 }));
  assert.deepStrictEqual(boxHas, [true]);
  assert.deepStrictEqual(boxKeys, [['x', 'y']]);

  ds.setKey('list', [10, 99]); // index 0 unchanged -> no notification
  assert.deepStrictEqual(list0Seen, []);
  ds.setKey('list', [11, 99]); // index 0 changed
  assert.deepStrictEqual(list0Seen, [11]);

  ds.setKey('__proto__', 'safe-deep');
  assert.strictEqual(Object.hasOwn(ds.get(), '__proto__'), true);

  // Unsubscribing all selectors prunes PathTrie children cleanly
  uBoxHas();
  uBoxKeys();
  uSym();
  uList0();
  const rootNode = (ds as unknown as { _rt: { _ch: Map<unknown, unknown> | undefined } })._rt;
  assert.strictEqual(rootNode._ch, undefined);
}

export function test19OpticsCollectionsObjectCompatEdgeCases(): void {
  testOpticsEdgeCasesAndTypes();
  testCollectionsEdgeCases();
  testObjectAndCompatEdgeCases();
}
