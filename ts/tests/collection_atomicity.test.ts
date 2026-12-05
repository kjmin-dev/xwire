import assert from 'node:assert/strict';
import { createQueryCollection } from '../packages/core/src/collections/index.ts';

interface Row {
  id: number;
  rank: number;
}

export function testCollectionAtomicity(): void {
  let rejectRank: number | undefined;
  const col = createQueryCollection({
    getId: (row: Row) => row.id,
    compare: (a, b) => {
      if (a.rank === rejectRank || b.rank === rejectRank) throw Error('rank');
      return a.rank - b.rank;
    },
  });
  const size = col.sizeSignal;
  const window = col.range(0, 1000);
  const changes: (readonly Row[])[] = [];
  const stop = window.subscribe((value) => changes.push(value));
  const initial = Array.from({ length: 400 }, (_, id) => ({ id, rank: id }));

  rejectRank = 1;
  assert.throws(() => col.insertMany(initial), /rank/);
  assert.deepEqual([col.size, col.indexedSize, size.get(), changes.length], [0, 0, 0, 0]);
  rejectRank = undefined;
  col.insertMany(initial);
  assert.deepEqual(changes, [initial]);

  rejectRank = -1;
  assert.throws(
    () =>
      col.upsertMany([
        { id: 0, rank: 2000 },
        { id: 401, rank: -1 },
      ]),
    /rank/,
  );
  assert.throws(() => col.update(0, { id: 1, rank: -1 }), /rank/);
  assert.throws(() => col.upsert({ id: 280, rank: -1 }), /rank/);
  assert.deepEqual([...col], initial);
  assert.deepEqual(window.get(), initial);
  assert.deepEqual(
    [col.get(0), col.get(1), col.get(401), changes.length],
    [initial[0], initial[1], undefined, 1],
  );

  // A nested, successful mutation survives rejection of the outer staged update.
  assert.throws(
    () =>
      col.update(0, (old) => {
        col.upsert({ id: 500, rank: 500 });
        return { ...old, id: 1 };
      }),
    /changed/,
  );
  assert.equal(col.get(500)?.rank, 500);
  assert.equal(col.get(0), initial[0]);
  stop();

  // Moves across block boundaries, including a split of the old item's own block.
  rejectRank = undefined;
  const expected = new Map(initial.map((row) => [row.id, row]));
  expected.set(500, { id: 500, rank: 500 });
  for (let i = 0; i < 1800; i++) {
    const id = (i * 163) % 700;
    const item = { id, rank: (i * 127) % 23 };
    col.upsert(item);
    expected.set(id, item);
    if (i % 50 === 0) {
      assert.deepEqual(
        [...col],
        [...expected.values()].toSorted((a, b) => a.rank - b.rank || a.id - b.id),
      );
    }
  }
}
