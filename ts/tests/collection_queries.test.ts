import assert from 'node:assert/strict';
import { testCollectionAtomicity } from './collection_atomicity.test.ts';
import { createScope } from '../packages/core/src/index.ts';
import {
  createQueryCollection,
  createTransactionalCollection,
} from '../packages/core/src/collections/index.ts';
import {
  createDraft,
  createOptimisticLayer,
  StmConflictError,
} from '../packages/core/src/tx/index.ts';

export function testCollectionQueries(): void {
  testCollectionAtomicity();
  type Row = { id: number; rank: number };
  const scope = createScope();
  const options = {
    scope,
    getId: (row: Row) => row.id,
    compare: (a: Row, b: Row) => a.rank - b.rank,
    filter: (row: Row) => row.rank >= 0,
    initial: Array.from({ length: 400 }, (_, i) => ({ id: i, rank: 399 - i })),
  };
  const col = createQueryCollection(options);
  const ids = (rows: readonly Row[]): number[] => rows.map((row) => row.id);
  assert.deepEqual(ids(col.getRange(127, 3)), [272, 271, 270]);
  assert.deepEqual(ids(col.getRange(1, 2, { filter: (r) => r.id % 50 === 0 })), [300, 250]);
  const view = col.range(1, 2);
  const changes: number[][] = [];
  const stop = view.subscribe((rows) => changes.push(ids(rows)));
  col.upsert({ id: 5, rank: 500 });
  assert.equal(changes.length, 0);
  const size = col.sizeSignal;
  const indexed = col.indexedSizeSignal;
  const item = col.getSignal(400);
  const has = col.hasSignal(400);
  scope.batch(() => {
    col.upsert({ id: 400, rank: -1 });
    assert.ok(has.get());
    assert.equal(item.get()?.rank, -1);
    assert.equal(size.get(), 401);
    assert.equal(indexed.get(), 400);
    col.delete(399);
    assert.deepEqual(ids(view.get()), [397, 396]);
  });
  assert.deepEqual(changes, [[397, 396]]);
  col.setFilter();
  col.setCompare((a, b) => b.rank - a.rank);
  assert.equal([...col][0]!.id, 5);
  assert.equal(indexed.get(), 400);
  assert.throws(() =>
    col.setFilter(() => {
      throw new Error('invalid filter');
    }),
  );
  assert.equal([...col.values()].length, 400);
  col.clear();
  assert.equal(indexed.get(), 0);
  assert.equal(size.get(), 0);
  assert.equal(has.get(), false);
  stop();

  // Verify upsertMany preserves O(1) Top-K boundary pruning and per-key O(1) getSignal/hasSignal isolation.
  const fineCol = createQueryCollection<Row, number>({
    scope,
    getId: (r) => r.id,
    compare: (a, b) => a.rank - b.rank,
    initial: Array.from({ length: 200 }, (_, i) => ({ id: i, rank: i })),
  });
  let topCalls = 0;
  const top5 = fineCol.topK(5);
  const stopTop = top5.subscribe(() => {
    topCalls++;
  });
  let k1Evals = 0;
  const k1Sig = fineCol.getSignal(1);
  const k1Derived = scope.computed(() => {
    k1Evals++;
    return k1Sig.get()?.rank;
  });
  const stopK1 = k1Derived.subscribe(() => {});
  assert.equal(k1Derived.get(), 1);
  assert.equal(k1Evals, 1);

  // Small upsertMany strictly outside Top-5 and unrelated to key 1 -> 0 Top-K & 0 key-1 notifications.
  fineCol.upsertMany([
    { id: 150, rank: 155 },
    { id: 160, rank: 165 },
    { id: 250, rank: 250 },
  ]);
  assert.equal(topCalls, 0);
  assert.equal(k1Evals, 1);

  // Mutating key 1 triggers only key 1 (and Top-5 since rank 1 is inside Top-5).
  fineCol.upsert({ id: 1, rank: 2 });
  assert.equal(k1Derived.get(), 2);
  assert.equal(k1Evals, 2);
  assert.equal(topCalls, 1);
  stopK1();
  stopTop();

  const rows = createTransactionalCollection({ ...options, initial: [{ id: 1, rank: 4 }] });
  const optimistic = createOptimisticLayer(scope);
  rows.update(1, (r) => ({ ...r, rank: r.rank + 5 }), optimistic);
  rows.upsert({ id: 2, rank: 8 }, optimistic);
  assert.deepEqual(ids(rows.getRange(0, 5)), [2, 1]);
  rows.upsert({ id: 1, rank: 20 });
  assert.equal(rows.get(1)?.rank, 25);
  const draft = createDraft(scope);
  draft.run(() => {
    rows.delete(1);
    rows.upsert({ id: 3, rank: 3 });
    assert.deepEqual(ids(rows.getRange(0, 5)), [3]);
  });
  assert.deepEqual(ids(rows.getRange(0, 5)), [2, 1]);
  rows.upsert({ id: 4, rank: 99 });
  assert.throws(() => draft.commit({ verifyReads: true }), StmConflictError);
  optimistic.revert();
  assert.deepEqual(ids(rows.getRange(0, 5)), [1, 4]);
  const commit = createDraft(scope);
  commit.run(() => rows.update(1, (r) => ({ ...r, id: 7 })));
  commit.commit();
  assert.deepEqual(ids(rows.getRange(0, 5)), [7, 4]);
}
