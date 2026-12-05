import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createScope } from '../packages/core/src/index.ts';
import {
  StmConflictError,
  createDraft,
  createOptimisticLayer,
  type OptimisticLayer,
} from '../packages/core/src/tx/index.ts';
import {
  createQueryCollection,
  createTransactionalCollection,
} from '../packages/core/src/collections/index.ts';
import {
  createSyncBridge,
  dehydrate,
  hydratable,
  hydrate,
  type StatePatch,
} from '../packages/core/src/protocol/index.ts';

interface OptimisticOp {
  op:
    | 'layer_add'
    | 'server_set'
    | 'server_set_fail'
    | 'layer_revert'
    | 'layer_settle'
    | 'layer_settle_fail'
    | 'assert';
  layer?: string;
  delta?: number;
  reject?: number;
  mul?: number;
  value?: number;
  serverValue?: number;
  expected?: number;
}

interface OptimisticCase {
  name: string;
  initial: number;
  ops: OptimisticOp[];
}

interface StmDraftCase {
  name: string;
  initial: number;
  optimisticDelta: number;
  expectedCommittedRead: number;
  expectedEffectiveRead: number;
  draftWriteDelta: number;
  concurrentServerWrite: number;
  expectedAfterConflictEffective: number;
  expectedAfterCleanCommitEffective: number;
}

interface CollectionRow {
  id: number;
  score: number;
  active: boolean;
}

interface CollectionMutation {
  op: 'upsert' | 'delete';
  item?: CollectionRow;
  id?: number;
}

interface CollectionCase {
  name: string;
  k: number;
  window: { offset: number; limit: number; initialIds: number[]; finalIds: number[] };
  minScore: number;
  initial: CollectionRow[];
  expectedInitialTopK: number[];
  mutations: CollectionMutation[];
  expectedFinalTopK: number[];
}

type ScoredRow = [number, number];
interface ConformanceSpec {
  collectionTransaction: {
    initial: ScoredRow[];
    optimisticDelete: number;
    optimisticInsert: ScoredRow;
    authoritativeUpsert: ScoredRow;
    draftDelete: number;
    speculativeIds: number[];
    revertedIds: number[];
    committedIds: number[];
  };
  version: number;
  optimisticRebaseCases: OptimisticCase[];
  stmDraftCases: StmDraftCase[];
  collectionTopKCases: CollectionCase[];
  bridgeReplay: {
    initial: Record<string, number>;
    steps: (
      | { write: { key: string; value: number } }
      | { deliver: StatePatch[] }
      | { expect: Record<string, number> }
    )[];
    expectedPushIds: string[];
  };
  wireFixtures: {
    unsignedJson: string;
    signedJson: string;
    hydratedJson: string;
    statePatchesJson: string;
    nestedEscapedJson: string;
  };
}

