import assert from 'node:assert/strict';
import {
  createScope,
  effect,
  onUnwatched,
  onWatched,
  subscribe,
  type Atom,
  type WritableSignal,
} from '../packages/core/src/index.ts';
import {
  scheduleFlushHook,
  type AtomNode,
  type Link,
  type ScopeImpl,
} from '../packages/core/src/core/internal.ts';
import { dehydrate, hydratable, hydrate } from '../packages/core/src/ssr/index.ts';
import {
  StmConflictError,
  createDraft,
  createOptimisticLayer,
} from '../packages/core/src/transactions/index.ts';
import {
  createAtomMap,
  focus,
  type DeepPath,
  type DeepValue,
} from '../packages/core/src/optics/index.ts';
import { createObjectStore } from '../packages/core/src/object/index.ts';
import { createDeepStore } from '../packages/core/src/compat/index.ts';
import { createCollection } from '../packages/core/src/collections/index.ts';
import {
  attachInspector,
  createBroadcastAdapter,
  createStorageAdapter,
  createSyncBridge,
  type StatePatch,
} from '../packages/core/src/protocol/index.ts';
import { createResource } from '../packages/core/src/async/index.ts';

function subLinkCount(node: unknown): number {
  let n = 0;
  for (let l: Link | undefined = (node as AtomNode<unknown>)._subs; l; l = l.b) n++;
  return n;
}

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const returnOne = (): number => 1;
const returnTwo = (): number => 2;

function mkTestBroadcastChannel(
  own: Set<(ev: { data: unknown }) => void>,
  peer: Set<(ev: { data: unknown }) => void>,
) {
  return {
    postMessage(msg: unknown) {
      for (const fn of peer) fn({ data: msg });
      for (const fn of own) fn({ data: msg }); // simulate echoing transport
    },
    addEventListener(_t: 'message', fn: (ev: { data: unknown }) => void) {
      own.add(fn);
    },
    removeEventListener(_t: 'message', fn: (ev: { data: unknown }) => void) {
      own.delete(fn);
    },
    close() {
      own.clear();
    },
  };
}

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

