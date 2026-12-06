import assert from 'node:assert/strict';
import { scoped, type ReactiveScope } from '@zwire/core';
import { createQueryCollection, createTransactionalCollection } from '@zwire/core/collections';
import { hydratable } from '@zwire/core/protocol';
import { resource } from '@zwire/core/resource';
import { createOptimisticLayer } from '@zwire/core/tx';
import type { Mounted } from './transactions.ts';

export interface Order {
  id: number;
  qty: number;
}

/** What each adapter's fixture component hands back for the test to drive. */
export interface FlowActions {
  setOffset(offset: number): void;
  refetch(): void;
  mutate(name: string): void;
}

interface Gate {
  resolve(name: string): void;
  reject(reason: unknown): void;
}

/** Per-scope state, including a keyed atom that hydration must fill before the first read. */
export const flowModel = scoped((scope) => ({
  title: hydratable('title', 'default', { scope }),
}));

/** Formats the reactive fields every adapter's flow component renders. */
export function describeFlow(view: {
  top: readonly Order[];
  page: readonly Order[];
  item: Order | undefined;
  size: number;
  ledger: readonly Order[];
  status: string;
  data: string | undefined;
  error: unknown;
  pending: boolean;
  title: string;
}): string {
  const ids = (rows: readonly Order[]): string => rows.map((row) => row.id).join();
  return [
    `top=${ids(view.top)}`,
    `page=${ids(view.page)}`,
    `item=${view.item?.qty ?? '-'}`,
    `size=${view.size}`,
    `ledger=${ids(view.ledger)}`,
    `profile=${view.status}:${view.data ?? '-'}:${
      view.error === undefined ? 'ok' : (view.error as Error).message
    }:${view.pending ? 'busy' : 'idle'}`,
    `title=${view.title}`,
  ].join(' ');
}

/** Exercises collections, a lazy resource and hydration against each mounted component. */
export function flowFixture(scope: ReactiveScope) {
  const byQty = (a: Order, b: Order): number => b.qty - a.qty || a.id - b.id;
  const orders = createQueryCollection<Order, number>({
    scope,
    getId: (order) => order.id,
    compare: byQty,
    initial: [
      { id: 1, qty: 10 },
      { id: 2, qty: 30 },
      { id: 3, qty: 20 },
    ],
  });
  const ledger = createTransactionalCollection<Order, number>({
    scope,
    getId: (order) => order.id,
    compare: byQty,
    initial: [{ id: 7, qty: 1 }],
  });
  const gates: Gate[] = [];
  const profile = resource(
    () =>
      new Promise<string>((resolve, reject) => {
        gates.push({ resolve, reject });
      }),
    { scope, lazy: true },
  );
  let actions: FlowActions;
  return {
    scope,
    orders,
    ledger,
    profile,
    /** The dehydrated snapshot the component tree hydrates from. */
    state: { title: 'hydrated' },
    expose(value: FlowActions): void {
      actions = value;
    },
    async exercise(view: Mounted): Promise<void> {
      const shows = async (expected: string, change?: () => void): Promise<void> => {
        await view.apply(change);
        assert.strictEqual(view.text(), expected);
      };
      const rest = 'profile=pending:-:ok:busy title=hydrated';
      // Hydration ran before the first read; subscribing started the lazy resource
      await shows(`top=2,3 page=2,3 item=10 size=3 ledger=7 ${rest}`);
      assert.strictEqual(gates.length, 1);

      // Collections: Top-K, a moving window, one row and the size
      await shows(`top=1,2 page=1,2 item=40 size=3 ledger=7 ${rest}`, () => {
        orders.update(1, { qty: 40 });
      });
      await shows(`top=1,2 page=2,3 item=40 size=3 ledger=7 ${rest}`, () => actions.setOffset(1));
      await shows(`top=1,2 page=2,3 item=40 size=4 ledger=7 ${rest}`, () => {
        orders.insert({ id: 4, qty: 5 });
      });
      await shows(`top=1,2 page=3,4 item=40 size=4 ledger=7 ${rest}`, () => actions.setOffset(2));

      // A transactional collection takes optimistic rows through a layer
      const layer = createOptimisticLayer(scope);
      await shows(`top=1,2 page=3,4 item=40 size=4 ledger=8,7 ${rest}`, () => {
        ledger.upsert({ id: 8, qty: 9 }, layer);
      });
      await shows(`top=1,2 page=3,4 item=40 size=4 ledger=7 ${rest}`, () => layer.revert());

      // Resource: first value, refresh keeping the last value, failure keeping it too, mutate
      const lists = 'top=1,2 page=3,4 item=40 size=4 ledger=7';
      await shows(`${lists} profile=ready:Ada:ok:idle title=hydrated`, () => {
        gates.shift()!.resolve('Ada');
      });
      await shows(`${lists} profile=refreshing:Ada:ok:busy title=hydrated`, () => {
        actions.refetch();
      });
      await shows(`${lists} profile=error:Ada:offline:idle title=hydrated`, () => {
        gates.shift()!.reject(new Error('offline'));
      });
      await shows(`${lists} profile=ready:Grace:ok:idle title=hydrated`, () => {
        actions.mutate('Grace');
      });

      // The same snapshot object is never applied twice to a scope
      await shows(`${lists} profile=ready:Grace:ok:idle title=edited`, () => {
        flowModel(scope).title.set('edited');
      });
      await view.unmount();
      assert.strictEqual(gates.length, 0);
    },
  };
}