export function test20CrossLanguageConformanceSpec(): void {
  const specRaw = readFileSync(new URL('../../spec/conformance.json', import.meta.url), 'utf8');
  const crateCopyRaw = readFileSync(
    new URL('../../rust/crates/zwire/tests/conformance.json', import.meta.url),
    'utf8',
  );
  assert.strictEqual(
    crateCopyRaw.replace(/\r\n/g, '\n'),
    specRaw.replace(/\r\n/g, '\n'),
    'rust/crates/zwire/tests/conformance.json drifted from spec/conformance.json',
  );
  const spec = JSON.parse(specRaw) as ConformanceSpec;

  // 1. Optimistic Rebase & Surgical Rollback vectors
  for (const tc of spec.optimisticRebaseCases) {
    const scope = createScope();
    const a = scope.atom(tc.initial);
    const layers = new Map<string, OptimisticLayer>();

    for (const op of tc.ops) {
      if (op.op === 'layer_add') {
        const name = op.layer!;
        let layer = layers.get(name);
        if (layer === undefined) {
          layer = createOptimisticLayer(scope);
          layers.set(name, layer);
        }
        if (op.delta !== undefined) {
          const d = op.delta;
          layer.update(a, (v) => {
            if (v === op.reject) throw new Error('Rejected rebase');
            return v + d;
          });
        } else if (op.mul !== undefined) {
          const m = op.mul;
          layer.update(a, (v) => v * m);
        }
      } else if (op.op === 'server_set_fail') {
        assert.throws(() => a.set(op.value!), /Rejected rebase/);
      } else if (op.op === 'server_set') {
        a.set(op.value!);
      } else if (op.op === 'layer_revert') {
        layers.get(op.layer!)!.revert();
      } else if (op.op === 'layer_settle') {
        const sv = op.serverValue!;
        layers.get(op.layer!)!.settle(() => a.set(sv));
      } else if (op.op === 'layer_settle_fail') {
        const sv = op.serverValue!;
        assert.throws(() => {
          layers.get(op.layer!)!.settle(() => {
            a.set(sv);
            throw new Error('simulated server failure');
          });
        }, /simulated server failure/);
      } else if (op.op === 'assert') {
        assert.strictEqual(a.get(), op.expected, `conformance optimistic case '${tc.name}'`);
      }
    }
  }

  // 2. STM Draft Base Modes & Read-Set Conflict Detection vectors
  for (const tc of spec.stmDraftCases) {
    const scope = createScope();
    const a = scope.atom(tc.initial);
    const layer = createOptimisticLayer(scope);
    layer.update(a, (v) => v + tc.optimisticDelta);

    const committedDraft = createDraft(scope, { base: 'committed' });
    const effectiveDraft = createDraft(scope, { base: 'effective' });
    assert.strictEqual(
      committedDraft.get(a),
      tc.expectedCommittedRead,
      `conformance stm '${tc.name}' committed read`,
    );
    assert.strictEqual(
      effectiveDraft.get(a),
      tc.expectedEffectiveRead,
      `conformance stm '${tc.name}' effective read`,
    );
    effectiveDraft.discard();

    committedDraft.set(a, committedDraft.get(a) + tc.draftWriteDelta);
    // Concurrent server write invalidates committedDraft's read-set
    a.set(tc.concurrentServerWrite);
    assert.throws(
      () => committedDraft.commit({ verifyReads: true }),
      StmConflictError,
      `conformance stm '${tc.name}' conflict`,
    );
    assert.strictEqual(
      a.get(),
      tc.expectedAfterConflictEffective,
      `conformance stm '${tc.name}' effective value after conflict`,
    );

    // Clean verified commit succeeds and rebases active optimistic layer on top
    const cleanDraft = createDraft(scope, { base: 'committed' });
    cleanDraft.set(a, cleanDraft.get(a) + tc.draftWriteDelta);
    cleanDraft.commit({ verifyReads: true });
    assert.strictEqual(
      a.get(),
      tc.expectedAfterCleanCommitEffective,
      `conformance stm '${tc.name}' effective value after clean commit`,
    );
  }

  // 3. Deterministic Filtered + Sorted Top-K Collection vectors
  for (const tc of spec.collectionTopKCases) {
    const scope = createScope();
    const col = createQueryCollection<CollectionRow, number>({
      scope,
      getId: (r) => r.id,
      compare: (x, y) => y.score - x.score,
      filter: (r) => r.active && r.score >= tc.minScore,
      initial: tc.initial,
    });
    const topK = col.topK(tc.k);
    const window = col.range(tc.window.offset, tc.window.limit);
    assert.deepEqual(
      window.get().map((row) => row.id),
      tc.window.initialIds,
    );
    assert.deepStrictEqual(
      topK.get().map((r) => r.id),
      tc.expectedInitialTopK,
      `conformance collection '${tc.name}' initial topK`,
    );

    for (const m of tc.mutations) {
      if (m.op === 'upsert') col.upsert(m.item!);
      else if (m.op === 'delete') col.delete(m.id!);
    }

    assert.deepEqual(
      window.get().map((row) => row.id),
      tc.window.finalIds,
    );
    assert.deepStrictEqual(
      topK.get().map((r) => r.id),
      tc.expectedFinalTopK,
      `conformance collection '${tc.name}' final topK`,
    );
  }

  const scenario = spec.collectionTransaction;
  const market = createScope();
  const rows = createTransactionalCollection<ScoredRow>({
    scope: market,
    getId: ([id]) => id,
    compare: (a, b) => b[1] - a[1],
    initial: scenario.initial,
  });
  const ids = () => rows.getRange(0, 10).map(([id]) => id);
  const reservation = createOptimisticLayer(market);
  rows.delete(scenario.optimisticDelete, reservation);
  rows.upsert(scenario.optimisticInsert, reservation);
  assert.deepEqual(ids(), scenario.speculativeIds);
  const pending = createDraft(market);
  pending.run(() => rows.delete(scenario.draftDelete));
  rows.upsert(scenario.authoritativeUpsert);
  assert.throws(() => pending.commit({ verifyReads: true }), StmConflictError);
  assert.deepEqual(ids(), scenario.speculativeIds);
  reservation.revert();
  assert.deepEqual(ids(), scenario.revertedIds);
  const clean = createDraft(market);
  clean.run(() => rows.delete(scenario.draftDelete));
  clean.commit({ verifyReads: true });
  assert.deepEqual(ids(), scenario.committedIds);

  const replayScope = createScope();
  const replay = spec.bridgeReplay;
  const atoms = new Map(
    Object.entries(replay.initial).map(([key, value]) => [
      key,
      hydratable(key, value, { scope: replayScope }),
    ]),
  );
  const pushed: string[] = [];
  let deliver!: (batch: readonly StatePatch[]) => void;
  let sequence = 0;
  const bridge = createSyncBridge(
    replayScope,
    {
      push(batch) {
        pushed.push(batch[0]!.txId);
      },
      subscribe(callback) {
        deliver = callback;
        return () => {};
      },
    },
    { createTxId: () => `client:${++sequence}` },
  );
  for (const step of replay.steps) {
    if ('write' in step) atoms.get(step.write.key)!.set(step.write.value);
    else if ('deliver' in step) deliver(step.deliver);
    else assert.deepEqual({ ...dehydrate(replayScope) }, step.expect);
  }
  assert.deepEqual(pushed, replay.expectedPushIds);
  bridge.dispose();

  // 4. Wire JSON fixtures parity with Rust `zwire-protocol`
  const scope = createScope();
  hydrate(scope, JSON.parse(spec.wireFixtures.hydratedJson) as Record<string, unknown>);
  const count = hydratable('count', 0, { scope });
  const enabled = hydratable('enabled', false, { scope });
  const user = hydratable('user', '', { scope });
  assert.strictEqual(count.get(), 42);
  assert.strictEqual(enabled.get(), true);
  assert.strictEqual(user.get(), 'Ada');

  // Sort keys to match Rust deterministic JSON output
  const dehydrated = dehydrate(scope);
  const sortedKeys = Object.keys(dehydrated).toSorted();
  const normalized: Record<string, unknown> = {};
  for (const k of sortedKeys) normalized[k] = dehydrated[k];
  assert.strictEqual(JSON.stringify(normalized), spec.wireFixtures.hydratedJson);

  const unsignedScope = createScope();
  hydrate(unsignedScope, JSON.parse(spec.wireFixtures.unsignedJson) as Record<string, unknown>);
  const firstString = hydratable('firstString', '', { scope: unsignedScope });
  const max = hydratable('max', '', { scope: unsignedScope });
  const safe = hydratable('safe', 0, { scope: unsignedScope });
  const upper = hydratable('upper', '', { scope: unsignedScope });
  assert.strictEqual(BigInt(firstString.get()), 2n ** 53n);
  assert.strictEqual(BigInt(max.get()), 2n ** 64n - 1n);
  assert.strictEqual(safe.get(), Number.MAX_SAFE_INTEGER);
  assert.strictEqual(BigInt(upper.get()), 2n ** 63n);
  assert.strictEqual(JSON.stringify(dehydrate(unsignedScope)), spec.wireFixtures.unsignedJson);

  const signedScope = createScope();
  hydrate(signedScope, JSON.parse(spec.wireFixtures.signedJson) as Record<string, unknown>);
  const aboveSafe = hydratable('aboveSafe', '', { scope: signedScope });
  const belowSafe = hydratable('belowSafe', '', { scope: signedScope });
  const sMax = hydratable('max', '', { scope: signedScope });
  const maxSafe = hydratable('maxSafe', 0, { scope: signedScope });
  const sMin = hydratable('min', '', { scope: signedScope });
  const minSafe = hydratable('minSafe', 0, { scope: signedScope });
  assert.strictEqual(BigInt(aboveSafe.get()), 2n ** 53n);
  assert.strictEqual(BigInt(belowSafe.get()), -(2n ** 53n));
  assert.strictEqual(BigInt(sMax.get()), (1n << 63n) - 1n);
  assert.strictEqual(maxSafe.get(), Number.MAX_SAFE_INTEGER);
  assert.strictEqual(BigInt(sMin.get()), -(1n << 63n));
  assert.strictEqual(minSafe.get(), Number.MIN_SAFE_INTEGER);
  assert.strictEqual(JSON.stringify(dehydrate(signedScope)), spec.wireFixtures.signedJson);

  const patches = JSON.parse(spec.wireFixtures.statePatchesJson) as StatePatch[];
  assert.strictEqual(patches.length, 2);
  assert.strictEqual(patches[0]!.key, 'count');
  assert.strictEqual(patches[0]!.origin, 'remote');
  assert.strictEqual(patches[0]!.txId, 'srv_1');
  assert.strictEqual(patches[0]!.value, 99);
  assert.strictEqual(patches[1]!.key, 'user');
  assert.strictEqual(patches[1]!.value, 'Grace');

  // Nested escaped & unicode JSON wire round-trip parity
  const nestedScope = createScope();
  hydrate(nestedScope, JSON.parse(spec.wireFixtures.nestedEscapedJson) as Record<string, unknown>);
  const arr = hydratable<unknown[]>('arr', [], { scope: nestedScope });
  const meta = hydratable<Record<string, unknown>>('meta', {}, { scope: nestedScope });
  const unicode = hydratable('unicode', '', { scope: nestedScope });
  assert.deepStrictEqual(arr.get(), [0, -7, true, false, null, 'line\n"q"']);
  assert.deepStrictEqual(meta.get(), { empty: {}, ok: true });
  assert.strictEqual(unicode.get(), '한글/Ω');
  const nestedOut = dehydrate(nestedScope);
  const nestedNorm: Record<string, unknown> = {};
  for (const k of Object.keys(nestedOut).toSorted()) nestedNorm[k] = nestedOut[k];
  assert.strictEqual(JSON.stringify(nestedNorm), spec.wireFixtures.nestedEscapedJson);
}