function testScopedStoreInteropDraftAndHydratable(): void {
  // 1) Scoped ObjectStore & DeepStore with focus(), top-level subscribe(), onWatched/onUnwatched
  const sc = createScope();
  const obj = createObjectStore(sc, { user: { name: 'Ada' }, count: 1 });
  const deep = createDeepStore(sc, { user: { name: 'Ada' }, count: 1 });

  const objDep = (obj as unknown as { _dep: AtomNode<number> })._dep;
  const deepDep = (deep as unknown as { _dep: AtomNode<number> })._dep;

  const objHookEvents: string[] = [];
  const deepHookEvents: string[] = [];
  const uObjW = onWatched(obj, () => {
    objHookEvents.push('watched');
    return () => {
      objHookEvents.push('cleanup');
    };
  });
  const uObjU = onUnwatched(obj, () => {
    objHookEvents.push('unwatched');
  });
  const uDeepW = onWatched(deep, () => {
    deepHookEvents.push('watched');
    return () => {
      deepHookEvents.push('cleanup');
    };
  });
  const uDeepU = onUnwatched(deep, () => {
    deepHookEvents.push('unwatched');
  });

  const objLens = focus(obj, 'user', 'name');
  const nestedObjLens = focus(focus(obj, 'user'), 'name');
  const deepLens = focus(deep, 'user', 'name');
  assert.strictEqual(objLens.get(), 'Ada');
  assert.strictEqual(nestedObjLens.get(), 'Ada');
  assert.strictEqual(deepLens.get(), 'Ada');

  const objLensSeen: string[] = [];
  const nestedObjLensSeen: string[] = [];
  const objTopSeen: { user: { name: string }; count: number }[] = [];
  const deepLensSeen: string[] = [];
  const deepTopSeen: { user: { name: string }; count: number }[] = [];

  const uObjLens = objLens.subscribe((v) => objLensSeen.push(v));
  const uNestedObjLens = nestedObjLens.subscribe((v) => nestedObjLensSeen.push(v));
  const uObjTop = subscribe(obj, (v) => objTopSeen.push(v));
  const uDeepLens = deepLens.subscribe((v) => deepLensSeen.push(v));
  const uDeepTop = subscribe(deep, (v) => deepTopSeen.push(v));

  assert.deepStrictEqual(objHookEvents, ['watched']);
  assert.deepStrictEqual(deepHookEvents, ['watched']);

  // Unrelated field update triggers root subscribe but early-cuts off focus lens
  obj.setKey('count', 2);
  deep.setKey('count', 2);
  assert.deepStrictEqual(objLensSeen, []);
  assert.deepStrictEqual(nestedObjLensSeen, []);
  assert.deepStrictEqual(deepLensSeen, []);
  assert.strictEqual(objTopSeen.length, 1);
  assert.strictEqual(objTopSeen[0]!.count, 2);
  assert.strictEqual(deepTopSeen.length, 1);
  assert.strictEqual(deepTopSeen[0]!.count, 2);

  // Relevant update notifies focus lens + root subscribe with immutable prior snapshots
  obj.setKey('user', { name: 'Grace' });
  deep.setKey('user', { name: 'Grace' });
  assert.strictEqual(objLens.get(), 'Grace');
  assert.strictEqual(nestedObjLens.get(), 'Grace');
  assert.strictEqual(deepLens.get(), 'Grace');
  assert.deepStrictEqual(objLensSeen, ['Grace']);
  assert.deepStrictEqual(nestedObjLensSeen, ['Grace']);
  assert.deepStrictEqual(deepLensSeen, ['Grace']);
  assert.strictEqual(objTopSeen[0]!.user.name, 'Ada'); // prior snapshot stayed immutable
  assert.strictEqual(objTopSeen[1]!.user.name, 'Grace');

  // Writeback through lens updates backing scoped store
  objLens.set('Linus');
  deepLens.set('Linus');
  assert.strictEqual(obj.get().user.name, 'Linus');
  assert.strictEqual(deep.get().user.name, 'Linus');
  assert.deepStrictEqual(objLensSeen, ['Grace', 'Linus']);
  assert.deepStrictEqual(nestedObjLensSeen, ['Grace', 'Linus']);
  assert.deepStrictEqual(deepLensSeen, ['Grace', 'Linus']);

  uObjLens();
  uNestedObjLens();
  uObjTop();
  uDeepLens();
  uDeepTop();
  assert.strictEqual(subLinkCount(objDep), 0);
  assert.strictEqual(subLinkCount(deepDep), 0);
  assert.deepStrictEqual(objHookEvents, ['watched', 'cleanup', 'unwatched']);
  assert.deepStrictEqual(deepHookEvents, ['watched', 'cleanup', 'unwatched']);
  uObjW();
  uObjU();
  uDeepW();
  uDeepU();

  // Top-level subscribe() on SSR-scoped stores must remain strict no-ops
  const ssrScope = createScope({ mode: 'ssr' });
  const ssrObj = createObjectStore(ssrScope, { a: 1 });
  const ssrDeep = createDeepStore(ssrScope, { a: 1 });
  let ssrCalls = 0;
  const uSsrObj = subscribe(ssrObj, () => {
    ssrCalls++;
  });
  const uSsrDeep = subscribe(ssrDeep, () => {
    ssrCalls++;
  });
  ssrObj.setKey('a', 2);
  ssrDeep.setKey('a', 2);
  assert.strictEqual(ssrCalls, 0);
  assert.strictEqual(subLinkCount((ssrObj as unknown as { _dep: AtomNode<number> })._dep), 0);
  assert.strictEqual(subLinkCount((ssrDeep as unknown as { _dep: AtomNode<number> })._dep), 0);
  uSsrObj();
  uSsrDeep();

  // 2) createDraft() isolation, discard, commit, and STM verifyReads for ObjectStore & DeepStore
  const draftObj = createObjectStore(sc, { user: { name: 'Ada' }, count: 10 });
  const draftDeep = createDeepStore(sc, { user: { name: 'Ada' }, count: 10 });
  const draftObjLens = focus(draftObj, 'user', 'name');
  const draftDeepSel = draftDeep.select((s) => `${s.user.name}:${s.count}`);

  // Discard isolates all store mutations (set, setKey, focus lens)
  const d1 = createDraft(sc);
  d1.set(draftObj, { user: { name: 'DraftObj' }, count: 99 });
  d1.run(() => {
    draftObj.setKey('count', 100);
    draftDeep.setKey('count', 200);
  });
  d1.set(draftObjLens, 'LensDraft');
  assert.deepStrictEqual(d1.get(draftObj), { user: { name: 'LensDraft' }, count: 100 });
  assert.strictEqual(d1.get(draftObjLens), 'LensDraft');
  assert.strictEqual(d1.get(draftDeep).count, 200);
  assert.strictEqual(d1.get(draftDeepSel), 'Ada:200');
  // Live stores remain completely untouched while draft is open
  assert.deepStrictEqual(draftObj.get(), { user: { name: 'Ada' }, count: 10 });
  assert.deepStrictEqual(draftDeep.get(), { user: { name: 'Ada' }, count: 10 });
  d1.discard();
  assert.deepStrictEqual(draftObj.get(), { user: { name: 'Ada' }, count: 10 });
  assert.deepStrictEqual(draftDeep.get(), { user: { name: 'Ada' }, count: 10 });

  // Commit applies atomically and notifies subscribers
  const dObjNotifs: number[] = [];
  const dDeepNotifs: number[] = [];
  const uDObj = draftObj.subscribeField(
    (s) => s.count,
    (v) => dObjNotifs.push(v),
  );
  const uDDeep = draftDeep.subscribeField(
    (s) => s.count,
    (v) => dDeepNotifs.push(v),
  );

  const d2 = createDraft(sc);
  assert.strictEqual(d2.get(draftObj).count, 10);
  assert.strictEqual(d2.get(draftDeep).count, 10);
  d2.run(() => {
    draftObj.setKey('count', 11);
    draftDeep.setKey('count', 12);
  });
  d2.commit({ verifyReads: true });
  assert.strictEqual(draftObj.get().count, 11);
  assert.strictEqual(draftDeep.get().count, 12);
  assert.deepStrictEqual(dObjNotifs, [11]);
  assert.deepStrictEqual(dDeepNotifs, [12]);

  // STM verifyReads detects concurrent live mutation on ObjectStore and DeepStore
  const d3 = createDraft(sc);
  assert.strictEqual(d3.get(draftObj).count, 11);
  d3.set(draftObj, { user: { name: 'Conflicted' }, count: 999 });
  draftObj.setKey('count', 15);
  assert.throws(() => d3.commit({ verifyReads: true }), StmConflictError);
  assert.strictEqual(draftObj.get().count, 15);

  const d4 = createDraft(sc);
  assert.strictEqual(d4.get(draftDeepSel), 'Ada:12');
  d4.set(draftDeep, { user: { name: 'Conflicted' }, count: 999 });
  draftDeep.setKey('count', 25);
  assert.throws(() => d4.commit({ verifyReads: true }), StmConflictError);
  assert.strictEqual(draftDeep.get().count, 25);

  // Committed vs effective Draft base with active OptimisticLayer on ObjectStore.field()
  const countField = draftObj.field('count');
  const optLayer = createOptimisticLayer(sc);
  optLayer.update(countField, (n) => n + 100); // committed: 15, effective: 115
  assert.strictEqual(draftObj.get().count, 115);

  const dCommitted = createDraft(sc, { base: 'committed' });
  const dEffective = createDraft(sc, { base: 'effective' });
  assert.strictEqual(dCommitted.get(draftObj).count, 15);
  assert.strictEqual(dEffective.get(draftObj).count, 115);

  dCommitted.run(() => draftObj.setKey('user', { name: 'Grace' }));
  dEffective.run(() => draftObj.setKey('user', { name: 'StaleEffective' }));

  // Reverting ONLY the optimistic layer must conflict effective draft, NOT committed draft
  optLayer.revert();
  assert.strictEqual(draftObj.get().count, 15);
  assert.throws(() => dEffective.commit({ verifyReads: true }), StmConflictError);
  dCommitted.commit({ verifyReads: true });
  assert.strictEqual(draftObj.get().user.name, 'Grace');
  assert.strictEqual(draftObj.get().count, 15);

  uDObj();
  uDDeep();

  // 3) hydratable(signal, key) with ObjectStore, DeepStore, focus(), and custom WritableSignal
  const srv = createScope({ mode: 'ssr' });
  const srvObj = hydratable(createObjectStore(srv, { theme: 'light', n: 1 }), 'obj');
  const srvDeep = hydratable(createDeepStore(srv, { nested: { flag: false } }), 'deep');
  const srvRoot = srv.atom({ profile: { name: 'Init' } });
  const srvLens = hydratable(focus(srvRoot, 'profile', 'name'), 'userName');

  let customSrvVal = 'srv-0';
  const srvCustom: WritableSignal<string> = {
    get: () => customSrvVal,
    set: (next) => {
      customSrvVal = typeof next === 'function' ? next(customSrvVal) : next;
    },
  };
  hydratable(srvCustom, 'custom', { scope: srv });

  srvObj.setKey('theme', 'dark');
  srvDeep.setKey('nested', { flag: true });
  srvLens.set('Ada');
  srvCustom.set('srv-1');

  const payload = dehydrate(srv);
  assert.deepStrictEqual(payload, {
    obj: { theme: 'dark', n: 1 },
    deep: { nested: { flag: true } },
    userName: 'Ada',
    custom: 'srv-1',
  });

  // Out-of-order client hydration BEFORE registering stores/lenses
  const cli = createScope();
  hydrate(cli, payload);
  assert.strictEqual((cli as ScopeImpl)._hydrated?.size, 4);

  const cliObj = hydratable(createObjectStore(cli, { theme: 'light', n: 0 }), 'obj');
  const cliDeep = hydratable(createDeepStore(cli, { nested: { flag: false } }), 'deep');
  const cliRoot = cli.atom({ profile: { name: '' } });
  const cliLens = hydratable(focus(cliRoot, 'profile', 'name'), 'userName');
  let customCliVal = 'cli-0';
  const cliCustom: WritableSignal<string> = {
    get: () => customCliVal,
    set: (next) => {
      customCliVal = typeof next === 'function' ? next(customCliVal) : next;
    },
  };
  hydratable(cliCustom, 'custom', { scope: cli });

  assert.strictEqual((cli as ScopeImpl)._hydrated, undefined);
  assert.deepStrictEqual(cliObj.get(), { theme: 'dark', n: 1 });
  assert.deepStrictEqual(cliDeep.get(), { nested: { flag: true } });
  assert.strictEqual(cliLens.get(), 'Ada');
  assert.strictEqual(cliRoot.get().profile.name, 'Ada');
  assert.strictEqual(cliCustom.get(), 'srv-1');

  // dehydrate() excludes active optimistic overlays on both ObjectStore.field() and focus()
  const cliLayer = createOptimisticLayer(cli);
  cliLayer.update(cliObj.field('n'), (n) => n + 50);
  cliLayer.update(cliLens, () => 'OptimisticName');
  assert.strictEqual(cliObj.get().n, 51);
  assert.strictEqual(cliLens.get(), 'OptimisticName');
  assert.deepStrictEqual(dehydrate(cli), {
    obj: { theme: 'dark', n: 1 },
    deep: { nested: { flag: true } },
    userName: 'Ada',
    custom: 'srv-1',
  });

  // In-order hydrate() updates committed base and rebases active optimistic overlays
  hydrate(cli, {
    obj: { theme: 'solarized', n: 10 },
    deep: { nested: { flag: false } },
    userName: 'Grace',
  });
  assert.strictEqual(cliObj.get().theme, 'solarized');
  assert.strictEqual(cliObj.get().n, 60); // 10 + 50 optimistic rebase
  assert.strictEqual(cliDeep.get().nested.flag, false);
  assert.strictEqual(cliLens.get(), 'OptimisticName'); // optimistic intent still layered
  cliLayer.revert();
  assert.strictEqual(cliObj.get().n, 10);
  assert.strictEqual(cliLens.get(), 'Grace');

  // Invalid non-signal still throws TypeError
  assert.throws(() => hydratable({} as unknown as WritableSignal<number>, 'bad'), TypeError);
}

