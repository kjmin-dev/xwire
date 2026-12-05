import type { StatePatch } from './index.ts';

export function remember(ids: Set<string>, txId: string): void {
  ids.add(txId);
  if (ids.size > 64) ids.delete(ids.values().next().value!);
}

export class TransactionHistory {
  readonly sent: Set<string> = new Set();
  readonly received: Set<string> = new Set();

  accept(patches: readonly StatePatch[]): readonly StatePatch[] {
    const fresh = patches.filter(({ txId }) => !this.sent.has(txId) && !this.received.has(txId));
    for (const txId of new Set(fresh.map((p) => p.txId))) remember(this.received, txId);
    return fresh;
  }
}
