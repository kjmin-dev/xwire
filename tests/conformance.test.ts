import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createScope } from '../packages/core/src/index.ts';
import { dehydrate, hydratable, hydrate } from '../packages/core/src/ssr/index.ts';
import {
  StmConflictError,
  createDraft,
  createOptimisticLayer,
  type OptimisticLayer,
} from '../packages/core/src/transactions/index.ts';
import { createCollection } from '../packages/core/src/collections/index.ts';
import { createSyncBridge, type StatePatch } from '../packages/core/src/protocol/index.ts';

interface OptimisticOp {
  op: 'layer_add' | 'server_set' | 'layer_revert' | 'layer_settle' | 'layer_settle_fail' | 'assert';
  layer?: string;
  delta?: number;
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
  minScore: number;
  initial: CollectionRow[];
  expectedInitialTopK: number[];
  mutations: CollectionMutation[];
  expectedFinalTopK: number[];
}

interface CollectionRangeCase {
  name: string;
  offset: number;
  limit: number;
  minScore: number;
  initial: CollectionRow[];
  expectedInitialRange: number[];
  mutations: CollectionMutation[];
  expectedFinalRange: number[];
}

interface SyncBridgeEchoCase {
  name: string;
  key: string;
  initial: number;
  localWrite: number;
  echoValue: number;
  remoteTxId: string;
  remoteValue: number;
  expectedAfterEcho: number;
  expectedAfterRemote: number;
}

interface ConformanceSpec {
  version: number;
  optimisticRebaseCases: OptimisticCase[];
  stmDraftCases: StmDraftCase[];
  collectionTopKCases: CollectionCase[];
  collectionRangeCases: CollectionRangeCase[];
  syncBridgeEchoDedupeCases: SyncBridgeEchoCase[];
  wireFixtures: {
    unsignedJson: string;
    hydratedJson: string;
    statePatchesJson: string;
    nestedEscapedJson: string;
  };
}

export function test20CrossLanguageConformanceSpec(): void {
  const specRaw = readFileSync(new URL('../spec/conformance.json', import.meta.url), 'utf8');
  const crateCopyRaw = readFileSync(
    new URL('../crates/crosswire/tests/conformance.json', import.meta.url),
    'utf8',
  );
  assert.strictEqual(
    crateCopyRaw.replace(/\r\n/g, '\n'),
    specRaw.replace(/\r\n/g, '\n'),
    'crates/crosswire/tests/conformance.json drifted from spec/conformance.json',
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
          layer.update(a, (v) => v + d);
        } else if (op.mul !== undefined) {
          const m = op.mul;
          layer.update(a, (v) => v * m);
        }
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
    const col = createCollection<CollectionRow, number>({
      scope,
      getId: (r) => r.id,
      compare: (x, y) => y.score - x.score,
      filter: (r) => r.active && r.score >= tc.minScore,
      initial: tc.initial,
    });
    const topK = col.topK(tc.k);
    assert.deepStrictEqual(
      topK.get().map((r) => r.id),
      tc.expectedInitialTopK,
      `conformance collection '${tc.name}' initial topK`,
    );

    for (const m of tc.mutations) {
      if (m.op === 'upsert') col.upsert(m.item!);
      else if (m.op === 'delete') col.delete(m.id!);
    }

    assert.deepStrictEqual(
      topK.get().map((r) => r.id),
      tc.expectedFinalTopK,
      `conformance collection '${tc.name}' final topK`,
    );
  }

  // 3b. Paginated Range Collection vectors
  for (const tc of spec.collectionRangeCases) {
    const scope = createScope();
    const col = createCollection<CollectionRow, number>({
      scope,
      getId: (r) => r.id,
      compare: (x, y) => y.score - x.score,
      filter: (r) => r.active && r.score >= tc.minScore,
      initial: tc.initial,
    });
    const rangeSig = col.range(tc.offset, tc.limit);
    const stop = rangeSig.subscribe(() => {});
    assert.deepStrictEqual(
      rangeSig.get().map((r) => r.id),
      tc.expectedInitialRange,
      `conformance range '${tc.name}' initial range`,
    );
    for (const m of tc.mutations) {
      if (m.op === 'upsert') col.upsert(m.item!);
      else if (m.op === 'delete') col.delete(m.id!);
    }
    assert.deepStrictEqual(
      rangeSig.get().map((r) => r.id),
      tc.expectedFinalRange,
      `conformance range '${tc.name}' final range`,
    );
    stop();
  }

  // 3c. SyncBridge txId Echo Deduplication vectors
  for (const tc of spec.syncBridgeEchoDedupeCases) {
    const scope = createScope();
    const a = hydratable(tc.key, tc.initial, { scope });
    let lastTxId = '';
    let pushRemote!: (patches: readonly StatePatch[]) => void;
    const bridge = createSyncBridge(scope, {
      push(patches) {
        if (patches.length > 0) lastTxId = patches[0]!.txId;
      },
      subscribe(onRemote) {
        pushRemote = onRemote;
        return () => {};
      },
    });
    a.set(tc.localWrite);
    assert.ok(lastTxId.length > 0);
    // Echoed patch with our own txId must be ignored
    pushRemote([{ key: tc.key, value: tc.echoValue, origin: 'remote', txId: lastTxId }]);
    assert.strictEqual(a.get(), tc.expectedAfterEcho, `conformance echo '${tc.name}' after echo`);
    // Distinct remote txId must apply
    pushRemote([{ key: tc.key, value: tc.remoteValue, origin: 'remote', txId: tc.remoteTxId }]);
    assert.strictEqual(
      a.get(),
      tc.expectedAfterRemote,
      `conformance echo '${tc.name}' after remote`,
    );
    bridge.dispose();
  }

  // 3. Wire JSON fixtures parity with Rust `crosswire-protocol`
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