function testThrowingErrorReporterIsolation(): void {
  // 1. Throwing onError reporter during effect flush must still drain sibling effects
  //    and rethrow the original effect error.
  {
    const scope = createScope();
    const a = scope.atom(1);
    const seen: number[] = [];
    const reported: string[] = [];

    const stopInspector = attachInspector(scope, {
      onError(err, source) {
        reported.push(`${source}:${err instanceof Error ? err.message : String(err)}`);
        throw new Error('reporter-boom');
      },
    });

    const stop1 = scope.subscribe(a, (v) => {
      if (v === 2) throw new Error('effect-boom');
    });
    const stop2 = scope.subscribe(a, (v) => {
      seen.push(v);
    });

    assert.throws(() => a.set(2), /effect-boom/);
    assert.deepStrictEqual(seen, [2]);
    assert.deepStrictEqual(reported, ['effect:effect-boom']);

    // Scope remains healthy for subsequent writes
    a.set(3);
    assert.deepStrictEqual(seen, [2, 3]);

    stop1();
    stop2();
    stopInspector();
  }

  // 2. Throwing onError reporter during computed evaluation & custom comparator failure
  //    (both standalone read and inside flushScope with sibling effects).
  {
    const scope = createScope();
    const a = scope.atom(1);
    let failEq = false;
    const derived = scope.computed(
      () => {
        const v = a.get();
        if (v === 0) throw new Error('compute-boom');
        return v * 10;
      },
      {
        equals(prev, next) {
          if (failEq) throw new Error('eq-boom');
          return Object.is(prev, next);
        },
      },
    );
    assert.strictEqual(derived.get(), 10);

    const siblingSeen: number[] = [];
    const derivedSeen: number[] = [];
    const reported: string[] = [];
    const stopInspector = attachInspector(scope, {
      onError(err, source) {
        reported.push(`${source}:${err instanceof Error ? err.message : String(err)}`);
        throw new Error('reporter-boom');
      },
    });

    const stopD = scope.subscribe(derived, (v) => derivedSeen.push(v));
    const stopS = scope.subscribe(a, (v) => siblingSeen.push(v));

    // Compute throws during flush while reporter also throws
    assert.throws(() => a.set(0), /compute-boom/);
    assert.deepStrictEqual(siblingSeen, [0]);
    assert.deepStrictEqual(reported, ['compute:compute-boom']);

    // Recovers cleanly when upstream returns to valid input
    a.set(2);
    assert.deepStrictEqual(derivedSeen, [20]);
    assert.deepStrictEqual(siblingSeen, [0, 2]);

    // Comparator throws during flush while reporter also throws
    failEq = true;
    assert.throws(() => a.set(3), /eq-boom/);
    assert.deepStrictEqual(siblingSeen, [0, 2, 3]);
    assert.deepStrictEqual(reported, ['compute:compute-boom', 'compute:eq-boom']);

    // Recovers cleanly once comparator stops throwing
    failEq = false;
    assert.strictEqual(derived.get(), 30);
    a.set(4);
    assert.deepStrictEqual(derivedSeen, [20, 40]);

    stopD();
    stopS();
    stopInspector();
  }

  // 3. Throwing onError reporter during flushHook failure must still drain queued effects.
  {
    const scope = createScope();
    const a = scope.atom(1);
    const seen: number[] = [];
    const reported: string[] = [];
    const stopInspector = attachInspector(scope, {
      onError(err, source) {
        reported.push(`${source}:${err instanceof Error ? err.message : String(err)}`);
        throw new Error('reporter-boom');
      },
    });
    const stopSub = scope.subscribe(a, (v) => seen.push(v));

    assert.throws(() => {
      scope.batch(() => {
        scheduleFlushHook(scope as ScopeImpl, () => {
          throw new Error('hook-boom');
        });
        a.set(2);
      });
    }, /hook-boom/);

    assert.deepStrictEqual(seen, [2]);
    assert.deepStrictEqual(reported, ['flushHook:hook-boom']);

    stopSub();
    stopInspector();
  }
}

