import assert from 'node:assert/strict';
import type { ReactiveScope } from '@zwire/core';
import { createCollection } from '@zwire/core/collections';
import type { Draft, OptimisticLayer } from '@zwire/core/tx';

export interface ComponentActions {
  layer(): OptimisticLayer;
  draft(): Draft;
  set(value: number): void;
}

/** Exercises the same public workflow against each framework's mounted component. */
export function transactionFixture(scope: ReactiveScope) {
  const count = scope.atom(1);
  const rows = createCollection({
    scope,
    getId: (row: number) => row,
    compare: (a, b) => b - a,
    initial: [2, 1],
  });
  let actions: ComponentActions;
  let pendingDraft: Draft;
  return {
    scope,
    count,
    rows,
    expose(value: ComponentActions): void {
      actions = value;
    },
    exercise(): void {
      actions.set(3);
      const first = actions.layer();
      assert.strictEqual(actions.layer(), first);
      first.update(count, (n) => n + 1);
      first.settle(() => count.set(4));
      const second = actions.layer();
      assert.notStrictEqual(first, second);
      second.update(count, (n) => n * 2);
      const draft = actions.draft();
      draft.set(count, 5);
      draft.commit();
      assert.strictEqual(count.get(), 10);
      pendingDraft = actions.draft();
      assert.notStrictEqual(pendingDraft, draft);
      pendingDraft.set(count, 12);
      rows.insert(7);
    },
    verifyUnmount(): void {
      assert.strictEqual(count.get(), 5);
      assert.strictEqual(pendingDraft.closed, true);
      assert.throws(() => actions.layer(), /disposed/);
      assert.throws(() => actions.draft(), /disposed/);
    },
  };
}
