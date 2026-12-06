import assert from 'node:assert/strict';
import fs from 'node:fs';
import { atom, type ReactiveScope, type ReadableSignal, type WritableSignal } from '@zwire/core';
import { createCollection } from '@zwire/core/collections';
import type { OptimisticTx } from '@zwire/core/tx';

/** The framework-independent part of the `/tx` handles: methods are stable in every adapter. */
export interface ComponentActions {
  layer: {
    update<T>(signal: WritableSignal<T>, updater: (prev: T) => T): void;
    settle(serverUpdate?: () => void): void;
    revert(): void;
  };
  draft: {
    get<T>(signal: ReadableSignal<T>): T;
    set<T>(signal: WritableSignal<T>, next: T | ((prev: T) => T)): void;
    commit(options?: { verifyReads?: boolean }): void;
    discard(): void;
  };
  action: {
    run(add: number): void;
    runAsync(add: number): Promise<number>;
    reset(): void;
  };
  set: (value: number) => void;
}

/** What the mounted component currently shows, plus a way to change state and re-render. */
export interface Mounted {
  text: () => string;
  /** Runs `change` (if any) the way the framework expects updates, then flushes rendering. */
  apply: (change?: () => void) => Promise<void>;
  unmount: () => Promise<void>;
}

interface Gate {
  resolve: (value: number) => void;
  reject: (reason: unknown) => void;
}

/** Formats the reactive fields every adapter's fixture component renders. */
export function describeState(state: {
  value: number;
  top: readonly number[];
  active: boolean;
  draft: number | undefined;
  pending: boolean;
  error: unknown;
}): string {
  return [
    state.value,
    state.top.join(),
    state.active ? 'layer' : 'idle',
    state.draft ?? '-',
    state.pending ? 'pending' : 'settled',
    state.error === undefined ? 'ok' : (state.error as Error).message,
  ].join('|');
}

/** Exercises the same public workflow against each framework's mounted component. */
export function transactionFixture(scope: ReactiveScope) {
  const count = atom(1, { scope: scope });
  const rows = createCollection({
    scope,
    getId: (row: number) => row,
    compare: (a, b) => b - a,
    initial: [2, 1],
  });
  let actions: ComponentActions;
  const gates: Gate[] = [];
  const settled: number[] = [];
  return {
    scope,
    count,
    rows,
    /** Applies the optimistic edit, then waits for the test to answer for the server. */
    actionFn: (tx: OptimisticTx, add: number): Promise<number> => {
      tx.update(count, (n) => n + add);
      return new Promise<number>((resolve, reject) => {
        gates.push({ resolve, reject });
      });
    },
    actionOptions: {
      settle(result: number): void {
        settled.push(result);
        count.set(result);
      },
    },
    expose(value: ComponentActions): void {
      actions = value;
    },
    async exercise(view: Mounted): Promise<void> {
      const { layer, draft, action } = actions;
      const shows = async (expected: string, change?: () => void): Promise<void> => {
        await view.apply(change);
        assert.strictEqual(view.text(), expected);
      };
      await shows('1|2|idle|-|settled|ok');
      await shows('3|2|idle|-|settled|ok', () => actions.set(3));

      // Layer: opened by the first update, reused until settle or revert
      await shows('5|2|layer|-|settled|ok', () => {
        layer.update(count, (n) => n + 1);
        layer.update(count, (n) => n + 1);
      });
      await shows('4|2|idle|-|settled|ok', () => layer.settle(() => count.set(4)));
      // With no layer open the authoritative write still lands
      await shows('6|2|idle|-|settled|ok', () => {
        layer.settle(() => count.set(6));
        layer.revert();
      });
      await shows('12|2|layer|-|settled|ok', () => layer.update(count, (n) => n * 2));
      await shows('6|2|idle|-|settled|ok', () => layer.revert());

      // Draft: opened by set, isolated until commit, reactive through `get`
      assert.strictEqual(draft.get(count), 6);
      await shows('6|2|idle|7|settled|ok', () => {
        draft.set(count, 7);
        assert.strictEqual(draft.get(count), 7);
        assert.strictEqual(count.get(), 6);
      });
      await shows('6|2|idle|8|settled|ok', () => draft.set(count, (n) => n + 1));
      await shows('8|2|idle|-|settled|ok', () => draft.commit());
      await shows('8|2|idle|-|settled|ok', () => {
        draft.set(count, 0);
        draft.discard();
      });

      // Action: optimistic edit while pending, settled atomically with the result
      let call!: Promise<number>;
      await shows('10|2|idle|-|pending|ok', () => {
        call = action.runAsync(2);
      });
      await view.apply(() => gates.shift()!.resolve(20));
      assert.strictEqual(await call, 20);
      await shows('20|2|idle|-|settled|ok');
      assert.deepStrictEqual(settled, [20]);

      // A failed call reverts its layer; `run` reports through `error` instead of throwing
      await shows('21|2|idle|-|pending|ok', () => action.run(1));
      await view.apply(() => gates.shift()!.reject(new Error('offline')));
      await shows('20|2|idle|-|settled|offline');
      await shows('20|2|idle|-|settled|ok', () => action.reset());

      // Parallel calls each hold their own layer and rebase in creation order
      let first!: Promise<number>;
      let second!: Promise<number>;
      await shows('31|2|idle|-|pending|ok', () => {
        first = action.runAsync(1);
        second = action.runAsync(10);
      });
      await view.apply(() => gates.shift()!.resolve(21));
      assert.strictEqual(await first, 21);
      await shows('31|2|idle|-|pending|ok');
      await view.apply(() => gates.shift()!.resolve(31));
      assert.strictEqual(await second, 31);
      await shows('31|2|idle|-|settled|ok');
      await shows('31|7|idle|-|settled|ok', () => rows.insert(7));

      // Left open for unmount: a layer, a draft, and a call still in flight
      let afterUnmount!: Promise<number>;
      await view.apply(() => {
        layer.update(count, (n) => n + 100);
        draft.set(count, 0);
        afterUnmount = action.runAsync(1000);
      });
      assert.strictEqual(count.get(), 1131);
      await view.unmount();

      // Unmount reverts the layer and discards the draft, but the request runs to completion
      assert.strictEqual(count.get(), 1031);
      assert.throws(
        () => layer.update(count, (n) => n),
        /useOptimisticLayer\(\): handle used after/,
      );
      assert.throws(() => draft.set(count, 1), /useDraft\(\): handle used after unmount/);
      gates.shift()!.resolve(40);
      assert.strictEqual(await afterUnmount, 40);
      assert.strictEqual(count.get(), 40);
      assert.deepStrictEqual(settled, [20, 21, 31, 40]);
      assert.strictEqual(gates.length, 0);
    },
  };
}

function readController(fw: string): string {
  return fs.readFileSync(
    new URL(`../../packages/adapters/${fw}/src/tx-controller.ts`, import.meta.url),
    'utf8',
  );
}

/** Every adapter ships a private copy of the controller; the copies must never drift. */
export function assertControllerCopiesMatch(): void {
  const reference = readController('react');
  for (const fw of ['vue', 'solid', 'svelte']) {
    assert.strictEqual(
      readController(fw),
      reference,
      `${fw}/src/tx-controller.ts differs from react's`,
    );
  }
}