function testP0CoreAndSubpathDefectRegressions(): void {
  // 1. Unwatched single-root cache (_r) must clear across watched -> unwatched dynamic dep expansion
  {
    const sc = createScope();
    const a = sc.atom(1);
    const b = sc.atom(10);
    const c = sc.computed(() => (a.get() === 1 ? 100 : b.get()));
    assert.strictEqual(c.get(), 100); // caches _r = a
    const stop = c.subscribe(() => {});
    a.set(2); // watched recompute expands deps to [a, b]
    stop(); // becomes unwatched
    assert.strictEqual(c.get(), 10);
    b.set(999);
    assert.strictEqual(c.get(), 999);
  }

  // 2. propagate() error recovery over a deep diamond DAG stays O(V+E) linear (no 2^D blowup)
  {
    const sc = createScope();
    const a = sc.atom(1);
    let fail = false;
    const errNode = sc.computed(() => {
      const v = a.get();
      if (fail) throw new Error('diamond-boom');
      return v;
    });
    let prev: ReturnType<typeof sc.computed<number>> = errNode;
    for (let i = 0; i < 30; i++) {
      const p = prev;
      const l = sc.computed(() => p.get() + 1);
      const r = sc.computed(() => p.get() + 2);
      prev = sc.computed(() => l.get() + r.get());
    }
    const seen: number[] = [];
    const stop = prev.subscribe((v) => seen.push(v));
    fail = true;
    assert.throws(() => a.set(2), /diamond-boom/);
    fail = false;
    const t0 = performance.now();
    a.set(3);
    const dt = performance.now() - t0;
    stop();
    assert.strictEqual(seen.length, 1);
    assert.ok(dt < 100, `Expected linear diamond recovery, took ${dt.toFixed(1)}ms`);
  }

  // 3. OptimisticLayer.update() remains revertible when a subscriber throws during flush
  {
    const sc = createScope();
    const a = sc.atom(0);
    let throwSub = true;
    const stop = a.subscribe((v) => {
      if (throwSub && v === 1) throw new Error('opt-sub-boom');
    });
    const l = createOptimisticLayer(sc);
    assert.throws(() => l.update(a, (x) => x + 1), /opt-sub-boom/);
    assert.strictEqual(a.get(), 1);
    throwSub = false;
    l.revert();
    assert.strictEqual(a.get(), 0);
    stop();
  }

  // 4. ObjectStore.set(fn) receives committed snapshot and never bakes optimistic field overlays
  {
    const sc = createScope();
    const store = createObjectStore(sc, { name: 'Ada', count: 10 });
    const countField = store.field('count');
    const l = createOptimisticLayer(sc);
    l.update(countField, (n) => n + 5); // base=10, effective=15
    store.set((prev) => {
      assert.strictEqual(prev.count, 10);
      return { ...prev, name: 'Grace' };
    });
    assert.strictEqual(store.get().name, 'Grace');
    assert.strictEqual(store.get().count, 15);
    l.revert();
    assert.strictEqual(store.get().count, 10);
  }

  // 5. linkSub attaches subscriber before firing onWatched hooks; self-removing onWatched does not skip siblings
  {
    const sc = createScope();
    const a = sc.atom(1);
    const c = sc.computed(() => a.get() * 10);
    const events: string[] = [];
    let rmSelf: (() => void) | undefined;
    rmSelf = onWatched(c, () => {
      events.push('w1');
      rmSelf?.();
      const tmp = c.subscribe(() => {});
      tmp();
    });
    const rmW2 = onWatched(c, () => {
      events.push('w2');
    });
    const rmU = onUnwatched(c, () => {
      events.push('unwatched');
    });
    const seen: number[] = [];
    const stop = c.subscribe((v) => seen.push(v));
    assert.deepStrictEqual(events, ['w1', 'w2']);
    a.set(2);
    assert.deepStrictEqual(seen, [20]);
    stop();
    assert.deepStrictEqual(events, ['w1', 'w2', 'unwatched']);
    rmW2();
    rmU();
  }

  // 6. syncFieldChange updates atom._version before flushing store subscribers under OptimisticLayer
  {
    const sc = createScope();
    const store = createObjectStore(sc, { a: 1 });
    const fieldA = store.field('a');
    const unwatchedComp = sc.computed(() => fieldA.get() * 10);
    assert.strictEqual(unwatchedComp.get(), 10);
    let observed = -1;
    const stop = store.subscribe(() => {
      observed = unwatchedComp.get();
    });
    const layer = createOptimisticLayer(sc);
    layer.update(fieldA, (x) => x + 1);
    assert.strictEqual(observed, 20);
    stop();
    layer.revert();
  }

  // 7. OptimisticLayer.settle() rolls back ObjectStore writes & Draft.commit() rolls back atomically on throw
  {
    const sc = createScope();
    const store = createObjectStore(sc, { a: 1, b: 2 });
    const aField = store.field('a');
    const layer = createOptimisticLayer(sc);
    layer.update(aField, (n) => n + 10);
    assert.throws(() => {
      layer.settle(() => {
        store.setKey('b', 99);
        throw new Error('store-settle-boom');
      });
    }, /store-settle-boom/);
    assert.strictEqual(store.get().a, 1);
    assert.strictEqual(store.get().b, 2);

    const x = sc.atom(1);
    let failEq = false;
    const y = sc.atom(10, {
      equals(prev, next) {
        if (failEq) throw new Error('draft-eq-boom');
        return Object.is(prev, next);
      },
    });
    const draft = createDraft(sc);
    draft.set(x, 2);
    draft.set(y, 20);
    failEq = true;
    assert.throws(() => draft.commit(), /draft-eq-boom/);
    failEq = false;
    assert.strictEqual(x.get(), 1);
    assert.strictEqual(y.get(), 10);
  }

  // 8. Collection TopKSignal cache evicts unwatched views beyond bound & clears F_MUTABLE
  {
    const sc = createScope();
    const col = createCollection<{ id: number; score: number }, number>({
      scope: sc,
      getId: (r) => r.id,
      compare: (a, b) => b.score - a.score,
      initial: [{ id: 1, score: 10 }],
    });
    const top1 = col.topK(1);
    assert.strictEqual(((top1 as unknown as { flags: number }).flags & 1) === 0, true);
    const stopTop1 = top1.subscribe(() => {});
    const unwatched2 = col.topK(2);
    for (let k = 3; k <= 90; k++) {
      col.topK(k);
    }
    assert.strictEqual(col.topK(1), top1);
    assert.notStrictEqual(col.topK(2), unwatched2);
    stopTop1();
  }
}

