import assert from 'node:assert/strict';
import {
  createScope,
  type Atom,
  type Computed,
  type Unsubscribe,
} from '../packages/core/src/index.ts';
import {
  createOptimisticLayer,
  type OptimisticLayer,
} from '../packages/core/src/transactions/index.ts';

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

interface OracleIntent {
  atomIdx: number;
  kind: 'add' | 'mul';
  arg: number;
}

interface ActiveLayer {
  layer: OptimisticLayer;
  intents: OracleIntent[];
}

interface SubState {
  unsub: Unsubscribe;
  lastSeen: number;
  calls: number;
}

export function test21DifferentialReactiveGraphFuzz(): void {
  const rng = createRng(0x5eed_cafe);
  const scope = createScope();

  // 6 base atoms (0..3 numeric values, 4..5 dynamic branch selectors)
  const committed = [1, 2, 3, 4, 0, 1];
  const atoms: Atom<number>[] = committed.map((v) => scope.atom(v));

  const layers: ActiveLayer[] = [];

  function oracleEffective(idx: number): number {
    let val = committed[idx]!;
    for (let i = 0; i < layers.length; i++) {
      const intents = layers[i]!.intents;
      for (let j = 0; j < intents.length; j++) {
        const it = intents[j]!;
        if (it.atomIdx === idx) {
          val = it.kind === 'add' ? val + it.arg : val * it.arg;
        }
      }
    }
    return val;
  }

  // Multi-layer DAG mixing diamonds, early-cutoff modulo nodes, and dynamic branches:
  // Layer 1 (4 nodes)
  const c0 = scope.computed(() => atoms[0]!.get() + atoms[1]!.get());
  const c1 = scope.computed(() => atoms[1]!.get() * 2 - atoms[2]!.get());
  const c2 = scope.computed(() => (atoms[2]!.get() + atoms[3]!.get()) & 3); // frequent early cutoff
  const c3 = scope.computed(() => (atoms[4]!.get() % 2 === 0 ? atoms[0]!.get() : atoms[3]!.get()));

  // Layer 2 (4 nodes: diamonds + dynamic branch switching over Layer 1)
  const c4 = scope.computed(() => c0.get() + c1.get());
  const c5 = scope.computed(() =>
    atoms[5]!.get() % 2 === 0 ? c0.get() + c2.get() : c1.get() + c3.get(),
  );
  const c6 = scope.computed(() => (c2.get() >= 2 ? c3.get() * 3 : c0.get() - c3.get()));
  const c7 = scope.computed(() => (c4.get() + c5.get()) % 7); // early cutoff diamond join

  // Layer 3 (4 top-level outputs)
  const c8 = scope.computed(() => c4.get() + c6.get() + c7.get());
  const c9 = scope.computed(() => (atoms[4]!.get() % 3 === 0 ? c5.get() : c6.get()) + c7.get());
  const c10 = scope.computed(() => c8.get() - c9.get());
  const c11 = scope.computed(() => (c7.get() === 0 ? atoms[2]!.get() : c8.get() + c10.get()));

  const computeds: Computed<number>[] = [c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11];

  function computeOracle(): number[] {
    const a0 = oracleEffective(0);
    const a1 = oracleEffective(1);
    const a2 = oracleEffective(2);
    const a3 = oracleEffective(3);
    const a4 = oracleEffective(4);
    const a5 = oracleEffective(5);

    const o0 = a0 + a1;
    const o1 = a1 * 2 - a2;
    const o2 = (a2 + a3) & 3;
    const o3 = a4 % 2 === 0 ? a0 : a3;

    const o4 = o0 + o1;
    const o5 = a5 % 2 === 0 ? o0 + o2 : o1 + o3;
    const o6 = o2 >= 2 ? o3 * 3 : o0 - o3;
    const o7 = (o4 + o5) % 7;

    const o8 = o4 + o6 + o7;
    const o9 = (a4 % 3 === 0 ? o5 : o6) + o7;
    const o10 = o8 - o9;
    const o11 = o7 === 0 ? a2 : o8 + o10;

    return [o0, o1, o2, o3, o4, o5, o6, o7, o8, o9, o10, o11];
  }

  // Active subscriptions keyed by computed index
  const subs = new Map<number, SubState>();

  function verifyAll(step: number): void {
    const expected = computeOracle();
    // Verify all active subscribers observed the exact oracle value without missing notifications
    for (const [idx, sub] of subs) {
      assert.strictEqual(
        sub.lastSeen,
        expected[idx],
        `step ${step}: subscriber on c${idx} saw ${sub.lastSeen}, expected ${expected[idx]}`,
      );
    }
    // Verify all watched AND unwatched computeds match oracle
    for (let i = 0; i < computeds.length; i++) {
      assert.strictEqual(
        computeds[i]!.get(),
        expected[i],
        `step ${step}: computed c${i}.get() drifted from oracle`,
      );
    }
  }

  for (let step = 0; step < 400; step++) {
    const action = rng() % 10;

    if (action <= 2) {
      // Single committed atom write
      const idx = rng() % atoms.length;
      const nextVal = (rng() % 21) - 10;
      committed[idx] = nextVal;
      atoms[idx]!.set(nextVal);
    } else if (action <= 4) {
      // Batched multi-atom writes (glitch-freedom check: each subscriber fires at most once per batch)
      const beforeCalls = new Map<number, number>();
      for (const [idx, s] of subs) beforeCalls.set(idx, s.calls);

      const writes = 2 + (rng() % 4);
      scope.batch(() => {
        for (let w = 0; w < writes; w++) {
          const idx = rng() % atoms.length;
          const nextVal = (rng() % 21) - 10;
          committed[idx] = nextVal;
          atoms[idx]!.set(nextVal);
        }
      });

      for (const [idx, s] of subs) {
        const delta = s.calls - (beforeCalls.get(idx) ?? 0);
        assert.ok(
          delta <= 1,
          `step ${step}: glitch detected on c${idx} (${delta} notifications in one batch)`,
        );
      }
    } else if (action <= 6) {
      // Toggle subscription on a computed node (watched <-> unwatched churn)
      const idx = rng() % computeds.length;
      const existing = subs.get(idx);
      if (existing !== undefined) {
        existing.unsub();
        subs.delete(idx);
      } else {
        const currentVal = computeds[idx]!.get();
        const state: SubState = {
          unsub: () => {},
          lastSeen: currentVal,
          calls: 0,
        };
        state.unsub = computeds[idx]!.subscribe((v) => {
          state.lastSeen = v;
          state.calls++;
        });
        subs.set(idx, state);
      }
    } else if (action === 7 && layers.length < 4) {
      // Push a new optimistic layer with 1-2 intents
      const layer = createOptimisticLayer(scope);
      const intents: OracleIntent[] = [];
      const n = 1 + (rng() % 2);
      for (let i = 0; i < n; i++) {
        const atomIdx = rng() % 4; // numeric atoms 0..3
        if ((rng() & 1) === 0) {
          const arg = (rng() % 7) - 3;
          intents.push({ atomIdx, kind: 'add', arg });
          layer.update(atoms[atomIdx]!, (v) => v + arg);
        } else {
          const arg = (rng() % 3) - 1; // -1, 0, 1 (bounded growth)
          intents.push({ atomIdx, kind: 'mul', arg });
          layer.update(atoms[atomIdx]!, (v) => v * arg);
        }
      }
      layers.push({ layer, intents });
    } else if (action === 8 && layers.length > 0) {
      // Surgical revert of an arbitrary active optimistic layer
      const pick = rng() % layers.length;
      const removed = layers.splice(pick, 1)[0]!;
      removed.layer.revert();
    } else if (action === 9 && layers.length > 0) {
      // Atomic settle of an active optimistic layer with new committed server values
      const pick = rng() % layers.length;
      const target = layers.splice(pick, 1)[0]!;
      const updates: [number, number][] = [];
      const seenIdx = new Set<number>();
      for (const it of target.intents) {
        if (!seenIdx.has(it.atomIdx)) {
          seenIdx.add(it.atomIdx);
          updates.push([it.atomIdx, (rng() % 15) - 7]);
        }
      }
      target.layer.settle(() => {
        for (const [idx, val] of updates) {
          committed[idx] = val;
          atoms[idx]!.set(val);
        }
      });
    }

    verifyAll(step);
  }

  // Clean teardown
  while (layers.length > 0) {
    layers.pop()!.layer.revert();
  }
  verifyAll(400);
  for (const sub of subs.values()) sub.unsub();
  subs.clear();
  verifyAll(401);
}