function testP1LifecycleEffectsAndGuards(): void {
  // 1. effect() & scope.effect(): eager execution, dynamic deps, LIFO cleanups, batch coalescing,
  //    early cutoff, self-disposal, SSR no-op, and instrumentation classification ('effect', no onCompute)
  {
    const sc = createScope();
    const flag = sc.atom(true);
    const a = sc.atom(1);
    const b = sc.atom(10);
    const parity = sc.computed(() => a.get() % 2);
    const events: string[] = [];
    const computes: unknown[] = [];
    const errors: Array<{ source: string; msg: string }> = [];
    const stopInsp = attachInspector(sc, {
      onCompute(e) {
        computes.push(e.target);
      },
      onError(err, source) {
        errors.push({ source, msg: err instanceof Error ? err.message : String(err) });
      },
    });

    const stopEff = effect(
      (onCleanup) => {
        const useA = flag.get();
        const v = useA ? parity.get() : b.get();
        events.push(`run:${useA ? 'A' : 'B'}:${v}`);
        onCleanup(() => events.push(`c1:${v}`));
        onCleanup(() => events.push(`c2:${v}`));
        return () => events.push(`ret:${v}`);
      },
      { scope: sc },
    );

    assert.deepStrictEqual(events, ['run:A:1']);
    // Only `parity` computed should have triggered onCompute (NOT the internal effect runner)
    assert.strictEqual(computes.length, 1);
    assert.strictEqual(computes[0], parity);

    // Early cutoff: a=1 -> a=3 keeps parity=1, so effect must NOT re-run
    a.set(3);
    assert.deepStrictEqual(events, ['run:A:1']);

    // Batch coalescing + LIFO cleanup order (returned cleanup runs first, then c2, then c1)
    sc.batch(() => {
      a.set(4);
      a.set(6);
    });
    assert.deepStrictEqual(events, ['run:A:1', 'ret:1', 'c2:1', 'c1:1', 'run:A:0']);

    // Dynamic dependency switch: switch to `b`; mutating `a` must no longer re-run effect
    flag.set(false);
    assert.deepStrictEqual(events.slice(-4), ['ret:0', 'c2:0', 'c1:0', 'run:B:10']);
    assert.strictEqual(subLinkCount(a), 0);
    a.set(7);
    assert.strictEqual(events[events.length - 1], 'run:B:10');

    // Manual dispose runs final cleanups in LIFO order and is idempotent
    stopEff();
    stopEff();
    assert.deepStrictEqual(events.slice(-3), ['ret:10', 'c2:10', 'c1:10']);
    b.set(20);
    assert.strictEqual(events[events.length - 1], 'c1:10');

    // Self-disposal inside effect run + immediate cleanup execution
    const trig = sc.atom(0);
    const selfLog: string[] = [];
    let stopSelf!: () => void;
    stopSelf = sc.effect((onCleanup) => {
      const v = trig.get();
      selfLog.push(`self:${v}`);
      if (v === 1) {
        stopSelf();
        onCleanup(() => selfLog.push('immediate-after-stop'));
      }
      return () => selfLog.push(`ret:${v}`);
    });
    trig.set(1);
    trig.set(2);
    assert.deepStrictEqual(selfLog, ['self:0', 'ret:0', 'self:1', 'immediate-after-stop', 'ret:1']);

    // Effect error classification is 'effect' (not 'compute')
    const boom = sc.atom(false);
    const stopBoom = sc.effect(() => {
      if (boom.get()) throw new Error('user-effect-boom');
    });
    assert.throws(() => boom.set(true), /user-effect-boom/);
    assert.deepStrictEqual(errors, [{ source: 'effect', msg: 'user-effect-boom' }]);
    stopBoom();
    stopInsp();

    // SSR mode effect is a silent no-op
    const ssr = createScope({ mode: 'ssr' });
    let ssrRuns = 0;
    const stopSsr = ssr.effect(() => {
      ssrRuns++;
    });
    assert.strictEqual(ssrRuns, 0);
    stopSsr();
  }

  // 2. scope.dispose() tears down subscriptions, hooks, effects, AtomMap TTLs, SyncBridge, and Inspector
  {
    const sc = createScope();
    const scImpl = sc as ScopeImpl;
    const a = hydratable('dispose-k', 1, { scope: sc });
    const log: string[] = [];
    const rmW = onWatched(a, () => {
      log.push('watched');
      return () => log.push('watch-cleanup');
    });
    const rmU = onUnwatched(a, () => log.push('unwatched'));
    const subSeen: number[] = [];
    sc.subscribe(a, (v) => subSeen.push(v));
    sc.effect((onCleanup) => {
      const v = a.get();
      log.push(`eff:${v}`);
      onCleanup(() => log.push(`eff-clean:${v}`));
    });

    // AtomMap with TTL, SyncBridge, and Inspector should all detach on scope.dispose()
    const map = createAtomMap(sc, () => 0, { ttl: 60_000 });
    map.set('k', 42);
    let bridgeUnsubCount = 0;
    createSyncBridge(sc, {
      push: () => {},
      subscribe: () => () => {
        bridgeUnsubCount++;
      },
    });
    attachInspector(sc, {
      onWrite: () => {},
    });
    assert.ok(scImpl._inst !== undefined);
    assert.strictEqual(sc.disposed, false);

    sc.dispose();
    sc.dispose(); // idempotent
    assert.strictEqual(sc.disposed, true);
    assert.strictEqual(scImpl._inst, undefined);
    assert.strictEqual(bridgeUnsubCount, 1);
    assert.strictEqual(subLinkCount(a), 0);
    assert.ok(log.includes('eff-clean:1'));
    assert.ok(log.includes('watch-cleanup'));
    assert.ok(log.includes('unwatched'));

    // Subsequent writes and subscriptions after dispose are silent no-ops
    let postSubCalls = 0;
    const postStop = sc.subscribe(a, () => postSubCalls++);
    let postEffCalls = 0;
    const postEffStop = sc.effect(() => {
      postEffCalls++;
    });
    a.set(99);
    assert.deepStrictEqual(subSeen, []);
    assert.strictEqual(postSubCalls, 0);
    assert.strictEqual(postEffCalls, 0);
    postStop();
    postEffStop();
    rmW();
    rmU();

    // Disposing scope during initial effect run must not leave orphan subscription
    const sc2 = createScope();
    const x = sc2.atom(1);
    const cleaned: string[] = [];
    sc2.effect((onCleanup) => {
      void x.get();
      onCleanup(() => cleaned.push('ran'));
      sc2.dispose();
    });
    assert.strictEqual(sc2.disposed, true);
    assert.strictEqual(subLinkCount(x), 0);
    assert.deepStrictEqual(cleaned, ['ran']);
  }

  // 3. Cross-scope safety guards for OptimisticLayer, Draft, and SyncBridge
  {
    const scA = createScope();
    const scB = createScope();
    const atomB = scB.atom(1);
    const compB = scB.computed(() => atomB.get() * 2);
    const storeB = createObjectStore(scB, { k: 1 });

    const layerA = createOptimisticLayer(scA);
    assert.throws(() => layerA.update(atomB, (v) => v + 1), /different scope/);

    const draftA = createDraft(scA);
    assert.throws(() => draftA.get(atomB), /different scope/);
    assert.throws(() => draftA.set(atomB, 2), /different scope/);
    assert.throws(() => draftA.get(compB), /different scope/);
    assert.throws(() => draftA.get(storeB), /different scope/);
    assert.throws(() => draftA.set(storeB, { k: 2 }), /different scope/);
    draftA.discard();

    assert.throws(
      () =>
        createSyncBridge(
          scA,
          { push: () => {}, subscribe: () => () => {} },
          { atoms: { foreign: atomB } },
        ),
      /different scope/,
    );
  }

  // 4. Nested scope flush error attribution must not leak across scopes
  {
    const outer = createScope();
    const inner = createScope();
    const outerA = outer.atom(0);
    const innerA = inner.atom(0);
    const outerErrors: string[] = [];
    const innerErrors: string[] = [];

    const stopOuterInsp = attachInspector(outer, {
      onError(_err, source) {
        outerErrors.push(source);
      },
    });
    const stopInnerInsp = attachInspector(inner, {
      onError(_err, source) {
        innerErrors.push(source);
      },
    });

    const stopInnerSub = inner.subscribe(innerA, () => {});
    const stopOuterSub = outer.subscribe(outerA, (v) => {
      if (v === 1) {
        // Trigger a flushHook error in inner scope inside outer's effect
        try {
          inner.batch(() => {
            scheduleFlushHook(inner as ScopeImpl, () => {
              throw new Error('inner-hook-boom');
            });
            innerA.set(1);
          });
        } catch {
          // swallow inner error
        }
        throw new Error('outer-effect-boom');
      }
    });

    assert.throws(() => outerA.set(1), /outer-effect-boom/);
    assert.deepStrictEqual(innerErrors, ['flushHook']);
    assert.deepStrictEqual(outerErrors, ['effect']);

    stopOuterSub();
    stopInnerSub();
    stopOuterInsp();
    stopInnerInsp();
  }
}

async function testP2CollectionsAsyncProtocolDx(): Promise<void> {
  // 1. Collection range(), metadata signals, per-item signals, iterators, and optimistic itemAtom()
  {
    const sc = createScope();
    interface Row {
      id: number;
      score: number;
      active: boolean;
    }
    const col = createCollection<Row, number>({
      scope: sc,
      getId: (r) => r.id,
      compare: (a, b) => b.score - a.score,
      filter: (r) => r.active,
      initial: [
        { id: 1, score: 500, active: true },
        { id: 2, score: 400, active: true },
        { id: 3, score: 300, active: true },
        { id: 4, score: 200, active: true },
        { id: 5, score: 100, active: true },
        { id: 6, score: 50, active: true },
        { id: 7, score: 999, active: false },
      ],
    });

    // Iterators: [Symbol.iterator] & iterSorted yield sorted indexed items; values() yields all
    assert.deepStrictEqual(
      Array.from(col).map((r) => r.id),
      [1, 2, 3, 4, 5, 6],
    );
    assert.strictEqual(Array.from(col.values()).length, 7);

    // Reactive metadata signals
    const sizes: number[] = [];
    const idxSizes: number[] = [];
    const stopSz = col.sizeSignal.subscribe((n) => sizes.push(n));
    const stopIdxSz = col.indexedSizeSignal.subscribe((n) => idxSizes.push(n));
    assert.strictEqual(col.sizeSignal.get(), 7);
    assert.strictEqual(col.indexedSizeSignal.get(), 6);

    // Paginated range(2, 2) => ranks [2, 3] => ids [3, 4]
    const page2 = col.range(2, 2);
    const page2Updates: number[][] = [];
    const stopPage2 = page2.subscribe((rows) => page2Updates.push(rows.map((r) => r.id)));
    assert.deepStrictEqual(
      page2.get().map((r) => r.id),
      [3, 4],
    );

    // Updating item strictly after right boundary (id=6: 50 -> 60) must be O(1) pruned (no emission)
    col.upsert({ id: 6, score: 60, active: true });
    assert.strictEqual(page2Updates.length, 0);

    // Updating item strictly before left boundary without changing rank (id=1: 500 -> 510) is pruned
    col.upsert({ id: 1, score: 510, active: true });
    assert.strictEqual(page2Updates.length, 0);

    // Filtered range
    const evenPage = col.range(1, 2, { filter: (r) => r.id % 2 === 0 });
    assert.deepStrictEqual(
      evenPage.get().map((r) => r.id),
      [4, 6],
    );

    // Per-item signal fires ONLY when its bound key changes
    const item3 = col.item(3);
    const item3Seen: Array<number | undefined> = [];
    const stopItem3 = item3.subscribe((r) => item3Seen.push(r?.score));
    assert.strictEqual(item3.get()?.score, 300);
    col.upsert({ id: 5, score: 110, active: true }); // unrelated key
    assert.deepStrictEqual(item3Seen, []);
    col.upsert({ id: 3, score: 350, active: true });
    assert.deepStrictEqual(item3Seen, [350]);

    // Optimistic itemAtom(id) composes cleanly with OptimisticLayer (rebase + revert + settle)
    const row6Atom = col.itemAtom(6);
    const top2 = col.topK(2);
    const stopTop2 = top2.subscribe(() => {});
    const layer = createOptimisticLayer(sc);
    layer.update(row6Atom, (prev) => ({
      id: 6,
      score: (prev?.score ?? 0) + 1000,
      active: true,
    }));
    // Optimistic score 1060 promotes id=6 straight to rank 0!
    assert.strictEqual(top2.get()[0]!.id, 6);
    assert.strictEqual(col.get(6)?.score, 1060);

    // Server push to id=6 rebases active optimistic intent (200 + 1000 = 1200)
    col.upsert({ id: 6, score: 200, active: true });
    assert.strictEqual(col.get(6)?.score, 1200);
    assert.strictEqual(top2.get()[0]!.id, 6);

    // Failed settle rolls back collection index + Top-K atomically
    assert.throws(() => {
      layer.settle(() => {
        col.upsert({ id: 6, score: 9999, active: true });
        throw new Error('col-settle-boom');
      });
    }, /col-settle-boom/);
    assert.strictEqual(col.get(6)?.score, 200);
    assert.strictEqual(top2.get()[0]!.id, 1);

    // Optimistic insert of missing row + revert removes it cleanly
    const row99Atom = col.itemAtom(99);
    const layer2 = createOptimisticLayer(sc);
    layer2.update(row99Atom, () => ({ id: 99, score: 800, active: true }));
    assert.strictEqual(col.size, 8);
    assert.strictEqual(top2.get()[0]!.id, 99);
    layer2.revert();
    assert.strictEqual(col.size, 7);
    assert.strictEqual(col.has(99), false);

    assert.ok(sizes.includes(8) && sizes.includes(7));
    assert.ok(idxSizes.includes(7) && idxSizes.includes(6));

    stopTop2();
    stopItem3();
    stopPage2();
    stopSz();
    stopIdxSz();
  }

  // 2. @xwire/core/async createResource: race cancellation, refetch, mutate, abort, enabled, SSR hydration
  {
    const sc = createScope();
    const userId = sc.atom(1);
    const signals: AbortSignal[] = [];
    const resolvers: Array<(val: string) => void> = [];
    const rejectors: Array<(err: unknown) => void> = [];

    const res = createResource<string, number>(
      userId,
      (id, { signal }) => {
        signals.push(signal);
        return new Promise<string>((resolve, reject) => {
          resolvers.push(resolve);
          rejectors.push(reject);
        });
      },
      { scope: sc },
    );

    assert.strictEqual(res.status.get(), 'pending');
    assert.strictEqual(res.loading.get(), true);
    assert.strictEqual(signals.length, 1);
    assert.strictEqual(signals[0]!.aborted, false);

    // Source changes before request 1 finishes -> request 1 aborted; stale resolution ignored!
    userId.set(2);
    assert.strictEqual(signals[0]!.aborted, true);
    assert.strictEqual(signals.length, 2);
    resolvers[0]!('stale-user-1');
    await Promise.resolve();
    assert.strictEqual(res.status.get(), 'pending');
    assert.strictEqual(res.data.get(), undefined);

    // Request 2 resolves -> ready!
    resolvers[1]!('user-2');
    await Promise.resolve();
    assert.strictEqual(res.status.get(), 'ready');
    assert.strictEqual(res.data.get(), 'user-2');
    assert.strictEqual(res.loading.get(), false);

    // Manual refetch keeps previousData with isRefetching=true and handles rejection cleanly
    const refetchPromise = res.refetch();
    assert.strictEqual(res.get().isRefetching, true);
    assert.strictEqual(res.data.get(), 'user-2');
    rejectors[2]!(new Error('net-err'));
    await refetchPromise;
    assert.strictEqual(res.status.get(), 'error');
    assert.match((res.error.get() as Error).message, /net-err/);
    assert.strictEqual(res.data.get(), 'user-2');

    // mutate() cancels in-flight fetch and updates data synchronously
    void res.refetch();
    assert.strictEqual(res.loading.get(), true);
    res.mutate('patched-user-2');
    assert.strictEqual(signals[3]!.aborted, true);
    assert.strictEqual(res.status.get(), 'ready');
    assert.strictEqual(res.data.get(), 'patched-user-2');

    // abort() cancels active fetch cleanly
    void res.refetch();
    assert.strictEqual(res.loading.get(), true);
    res.abort();
    assert.strictEqual(signals[4]!.aborted, true);
    assert.strictEqual(res.status.get(), 'ready');

    // scope.dispose() aborts active fetch & stops tracking
    void res.refetch();
    assert.strictEqual(signals[5]!.aborted, false);
    sc.dispose();
    assert.strictEqual(signals[5]!.aborted, true);

    // SSR hydration + enabled gate
    const ssrScope = createScope({ mode: 'ssr' });
    let ssrFetchCount = 0;
    const ssrRes = createResource<string>(
      () => {
        ssrFetchCount++;
        return 'never';
      },
      { scope: ssrScope, key: 'profile', initialValue: 'SSR-Ada' },
    );
    assert.strictEqual(ssrFetchCount, 0);
    assert.strictEqual(ssrRes.data.get(), 'SSR-Ada');
    const snap = dehydrate(ssrScope);
    assert.deepStrictEqual(snap, { profile: 'SSR-Ada' });

    const cliScope = createScope();
    hydrate(cliScope, snap);
    let cliFetchCount = 0;
    const cliRes = createResource<string>(
      () => {
        cliFetchCount++;
        return 'Refetched-Ada';
      },
      { scope: cliScope, key: 'profile' },
    );
    // Hydrated value skips redundant initial fetch
    assert.strictEqual(cliFetchCount, 0);
    assert.strictEqual(cliRes.status.get(), 'ready');
    assert.strictEqual(cliRes.data.get(), 'SSR-Ada');
    await cliRes.refetch();
    assert.strictEqual(cliFetchCount, 1);
    assert.strictEqual(cliRes.data.get(), 'Refetched-Ada');
    cliScope.dispose();
  }

  // 3. Protocol: onPushError + retry, Inspector onLayerEvent, createBroadcastAdapter, createStorageAdapter
  {
    const sc = createScope();
    const a = hydratable('k', 0, { scope: sc });
    const layerEvents: Array<{ action: string; targetCount: number }> = [];
    const stopInsp = attachInspector(sc, {
      onLayerEvent(ev) {
        layerEvents.push({ action: ev.action, targetCount: ev.targetCount });
      },
    });
    const l = createOptimisticLayer(sc);
    l.update(a, (v) => v + 1);
    l.revert();
    const l2 = createOptimisticLayer(sc);
    l2.update(a, (v) => v + 2);
    l2.settle(() => a.set(2));
    assert.deepStrictEqual(layerEvents, [
      { action: 'update', targetCount: 1 },
      { action: 'revert', targetCount: 1 },
      { action: 'update', targetCount: 1 },
      { action: 'settle', targetCount: 1 },
    ]);
    stopInsp();

    // SyncBridge onPushError with retry()
    let attempts = 0;
    let savedRetry: (() => void) | undefined;
    const pushedVals: unknown[] = [];
    const bridge = createSyncBridge(
      sc,
      {
        push(patches) {
          attempts++;
          if (attempts === 1) throw new Error('offline');
          pushedVals.push(patches[0]!.value);
        },
        subscribe: () => () => {},
      },
      {
        onPushError(_err, _patches, retry) {
          savedRetry = retry;
        },
      },
    );
    a.set(10);
    assert.strictEqual(attempts, 1);
    assert.strictEqual(pushedVals.length, 0);
    assert.ok(savedRetry !== undefined);
    savedRetry();
    assert.strictEqual(attempts, 2);
    assert.deepStrictEqual(pushedVals, [10]);
    bridge.dispose();

    // createBroadcastAdapter multi-scope tab sync with echo dedup
    const listenersA = new Set<(ev: { data: unknown }) => void>();
    const listenersB = new Set<(ev: { data: unknown }) => void>();
    const tab1 = createScope();
    const tab2 = createScope();
    const t1Val = hydratable('theme', 'light', { scope: tab1 });
    const t2Val = hydratable('theme', 'light', { scope: tab2 });
    const b1 = createSyncBridge(
      tab1,
      createBroadcastAdapter('ch', {
        createChannel: () => mkTestBroadcastChannel(listenersA, listenersB),
      }),
    );
    const b2 = createSyncBridge(
      tab2,
      createBroadcastAdapter('ch', {
        createChannel: () => mkTestBroadcastChannel(listenersB, listenersA),
      }),
    );
    t1Val.set('dark');
    assert.strictEqual(t2Val.get(), 'dark');
    b1.dispose();
    b2.dispose();

    // createStorageAdapter persistence + hydration + storage event sync
    const mem = new Map<string, string>();
    const storageListeners = new Set<
      (ev: { key?: string | null; newValue?: string | null }) => void
    >();
    const storageLike = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
    };
    const eventTarget = {
      addEventListener: (
        _t: 'storage',
        fn: (ev: { key?: string | null; newValue?: string | null }) => void,
      ) => storageListeners.add(fn),
      removeEventListener: (
        _t: 'storage',
        fn: (ev: { key?: string | null; newValue?: string | null }) => void,
      ) => storageListeners.delete(fn),
    };
    const s1 = createScope();
    const s1Count = hydratable('count', 1, { scope: s1 });
    const sb1 = createSyncBridge(
      s1,
      createStorageAdapter(storageLike, 'app_state', { eventTarget }),
    );
    s1Count.set(77);
    assert.ok(mem.has('app_state'));
    sb1.dispose();

    // New scope hydrates from storage on subscribe and receives external storage events
    const s2 = createScope();
    const s2Count = hydratable('count', 0, { scope: s2 });
    const sb2 = createSyncBridge(
      s2,
      createStorageAdapter(storageLike, 'app_state', { eventTarget }),
    );
    assert.strictEqual(s2Count.get(), 77);
    for (const fn of storageListeners) {
      fn({
        key: 'app_state',
        newValue: JSON.stringify({ __txId: 'other_tab_1', data: { count: 88 } }),
      });
    }
    assert.strictEqual(s2Count.get(), 88);
    sb2.dispose();
    // Ensure StatePatch import used cleanly
    const patchCheck: StatePatch = { key: 'k', value: 1, origin: 'local', txId: 't1' };
    assert.strictEqual(patchCheck.key, 'k');
  }

  // 4. Optics maxEntries LRU eviction + focus(objectStore, ...path) OptimisticLayer + ObjectStore/DeepStore deleteKey
  {
    const sc = createScope();
    const map = createAtomMap<string, number>(sc, () => 0, { eviction: 'none', maxEntries: 2 });
    const k1 = map.get('k1');
    const stopK1 = k1.subscribe(() => {}); // watched -> protected from LRU eviction!
    map.set('k2', 2);
    map.set('k3', 3); // evicts unwatched k2, keeps watched k1 and new k3
    assert.strictEqual(map.has('k1'), true);
    assert.strictEqual(map.has('k2'), false);
    assert.strictEqual(map.has('k3'), true);
    stopK1();

    // focus(objectStore, ...path) lifts cleanly into OptimisticLayer
    const objStore = createObjectStore<{ user: { name: string }; extra?: number }>(sc, {
      user: { name: 'Ada' },
      extra: 42,
    });
    const nameLens = focus(objStore, 'user', 'name');
    const layer = createOptimisticLayer(sc);
    layer.update(nameLens, () => 'Optimistic-Grace');
    assert.strictEqual(nameLens.get(), 'Optimistic-Grace');
    assert.strictEqual(objStore.get().user.name, 'Optimistic-Grace');
    layer.revert();
    assert.strictEqual(objStore.get().user.name, 'Ada');

    // ObjectStore.deleteKey removes own property and notifies field & presence watchers
    const extraSeen: Array<boolean> = [];
    const stopExtra = objStore.subscribeField(
      (s) => 'extra' in s,
      (v) => extraSeen.push(v),
    );
    objStore.deleteKey('extra');
    assert.strictEqual('extra' in objStore.get(), false);
    assert.deepStrictEqual(extraSeen, [false]);
    stopExtra();

    // ObjectStore.deleteKey inside Draft
    objStore.setKey('extra', 100);
    const draft = createDraft(sc);
    draft.run(() => {
      objStore.deleteKey('extra');
      assert.strictEqual('extra' in objStore.get(), false);
    });
    assert.strictEqual(objStore.get().extra, 100);
    draft.commit();
    assert.strictEqual('extra' in objStore.get(), false);

    // DeepStore.deleteKey removes own property and notifies PathTrie selectors
    const deep = createDeepStore<{ a: number; b?: { c: number } }>(sc, { a: 1, b: { c: 5 } });
    const hasB = deep.select((s) => 'b' in s);
    const bVal = deep.select((s) => s.b?.c);
    const bEvents: Array<number | undefined> = [];
    const stopB = bVal.subscribe((v) => bEvents.push(v));
    assert.strictEqual(hasB.get(), true);
    deep.deleteKey('b');
    assert.strictEqual('b' in deep.get(), false);
    assert.strictEqual(hasB.get(), false);
    assert.deepStrictEqual(bEvents, [undefined]);
    stopB();
  }
}

export async function test19OpticsCollectionsObjectCompatEdgeCases(): Promise<void> {
  testOpticsEdgeCasesAndTypes();
  testCollectionsEdgeCases();
  testObjectAndCompatEdgeCases();
  testScopedStoreInteropDraftAndHydratable();
  testThrowingErrorReporterIsolation();
  testP0CoreAndSubpathDefectRegressions();
  testP1LifecycleEffectsAndGuards();
  await testP2CollectionsAsyncProtocolDx();
}
