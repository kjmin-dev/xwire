import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { rolldown } from 'rolldown';

import type {
  BenchScope,
  CandidateModule,
  RowRecord,
  WritableSignal,
} from './contract.ts';

const __filename = fileURLToPath(import.meta.url);
const BENCH_DIR = path.dirname(__filename);
const RESULTS_PATH = path.join(BENCH_DIR, 'results.json');

interface CandidateEntry {
  id: string;
  file: string;
  exportName: string;
}

const CANDIDATE_MANIFEST: CandidateEntry[] = [
  { id: 'tanstack-atom', file: './candidates/tanstack.ts', exportName: 'tanstackAtomCandidate' },
  { id: 'tanstack-store', file: './candidates/tanstack.ts', exportName: 'tanstackStoreCandidate' },
  { id: 'cand-a-scoped', file: './candidates/cand_a_scoped_pushpull.ts', exportName: 'candidate' },
  { id: 'cand-b-rebase', file: './candidates/cand_b_rebase_layers.ts', exportName: 'candidate' },
  { id: 'cand-c-soa', file: './candidates/cand_c_soa_flat.ts', exportName: 'candidate' },
  { id: 'cand-d-proxy', file: './candidates/cand_d_proxy_world.ts', exportName: 'candidate' },
  { id: 'cand-e-delta', file: './candidates/cand_e_delta_hybrid.ts', exportName: 'candidate' },
];

async function loadCandidate(id: string): Promise<CandidateModule> {
  const entry = CANDIDATE_MANIFEST.find((c) => c.id === id);
  if (!entry) throw new Error(`Unknown candidate id: ${id}`);
  const mod = await import(entry.file);
  const cand = mod[entry.exportName] as CandidateModule | undefined;
  if (!cand) throw new Error(`Export ${entry.exportName} missing in ${entry.file}`);
  return cand;
}

// ============================================================================
// Utilities: Deterministic PRNG, GC Hygiene, Timing & Stats
// ============================================================================

let GLOBAL_SINK = 0;

function makeRng(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function forceGC(): void {
  const gcFn = (globalThis as { gc?: () => void }).gc;
  if (typeof gcFn === 'function') {
    gcFn();
    gcFn();
  }
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function mean(values: number[]): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]!;
  return sum / values.length;
}

function round(n: number, digits = 2): number {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

interface TimingResult {
  opsPerRun: number;
  warmupRuns: number;
  warmupMs: number;
  runsMs: number[];
  medianMs: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  nsPerOp: number;
  usPerOp: number;
  msPerOp: number;
  opsPerSec: number;
}

function measureTimed(
  opsPerRun: number,
  runOnce: () => number,
  options?: { minWarmupMs?: number; minWarmupRuns?: number; measuredRuns?: number },
): TimingResult {
  const minWarmupMs = options?.minWarmupMs ?? 200;
  const minWarmupRuns = options?.minWarmupRuns ?? 3;
  const measuredRuns = options?.measuredRuns ?? 5;

  // JIT Warmup >= 150ms (no forced GC right after warmup so V8 semi-space stays at steady-state)
  let warmupRuns = 0;
  const warmStart = performance.now();
  while (warmupRuns < minWarmupRuns || performance.now() - warmStart < minWarmupMs) {
    GLOBAL_SINK += runOnce();
    warmupRuns++;
  }
  const warmupMs = performance.now() - warmStart;

  const runsMs: number[] = [];
  for (let r = 0; r < measuredRuns; r++) {
    const t0 = process.hrtime.bigint();
    GLOBAL_SINK += runOnce();
    const dtNs = Number(process.hrtime.bigint() - t0);
    runsMs.push(dtNs / 1e6);
  }

  const medMs = median(runsMs);
  const nsPerOp = (medMs * 1e6) / opsPerRun;
  const usPerOp = nsPerOp / 1e3;
  const msPerOp = medMs / opsPerRun;
  const opsPerSec = medMs > 0 ? (opsPerRun / medMs) * 1000 : Infinity;

  return {
    opsPerRun,
    warmupRuns,
    warmupMs: round(warmupMs, 2),
    runsMs: runsMs.map((x) => round(x, 4)),
    medianMs: round(medMs, 4),
    minMs: round(Math.min(...runsMs), 4),
    maxMs: round(Math.max(...runsMs), 4),
    meanMs: round(mean(runsMs), 4),
    nsPerOp: round(nsPerOp, 2),
    usPerOp: round(usPerOp, 4),
    msPerOp: round(msPerOp, 5),
    opsPerSec: Math.round(opsPerSec),
  };
}

// ============================================================================
// Reference Helpers for Collection Accuracy
// ============================================================================

function compareRowsRef(a: RowRecord, b: RowRecord): number {
  const diff = b.score - a.score;
  return diff !== 0 ? diff : a.id - b.id;
}

function refTopK(rows: RowRecord[], threshold: number, k: number): RowRecord[] {
  const filtered: RowRecord[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.active && r.score >= threshold) filtered.push(r);
  }
  filtered.sort(compareRowsRef);
  return filtered.length > k ? filtered.slice(0, k) : filtered;
}

function rowsExactEqual(a: RowRecord[], b: RowRecord[]): string | null {
  if (a.length !== b.length) {
    return `length mismatch: got ${a.length}, expected ${b.length}`;
  }
  for (let i = 0; i < a.length; i++) {
    const ra = a[i]!;
    const rb = b[i]!;
    if (ra.id !== rb.id || ra.score !== rb.score || ra.active !== rb.active) {
      return `row[${i}] mismatch: got {id:${ra.id},score:${ra.score},active:${ra.active}}, expected {id:${rb.id},score:${rb.score},active:${rb.active}}`;
    }
  }
  return null;
}

// ============================================================================
// Correctness Gate (9 Tests — run in isolated subprocess per candidate)
// ============================================================================

interface CorrectnessTestResult {
  passed: boolean;
  skipped?: boolean;
  detail: string;
  metrics?: Record<string, number | string | boolean>;
}

type CorrectnessReport = Record<string, CorrectnessTestResult>;

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

function safeTest(fn: () => CorrectnessTestResult): CorrectnessTestResult {
  try {
    return fn();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { passed: false, detail };
  }
}

function testBasicAndDiamond(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const scope = cand.createScope();
    const a = scope.atom(1);
    const b = scope.computed(() => a.get() * 2);
    const c = scope.computed(() => a.get() * 3);
    let dRuns = 0;
    const d = scope.computed(() => {
      dRuns++;
      return b.get() + c.get();
    });

    const received: number[] = [];
    const unsub = scope.subscribe(d, (v) => received.push(v));

    try {
      assert(d.get() === 5, `initial d.get()=${d.get()}, expected 5`);
      assert(dRuns === 1, `initial dRuns=${dRuns}, expected 1`);
      assert(received.length === 0, `subscribe fired on init (${received.length}x)`);

      a.set(2);
      assert(d.get() === 10, `after a=2, d.get()=${d.get()}, expected 10`);
      assert(dRuns === 2, `after a=2, dRuns=${dRuns}, expected 2 (glitch?)`);
      assert(
        received.length === 1 && received[0] === 10,
        `after a=2, received=${JSON.stringify(received)}, expected [10]`,
      );

      a.set(10);
      assert(d.get() === 50, `after a=10, d.get()=${d.get()}, expected 50`);
      assert(dRuns === 3, `after a=10, dRuns=${dRuns}, expected 3`);
      assert(
        received.length === 2 && received[1] === 50,
        `after a=10, received=${JSON.stringify(received)}`,
      );

      a.set(10);
      assert(dRuns === 3, `no-op write triggered dRuns=${dRuns}`);
      assert(received.length === 2, `no-op write fired subscriber`);

      a.set((prev) => prev + 1);
      assert(a.get() === 11 && d.get() === 55, `functional updater failed: a=${a.get()}, d=${d.get()}`);
      assert(dRuns === 4, `after updater, dRuns=${dRuns}, expected 4`);
      assert(
        received.length === 3 && received[2] === 55,
        `after updater, received=${JSON.stringify(received)}`,
      );

      unsub();
      a.set(20);
      assert(received.length === 3, `unsubscribe did not stop notifications`);
      assert(d.get() === 100, `after unsub, d.get()=${d.get()}, expected 100`);

      return {
        passed: true,
        detail: 'Glitch-free diamond verified (exact values, 1 eval/write, clean unsub)',
      };
    } finally {
      unsub();
    }
  });
}

function testEarlyCutoff(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const scope = cand.createScope();
    const a = scope.atom(10);
    let bucketRuns = 0;
    const bucket = scope.computed(() => {
      bucketRuns++;
      return Math.floor(a.get() / 10);
    });
    let downRuns = 0;
    const downstream = scope.computed(() => {
      downRuns++;
      return bucket.get() * 100;
    });

    let subCalls = 0;
    let lastVal = -1;
    const unsub = scope.subscribe(downstream, (v) => {
      subCalls++;
      lastVal = v;
    });

    try {
      assert(downstream.get() === 100, `initial downstream=${downstream.get()}`);
      assert(bucketRuns === 1 && downRuns === 1 && subCalls === 0, `unexpected init counts`);

      a.set(11);
      a.set(15);
      a.set(19);
      assert(downRuns === 1, `early cutoff failed: downRuns=${downRuns}, expected 1`);
      assert(subCalls === 0, `early cutoff failed: subCalls=${subCalls}, expected 0`);
      assert(downstream.get() === 100, `downstream changed unexpectedly: ${downstream.get()}`);

      a.set(20);
      assert(downstream.get() === 200, `after a=20, downstream=${downstream.get()}`);
      assert(downRuns === 2, `after a=20, downRuns=${downRuns}, expected 2`);
      assert(subCalls === 1 && lastVal === 200, `subCalls=${subCalls}, lastVal=${lastVal}`);

      return {
        passed: true,
        detail: `Cutoff verified: 3 unchanged-bucket writes -> 0 downstream runs, 0 sub calls (bucketRuns=${bucketRuns})`,
      };
    } finally {
      unsub();
    }
  });
}

function testDynamicDeps(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const scope = cand.createScope();
    const cond = scope.atom(true);
    const a = scope.atom(1);
    const b = scope.atom(100);

    let cRuns = 0;
    const c = scope.computed(() => {
      cRuns++;
      return cond.get() ? a.get() : b.get();
    });

    const seen: number[] = [];
    const unsub = scope.subscribe(c, (v) => seen.push(v));

    try {
      assert(c.get() === 1 && cRuns === 1, `init failed: c=${c.get()}, cRuns=${cRuns}`);

      b.set(101);
      assert(cRuns === 1 && seen.length === 0, `inactive branch b triggered c (cRuns=${cRuns})`);

      a.set(2);
      assert(c.get() === 2 && cRuns === 2, `active branch a failed: c=${c.get()}, cRuns=${cRuns}`);
      assert(seen.length === 1 && seen[0] === 2, `seen=${JSON.stringify(seen)}`);

      cond.set(false);
      assert(c.get() === 101 && cRuns === 3, `after flip, c=${c.get()}, cRuns=${cRuns}`);
      assert(seen.length === 2 && seen[1] === 101, `seen=${JSON.stringify(seen)}`);

      a.set(3);
      assert(cRuns === 3 && seen.length === 2, `stale dep a still triggered c (cRuns=${cRuns})`);

      b.set(102);
      assert(c.get() === 102 && cRuns === 4, `new active branch b failed: c=${c.get()}, cRuns=${cRuns}`);
      assert(seen.length === 3 && seen[2] === 102, `seen=${JSON.stringify(seen)}`);

      return {
        passed: true,
        detail: 'Dynamic branch switching drops inactive deps cleanly',
      };
    } finally {
      unsub();
    }
  });
}

function testUndefinedSet(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const scope = cand.createScope();
    const a = scope.atom<number | undefined>(1);
    const calls: (number | undefined)[] = [];
    const unsub = scope.subscribe(a, (v) => calls.push(v));

    try {
      a.set(undefined);
      assert(
        a.get() === undefined,
        `atom.set(undefined) did not update value: atom.get()=${String(a.get())}`,
      );
      assert(
        calls.length === 1 && calls[0] === undefined,
        `atom.set(undefined) did not notify once: calls=${JSON.stringify(calls)}`,
      );

      a.set(undefined);
      assert(
        a.get() === undefined,
        `second set(undefined) corrupted value: ${String(a.get())}`,
      );
      assert(
        calls.length === 1,
        `second set(undefined) spuriously notified: calls.length=${calls.length}`,
      );

      a.set(42);
      assert(a.get() === 42, `set(42) after undefined failed: ${String(a.get())}`);
      assert(
        calls.length === 2 && calls[1] === 42,
        `set(42) after undefined calls=${JSON.stringify(calls)}`,
      );

      return {
        passed: true,
        detail: 'set(undefined) notifies once, dedupes repeat undefined, and recovers cleanly',
      };
    } finally {
      unsub();
    }
  });
}

function testExceptionRecovery(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const scope = cand.createScope();
    const a = scope.atom(0);
    const b = scope.atom(0);
    const c = scope.computed(() => a.get() * 10);

    const sub2Vals: number[] = [];
    const bVals: number[] = [];

    const unsub1 = scope.subscribe(c, () => {
      throw new Error('SUB1_BOOM');
    });
    const unsub2 = scope.subscribe(c, (v) => sub2Vals.push(v));
    const unsubB = scope.subscribe(b, (v) => bVals.push(v));

    try {
      let threw = false;
      try {
        a.set(1);
      } catch (err) {
        if (err instanceof Error && err.message === 'SUB1_BOOM') {
          threw = true;
        } else {
          throw err;
        }
      }
      assert(threw, '1st subscriber exception was unexpectedly swallowed');
      const sub2CountAfterCrash = sub2Vals.length;
      const drainedDuringCrash = sub2CountAfterCrash === 1 && sub2Vals[0] === 10;

      unsub1();

      // Unrelated atom write must NOT trigger stale queued effects from crashed flush!
      b.set(99);
      assert(
        bVals.length === 1 && bVals[0] === 99,
        `unrelated atom write failed after crash: bVals=${JSON.stringify(bVals)}`,
      );
      assert(
        sub2Vals.length === sub2CountAfterCrash,
        `flush queue poisoned! Stale subscriber from crashed flush fired during unrelated write to b (sub2Vals=${JSON.stringify(sub2Vals)})`,
      );

      // Subsequent writes to `a` MUST properly notify surviving 2nd subscriber
      a.set(2);
      a.set(3);
      const tail2 = sub2Vals.slice(-2);
      assert(
        tail2.length === 2 && tail2[0] === 20 && tail2[1] === 30,
        `subsequent writes failed to notify surviving subscriber: sub2Vals=${JSON.stringify(sub2Vals)}`,
      );

      // Upstream subscriber crash + unrelated write + downstream computed subscriber recovery
      const x = scope.atom(0);
      const y = scope.computed(() => x.get() + 100);
      const yVals: number[] = [];
      const uX1 = scope.subscribe(x, () => {
        throw new Error('X_BOOM');
      });
      const uY = scope.subscribe(y, (v) => yVals.push(v));
      let threw2 = false;
      try {
        x.set(1);
      } catch {
        threw2 = true;
      }
      assert(threw2, 'X_BOOM was not thrown');
      uX1();
      b.set(100);
      x.set(2);
      x.set(3);
      uY();
      const yTail = yVals.slice(-2);
      assert(
        yTail.length === 2 && yTail[0] === 102 && yTail[1] === 103,
        `downstream computed subscriber poisoned after upstream crash + unrelated write: yVals=${JSON.stringify(yVals)}`,
      );

      return {
        passed: true,
        detail: `Recovered cleanly without queue leakage (drainedDuringCrash=${drainedDuringCrash}, sub2Vals=${JSON.stringify(sub2Vals)}, yVals=${JSON.stringify(yVals)})`,
        metrics: { drainedDuringCrash },
      };
    } finally {
      unsub1();
      unsub2();
      unsubB();
    }
  });
}

function testSsrIsolation(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const s1 = cand.createScope();
    const s2 = cand.createScope();

    const a1 = s1.atom(1);
    const a2 = s2.atom(1);
    let s1Notifs = 0;
    let s2Notifs = 0;
    const u1 = s1.subscribe(a1, () => {
      s1Notifs++;
    });
    const u2 = s2.subscribe(a2, () => {
      s2Notifs++;
    });

    let s2NotifsInsideS1Batch = -1;
    let s1NotifsInsideS1Batch = -1;
    try {
      a1.set(2);
      assert(s1Notifs === 1 && s2Notifs === 0, `Scope 1 write leaked to Scope 2`);

      s1.batch(() => {
        a1.set(3);
        s1NotifsInsideS1Batch = s1Notifs;
        a2.set(2);
        s2NotifsInsideS1Batch = s2Notifs;
      });
      assert(
        s1NotifsInsideS1Batch === 1 && s1Notifs === 2,
        `Scope 1 batch did not defer Scope 1`,
      );
      assert(
        s2NotifsInsideS1Batch === 1,
        `Global batchDepth leak: Scope 1 batch suppressed Scope 2 flush (s2NotifsInsideS1Batch=${s2NotifsInsideS1Batch}, expected 1)`,
      );

      const ssrScope = cand.createScope({ mode: 'ssr' });
      const sa = ssrScope.atom(10, { key: 'counter' });
      const sb = ssrScope.atom('init', { key: 'label' });
      const unkeyed = ssrScope.atom(999);
      const sc = ssrScope.computed(() => sa.get() * 3);

      let ssrWatchFired = 0;
      const uSsr = ssrScope.subscribe(sc, () => {
        ssrWatchFired++;
      });
      sa.set(42);
      sb.set('hydrated');
      unkeyed.set(1001);
      uSsr();

      assert(sc.get() === 126, `SSR computed pull failed: got ${sc.get()}, expected 126`);
      assert(
        ssrWatchFired === 0,
        `SSR mode fired watcher ${ssrWatchFired}x (must be 0)`,
      );

      let hydrateDetail = 'dehydrate/hydrate not implemented';
      if (typeof ssrScope.dehydrate === 'function' && typeof s1.hydrate === 'function') {
        const snap = ssrScope.dehydrate();
        assert(
          snap['counter'] === 42 && snap['label'] === 'hydrated',
          `dehydrate mismatch: ${JSON.stringify(snap)}`,
        );
        assert(
          Object.keys(snap).length === 2,
          `dehydrate included unkeyed atoms: keys=${JSON.stringify(Object.keys(snap))}`,
        );

        const clientScope = cand.createScope({ mode: 'client' });
        const ca = clientScope.atom(0, { key: 'counter' });
        const cb = clientScope.atom('', { key: 'label' });
        const cc = clientScope.computed(() => `${cb.get()}:${ca.get()}`);
        clientScope.hydrate!(snap);

        assert(
          ca.get() === 42 && cb.get() === 'hydrated' && cc.get() === 'hydrated:42',
          `hydrate round-trip mismatch: ca=${ca.get()}, cb=${cb.get()}, cc=${cc.get()}`,
        );
        hydrateDetail = 'dehydrate/hydrate round-trip exact';
      }

      return {
        passed: true,
        detail: `Isolated scopes + silent SSR mode verified; ${hydrateDetail}`,
      };
    } finally {
      u1();
      u2();
    }
  });
}

function testObjectStoreFanout(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const scope = cand.createScope();
    if (typeof scope.createObjectStore !== 'function') {
      return { passed: true, skipped: true, detail: 'createObjectStore not implemented' };
    }

    const N = 100;
    const initial: Record<string, number> = {};
    for (let i = 0; i < N; i++) initial[`f${i}`] = i;

    const store = scope.createObjectStore(initial);
    let selectorEvals = 0;
    const notifCounts = new Int32Array(N);
    const lastVals = new Array<number>(N).fill(-1);
    const unsubs: (() => void)[] = [];

    for (let i = 0; i < N; i++) {
      const k = `f${i}`;
      const idx = i;
      unsubs.push(
        store.subscribeField(
          (s) => {
            selectorEvals++;
            return s[k] as number;
          },
          (v) => {
            notifCounts[idx]!++;
            lastVals[idx] = v;
          },
        ),
      );
    }

    try {
      const initEvals = selectorEvals;
      selectorEvals = 0;

      store.set((prev) => ({ ...prev, f42: 9999 }));
      const evalsSetImmutable = selectorEvals;

      assert(store.get()['f42'] === 9999, `store.get().f42=${store.get()['f42']}, expected 9999`);
      assert(store.get()['f0'] === 0, `store.get().f0 corrupted`);
      assert(notifCounts[42] === 1 && lastVals[42] === 9999, `f42 sub not notified properly`);
      for (let i = 0; i < N; i++) {
        if (i !== 42) {
          assert(notifCounts[i] === 0, `spurious notification on f${i} (${notifCounts[i]}x)`);
        }
      }

      let evalsSetKey = -1;
      if (typeof store.setKey === 'function') {
        selectorEvals = 0;
        store.setKey('f77', 8888);
        evalsSetKey = selectorEvals;

        assert(store.get()['f77'] === 8888, `setKey f77 failed: ${store.get()['f77']}`);
        assert(store.get()['f42'] === 9999, `setKey f77 clobbered f42`);
        assert(notifCounts[77] === 1 && lastVals[77] === 8888, `f77 sub not notified properly`);
        for (let i = 0; i < N; i++) {
          if (i !== 42 && i !== 77) {
            assert(notifCounts[i] === 0, `spurious notification after setKey on f${i}`);
          }
        }
      }

      return {
        passed: true,
        detail: `1/100 notified; selectorEvals: set()=${evalsSetImmutable}, setKey()=${evalsSetKey} (init=${initEvals})`,
        metrics: {
          initEvals,
          selectorEvalsSetImmutable: evalsSetImmutable,
          selectorEvalsSetKey: evalsSetKey,
        },
      };
    } finally {
      for (let i = 0; i < unsubs.length; i++) unsubs[i]!();
    }
  });
}

function testOptimisticRebase(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const scope = cand.createScope();
    const hasOpt = typeof scope.createOptimisticLayer === 'function';
    const hasDraft = typeof scope.createDraft === 'function';

    if (!hasOpt) {
      if (hasDraft) {
        const x = scope.atom(10);
        const y = scope.computed(() => x.get() * 2);
        const d1 = scope.createDraft!();
        d1.set(x, 25);
        assert(d1.get(x) === 25 && d1.get(y) === 50, `Draft read isolation failed`);
        assert(x.get() === 10 && y.get() === 20, `Draft leaked to live scope before commit`);
        d1.discard();
        assert(x.get() === 10, `Draft discard mutated live scope`);
        const d2 = scope.createDraft!();
        d2.set(x, d2.get(x) + 5);
        d2.commit();
        assert(x.get() === 15 && y.get() === 30, `Draft commit failed`);
        return {
          passed: true,
          skipped: true,
          detail: 'createOptimisticLayer not implemented (CoW createDraft verified PASS; no STM verifyReads)',
          metrics: { cowDraftPassed: true, stmReadVerify: false },
        };
      }
      return {
        passed: true,
        skipped: true,
        detail: 'createOptimisticLayer not implemented',
      };
    }

    const details: string[] = [];

    const likes = scope.atom(10);
    const derivedLikes = scope.computed(() => likes.get() * 1);
    const seen: number[] = [];
    const unsub = scope.subscribe(likes, (v) => seen.push(v));

    try {
      const l1 = scope.createOptimisticLayer!();
      l1.update(likes, (n) => n + 1);
      assert(
        likes.get() === 11 && derivedLikes.get() === 11,
        `After L1: likes=${likes.get()}, derived=${derivedLikes.get()}, expected 11`,
      );

      const l2 = scope.createOptimisticLayer!();
      l2.update(likes, (n) => n + 1);
      assert(
        likes.get() === 12 && derivedLikes.get() === 12,
        `After L2: likes=${likes.get()}, derived=${derivedLikes.get()}, expected 12`,
      );

      // Server pushes Base 15 -> UI MUST auto-rebase to 17!
      likes.set(15);
      assert(
        likes.get() === 17 && derivedLikes.get() === 17,
        `After server push 15: likes=${likes.get()}, derived=${derivedLikes.get()}, expected 17`,
      );

      // L1.revert() -> UI MUST become 16, preserving L2!
      l1.revert();
      assert(
        likes.get() === 16 && derivedLikes.get() === 16,
        `After L1.revert(): likes=${likes.get()}, derived=${derivedLikes.get()}, expected 16`,
      );

      // L2.settle(() => likes.set(16)) -> UI stays 16, 0 flicker!
      const seenBeforeSettle = seen.length;
      l2.settle(() => likes.set(16));
      assert(
        likes.get() === 16 && derivedLikes.get() === 16,
        `After L2.settle: likes=${likes.get()}, expected 16`,
      );
      assert(
        seen.length === seenBeforeSettle,
        `L2.settle flickered! seenBefore=${seenBeforeSettle}, seenAfter=${seen.length} (${JSON.stringify(seen)})`,
      );
      assert(
        JSON.stringify(seen) === JSON.stringify([11, 12, 17, 16]),
        `Unexpected notification trace: ${JSON.stringify(seen)}, expected [11,12,17,16]`,
      );

      details.push('Rebase+Revert+ZeroFlickerSettle PASS ([11,12,17,16])');
    } finally {
      unsub();
    }

    if (hasDraft) {
      const x = scope.atom(10);
      const y = scope.computed(() => x.get() * 2);

      const d1 = scope.createDraft!();
      d1.set(x, 25);
      assert(d1.get(x) === 25 && d1.get(y) === 50, `Draft read isolation failed`);
      assert(x.get() === 10 && y.get() === 20, `Draft leaked to live scope before commit`);
      d1.discard();
      assert(x.get() === 10, `Draft discard mutated live scope`);

      const d2 = scope.createDraft!();
      const v = d2.get(x);
      d2.set(x, v + 5);
      d2.commit({ verifyReads: true });
      assert(x.get() === 15 && y.get() === 30, `Draft commit failed: x=${x.get()}, y=${y.get()}`);

      if (cand.capabilities.stmReadVerify) {
        const d3 = scope.createDraft!();
        const snap = d3.get(x);
        x.set(99);
        d3.set(x, snap + 1);
        let conflictDetected = false;
        try {
          d3.commit({ verifyReads: true });
        } catch {
          conflictDetected = true;
        }
        assert(conflictDetected, `STM verifyReads:true failed to detect concurrent write conflict`);
        assert(x.get() === 99, `Conflicting draft commit clobbered external value (${x.get()})`);
        details.push('Draft+STM(verifyReads) PASS');
      } else {
        details.push('Draft(CoW, no STM verifyReads) PASS');
      }
    }

    return {
      passed: true,
      detail: details.join('; '),
    };
  });
}

function testCollectionAccuracy(cand: CandidateModule): CorrectnessTestResult {
  return safeTest(() => {
    const scope = cand.createScope();
    if (typeof scope.createCollection !== 'function') {
      return {
        passed: true,
        skipped: true,
        detail: 'createCollection not implemented',
      };
    }

    const rng = makeRng(20261205);
    const INITIAL_ROWS = 5_000;
    const refRows: RowRecord[] = [];
    const colInput: RowRecord[] = [];
    for (let i = 0; i < INITIAL_ROWS; i++) {
      const score = Math.floor(rng() * 1000);
      const active = rng() < 0.75;
      refRows.push({ id: i, score, active });
      colInput.push({ id: i, score, active });
    }

    const col = scope.createCollection(colInput);
    const THRESHOLD = 500;
    const K = 20;

    let lastSubRows: RowRecord[] | null = null;
    let subNotifs = 0;
    const unsub = col.subscribeTopK(THRESHOLD, K, (rows) => {
      lastSubRows = rows;
      subNotifs++;
    });

    try {
      let expected = refTopK(refRows, THRESHOLD, K);
      let actual = col.getTopK(THRESHOLD, K);
      let diff = rowsExactEqual(actual, expected);
      assert(diff === null, `Initial getTopK mismatch: ${diff}`);

      let nextId = INITIAL_ROWS;
      let updateOps = 0;
      let insertOps = 0;

      for (let step = 0; step < 200; step++) {
        if (rng() < 0.8) {
          const idx = Math.floor(rng() * refRows.length);
          const target = refRows[idx]!;
          const patch: Partial<RowRecord> = {};
          const mode = rng();
          if (mode < 0.5) {
            patch.score = Math.floor(rng() * 1050);
          } else if (mode < 0.8) {
            patch.active = !target.active;
          } else {
            patch.score = Math.floor(rng() * 1050);
            patch.active = !target.active;
          }
          refRows[idx] = {
            id: target.id,
            score: patch.score !== undefined ? patch.score : target.score,
            active: patch.active !== undefined ? patch.active : target.active,
          };
          col.updateRow(target.id, patch);
          updateOps++;
        } else {
          const row: RowRecord = {
            id: nextId++,
            score: Math.floor(rng() * 1050),
            active: rng() < 0.8,
          };
          refRows.push({ ...row });
          col.insertRow({ ...row });
          insertOps++;
        }

        expected = refTopK(refRows, THRESHOLD, K);
        actual = col.getTopK(THRESHOLD, K);
        diff = rowsExactEqual(actual, expected);
        assert(diff === null, `Step ${step} getTopK mismatch: ${diff}`);
      }

      if (lastSubRows !== null) {
        diff = rowsExactEqual(lastSubRows, expected);
        assert(diff === null, `Final subscribeTopK payload mismatch: ${diff}`);
      }

      return {
        passed: true,
        detail: `5,000 rows + ${updateOps} updates + ${insertOps} inserts -> 100% exact Top-20 match at all 200 steps (subNotifs=${subNotifs})`,
        metrics: { updateOps, insertOps, subNotifs },
      };
    } finally {
      unsub();
    }
  });
}

function runCorrectnessGateForCandidate(cand: CandidateModule): CorrectnessReport {
  // Run exception_recovery LAST inside this isolated correctness subprocess
  // so @tanstack/store's global poisoning never interferes with the other 8 checks!
  const basic_and_diamond = testBasicAndDiamond(cand);
  const early_cutoff = testEarlyCutoff(cand);
  const dynamic_deps = testDynamicDeps(cand);
  const undefined_set = testUndefinedSet(cand);
  const ssr_isolation = testSsrIsolation(cand);
  const object_store_fanout = testObjectStoreFanout(cand);
  const optimistic_rebase = testOptimisticRebase(cand);
  const collection_accuracy = testCollectionAccuracy(cand);
  const exception_recovery = testExceptionRecovery(cand);

  return {
    basic_and_diamond,
    early_cutoff,
    dynamic_deps,
    undefined_set,
    exception_recovery,
    ssr_isolation,
    object_store_fanout,
    optimistic_rebase,
    collection_accuracy,
  };
}

// ============================================================================
// 10 Empirical Performance, Memory & Bundle Benchmarks (isolated per candidate)
// ============================================================================

function benchB1SingleRW(cand: CandidateModule): TimingResult {
  const OPS = 200_000;
  const scope = cand.createScope();
  const a = scope.atom(0);
  const c = scope.computed(() => a.get() + 1);
  let last = 0;
  const unsub = scope.subscribe(c, (v) => {
    last = v;
  });

  let counter = 0;
  try {
    return measureTimed(OPS, () => {
      let acc = 0;
      for (let i = 0; i < OPS; i++) {
        a.set(++counter);
        acc += c.get() + last;
      }
      return acc;
    });
  } finally {
    unsub();
  }
}

function benchB2aForm1000SetImmutable(cand: CandidateModule) {
  const FIELDS = 1_000;
  const OPS = 2_000;
  const keys = Array.from({ length: FIELDS }, (_, i) => `f${i}`);
  const initial: Record<string, number> = {};
  for (let i = 0; i < FIELDS; i++) initial[keys[i]!] = i;

  let selectorEvalsPerUpdate = 0;
  {
    const probeScope = cand.createScope();
    const probeStore = probeScope.createObjectStore!({ ...initial });
    let evals = 0;
    const probeUnsubs: (() => void)[] = [];
    for (let i = 0; i < FIELDS; i++) {
      const k = keys[i]!;
      probeUnsubs.push(
        probeStore.subscribeField(
          (s) => {
            evals++;
            return s[k];
          },
          () => {},
        ),
      );
    }
    evals = 0;
    for (let u = 1; u <= 10; u++) {
      probeStore.set((prev) => ({ ...prev, f42: u * 17 }));
    }
    selectorEvalsPerUpdate = evals / 10;
    for (let i = 0; i < probeUnsubs.length; i++) probeUnsubs[i]!();
  }

  const scope = cand.createScope();
  const store = scope.createObjectStore!({ ...initial });
  let subAcc = 0;
  const unsubs: (() => void)[] = [];
  for (let i = 0; i < FIELDS; i++) {
    const k = keys[i]!;
    unsubs.push(
      store.subscribeField(
        (s) => s[k] as number,
        (v) => {
          subAcc += v;
        },
      ),
    );
  }

  let seq = 0;
  try {
    const timing = measureTimed(OPS, () => {
      subAcc = 0;
      for (let i = 0; i < OPS; i++) {
        const v = ++seq;
        store.set((prev) => ({ ...prev, f42: v }));
      }
      return subAcc;
    });
    return { ...timing, selectorEvalsPerUpdate };
  } finally {
    for (let i = 0; i < unsubs.length; i++) unsubs[i]!();
  }
}

function benchB2bForm1000SetKey(cand: CandidateModule) {
  const FIELDS = 1_000;

  if (cand.id === 'tanstack-atom') {
    const OPS = 100_000;
    const scope = cand.createScope();
    const atoms: WritableSignal<number>[] = new Array(FIELDS);
    let subAcc = 0;
    const unsubs: (() => void)[] = new Array(FIELDS);
    for (let i = 0; i < FIELDS; i++) {
      const a = scope.atom(i);
      atoms[i] = a;
      unsubs[i] = scope.subscribe(a, (v) => {
        subAcc += v;
      });
    }
    const target = atoms[42]!;
    let seq = 0;
    try {
      const timing = measureTimed(OPS, () => {
        subAcc = 0;
        for (let i = 0; i < OPS; i++) {
          target.set(++seq);
        }
        return subAcc;
      });
      return {
        ...timing,
        mode: 'decomposed-atom-ceiling',
        selectorEvalsPerUpdate: 0,
      };
    } finally {
      for (let i = 0; i < FIELDS; i++) unsubs[i]!();
    }
  }

  const keys = Array.from({ length: FIELDS }, (_, i) => `f${i}`);
  const initial: Record<string, number> = {};
  for (let i = 0; i < FIELDS; i++) initial[keys[i]!] = i;

  let selectorEvalsPerUpdate = 0;
  {
    const probeScope = cand.createScope();
    const probeStore = probeScope.createObjectStore!({ ...initial });
    let evals = 0;
    const probeUnsubs: (() => void)[] = [];
    for (let i = 0; i < FIELDS; i++) {
      const k = keys[i]!;
      probeUnsubs.push(
        probeStore.subscribeField(
          (s) => {
            evals++;
            return s[k];
          },
          () => {},
        ),
      );
    }
    evals = 0;
    for (let u = 1; u <= 10; u++) {
      probeStore.setKey!('f42', u * 17);
    }
    selectorEvalsPerUpdate = evals / 10;
    for (let i = 0; i < probeUnsubs.length; i++) probeUnsubs[i]!();
  }

  const OPS = cand.capabilities.fineGrainedObjectStore ? 100_000 : 2_000;
  const scope = cand.createScope();
  const store = scope.createObjectStore!({ ...initial });
  let subAcc = 0;
  const unsubs: (() => void)[] = [];
  for (let i = 0; i < FIELDS; i++) {
    const k = keys[i]!;
    unsubs.push(
      store.subscribeField(
        (s) => s[k] as number,
        (v) => {
          subAcc += v;
        },
      ),
    );
  }

  let seq = 0;
  try {
    const timing = measureTimed(OPS, () => {
      subAcc = 0;
      for (let i = 0; i < OPS; i++) {
        store.setKey!('f42', ++seq);
      }
      return subAcc;
    });
    return {
      ...timing,
      mode: 'object-store-setKey',
      selectorEvalsPerUpdate,
    };
  } finally {
    for (let i = 0; i < unsubs.length; i++) unsubs[i]!();
  }
}

function buildDiamondDepth50(scope: BenchScope, earlyCutoff: boolean) {
  const root = scope.atom(0);
  const entry = earlyCutoff
    ? scope.computed(() => root.get() & 0)
    : scope.computed(() => root.get() + 1);

  let left = scope.computed(() => entry.get() + 1);
  let right = scope.computed(() => entry.get() + 2);

  for (let depth = 2; depth <= 49; depth++) {
    const prevL = left;
    const prevR = right;
    left = scope.computed(() => ((prevL.get() + prevR.get()) >> 1) + 1);
    right = scope.computed(() => ((prevL.get() + prevR.get()) >> 1) + 2);
  }

  const finalL = left;
  const finalR = right;
  const leaf = scope.computed(() => ((finalL.get() + finalR.get()) >> 1) + 1);
  return { root, leaf };
}

function benchB3aDiamondPropagate(cand: CandidateModule): TimingResult {
  const OPS = 5_000;
  const scope = cand.createScope();
  const { root, leaf } = buildDiamondDepth50(scope, false);
  let last = 0;
  const unsub = scope.subscribe(leaf, (v) => {
    last = v;
  });

  let seq = 0;
  try {
    return measureTimed(OPS, () => {
      let acc = 0;
      for (let i = 0; i < OPS; i++) {
        root.set(++seq);
        acc += last;
      }
      return acc;
    });
  } finally {
    unsub();
  }
}

function benchB3bDiamondCutoff(cand: CandidateModule): TimingResult {
  const OPS = 50_000;
  const scope = cand.createScope();
  const { root, leaf } = buildDiamondDepth50(scope, true);
  let calls = 0;
  const unsub = scope.subscribe(leaf, () => {
    calls++;
  });

  let seq = 0;
  try {
    const timing = measureTimed(OPS, () => {
      for (let i = 0; i < OPS; i++) {
        root.set(++seq);
      }
      return leaf.get() + calls;
    });
    if (calls !== 0) {
      throw new Error(`B3b early cutoff violated for ${cand.id}: calls=${calls}`);
    }
    return timing;
  } finally {
    unsub();
  }
}

function benchB4DynamicDepFlip(cand: CandidateModule) {
  const OPS = 50_000;
  const scope = cand.createScope();
  const cond = scope.atom(true);
  const a = scope.atom(0);
  const b = scope.atom(0);
  const c = scope.computed(() => (cond.get() ? a.get() : b.get()));
  let subAcc = 0;
  const unsub = scope.subscribe(c, (v) => {
    subAcc += v;
  });

  let seq = 0;
  try {
    const timing = measureTimed(OPS, () => {
      subAcc = 0;
      for (let i = 0; i < OPS; i++) {
        const useA = (i & 1) === 0;
        cond.set(useA);
        if (useA) a.set(++seq);
        else b.set(++seq);
      }
      return subAcc;
    });

    forceGC();
    const heapBefore = process.memoryUsage().heapUsed;
    let deltaAcc = 0;
    for (let i = 0; i < OPS; i++) {
      const useA = (i & 1) === 0;
      cond.set(useA);
      if (useA) a.set(++seq);
      else b.set(++seq);
      deltaAcc += c.get();
    }
    GLOBAL_SINK += deltaAcc;
    forceGC();
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaBytes = heapAfter - heapBefore;

    return {
      ...timing,
      heapDeltaBytes,
      heapDeltaKB: round(heapDeltaBytes / 1024, 2),
    };
  } finally {
    unsub();
  }
}

function benchB5SubChurn10k(cand: CandidateModule) {
  const ATOMS = 1_000;
  const SUBS = 10_000;
  const scope = cand.createScope();
  const atoms: WritableSignal<number>[] = new Array(ATOMS);
  for (let i = 0; i < ATOMS; i++) {
    atoms[i] = scope.atom(i);
  }

  let acc = 0;
  const listener = (v: number) => {
    acc += v;
  };
  const unsubs: (() => void)[] = new Array(SUBS);

  const timing = measureTimed(SUBS, () => {
    for (let i = 0; i < SUBS; i++) {
      unsubs[i] = scope.subscribe(atoms[i % ATOMS]!, listener);
    }
    for (let i = 0; i < SUBS; i++) {
      unsubs[i]!();
      unsubs[i] = undefined as unknown as () => void;
    }
    return acc + ATOMS;
  });

  forceGC();
  const heapBefore = process.memoryUsage().heapUsed;
  for (let i = 0; i < SUBS; i++) {
    unsubs[i] = scope.subscribe(atoms[i % ATOMS]!, listener);
  }
  for (let i = 0; i < SUBS; i++) {
    unsubs[i]!();
    unsubs[i] = undefined as unknown as () => void;
  }
  forceGC();
  const heapAfter = process.memoryUsage().heapUsed;
  atoms[0]!.set(1);
  GLOBAL_SINK += atoms[0]!.get();

  const retainedHeapBytes = heapAfter - heapBefore;
  return {
    ...timing,
    retainedHeapBytes,
    retainedHeapKB: round(retainedHeapBytes / 1024, 2),
  };
}

function benchB6Batch1000Writes(cand: CandidateModule) {
  const ATOMS = 100;
  const COMPUTEDS = 50;
  const WRITES_PER_BATCH = 1_000;
  const BATCHES_PER_RUN = 1_000;

  const scope = cand.createScope();
  const atoms: WritableSignal<number>[] = new Array(ATOMS);
  for (let i = 0; i < ATOMS; i++) {
    atoms[i] = scope.atom(i);
  }

  let subAcc = 0;
  const unsubs: (() => void)[] = new Array(COMPUTEDS);
  for (let j = 0; j < COMPUTEDS; j++) {
    const a1 = atoms[j * 2]!;
    const a2 = atoms[j * 2 + 1]!;
    const comp = scope.computed(() => a1.get() + a2.get());
    unsubs[j] = scope.subscribe(comp, (v) => {
      subAcc += v;
    });
  }

  let seq = 0;
  try {
    const timing = measureTimed(BATCHES_PER_RUN, () => {
      subAcc = 0;
      for (let b = 0; b < BATCHES_PER_RUN; b++) {
        const base = ++seq * 1000;
        scope.batch(() => {
          for (let w = 0; w < WRITES_PER_BATCH; w++) {
            atoms[w % ATOMS]!.set(base + w);
          }
        });
      }
      return subAcc;
    });
    return {
      ...timing,
      writesPerBatch: WRITES_PER_BATCH,
      usPerBatch: round(timing.usPerOp, 2),
      nsPerWrite: round(timing.nsPerOp / WRITES_PER_BATCH, 2),
    };
  } finally {
    for (let j = 0; j < COMPUTEDS; j++) unsubs[j]!();
  }
}

function benchB7OptimisticRebase1k(cand: CandidateModule) {
  const probe = cand.createScope();
  if (typeof probe.createOptimisticLayer !== 'function') {
    return { supported: false as const };
  }

  const CYCLES = 1_000;
  const scope = cand.createScope();
  const likes = scope.atom(10);
  const derived = scope.computed(() => likes.get() * 2);
  let subAcc = 0;
  const unsub = scope.subscribe(likes, (v) => {
    subAcc += v;
  });

  let base = 10;
  try {
    const timing = measureTimed(CYCLES, () => {
      subAcc = 0;
      let acc = 0;
      for (let i = 0; i < CYCLES; i++) {
        const l1 = scope.createOptimisticLayer!();
        l1.update(likes, (n) => n + 1);
        const l2 = scope.createOptimisticLayer!();
        l2.update(likes, (n) => n + 1);
        base += 5;
        likes.set(base);
        acc += derived.get();
        l1.revert();
        base += 1;
        l2.settle(() => likes.set(base));
        acc += likes.get();
      }
      return acc + subAcc;
    });
    return {
      supported: true as const,
      ...timing,
      usPerCycle: round(timing.usPerOp, 3),
    };
  } finally {
    unsub();
  }
}

function benchB8Ssr500Scopes(cand: CandidateModule) {
  if (!cand.capabilities.ssrIsolated) {
    return { supported: false as const };
  }

  const SCOPES = 500;
  const ATOMS = 20;
  const COMPUTEDS = 10;
  const keys = Array.from({ length: ATOMS }, (_, i) => `k${i}`);

  const timing = measureTimed(SCOPES, () => {
    let acc = 0;
    for (let s = 0; s < SCOPES; s++) {
      const ssrScope = cand.createScope({ mode: 'ssr' });
      const ssrAtoms: WritableSignal<number>[] = new Array(ATOMS);
      for (let i = 0; i < ATOMS; i++) {
        ssrAtoms[i] = ssrScope.atom(s + i, { key: keys[i]! });
      }
      for (let j = 0; j < COMPUTEDS; j++) {
        const a1 = ssrAtoms[j * 2]!;
        const a2 = ssrAtoms[j * 2 + 1]!;
        const c = ssrScope.computed(() => a1.get() + a2.get());
        acc += c.get();
      }
      const snap = ssrScope.dehydrate!();

      const clientScope = cand.createScope({ mode: 'client' });
      const clientAtoms: WritableSignal<number>[] = new Array(ATOMS);
      for (let i = 0; i < ATOMS; i++) {
        clientAtoms[i] = clientScope.atom(0, { key: keys[i]! });
      }
      clientScope.hydrate!(snap);
      for (let j = 0; j < COMPUTEDS; j++) {
        const a1 = clientAtoms[j * 2]!;
        const a2 = clientAtoms[j * 2 + 1]!;
        const c = clientScope.computed(() => a1.get() + a2.get());
        acc += c.get();
      }
    }
    return acc;
  });

  return {
    supported: true as const,
    ...timing,
    msFor500Scopes: timing.medianMs,
    usPerScope: round(timing.usPerOp, 2),
  };
}

function benchB9Collection50kUpdate(cand: CandidateModule) {
  const probe = cand.createScope();
  if (typeof probe.createCollection !== 'function') {
    return { supported: false as const };
  }

  const ROW_COUNT = 50_000;
  const UPDATES = cand.capabilities.incrementalCollection ? 200 : 20;
  const rng = makeRng(987654321);

  const initialRows: RowRecord[] = new Array(ROW_COUNT);
  for (let i = 0; i < ROW_COUNT; i++) {
    initialRows[i] = {
      id: i,
      score: Math.floor(rng() * 1000),
      active: rng() < 0.75,
    };
  }

  const updateIds = new Int32Array(UPDATES);
  const updateScores = new Int32Array(UPDATES);
  for (let u = 0; u < UPDATES; u++) {
    updateIds[u] = Math.floor(rng() * ROW_COUNT);
    const kind = u % 4;
    if (kind === 0) updateScores[u] = 980 + Math.floor(rng() * 100);
    else if (kind === 1) updateScores[u] = 700 + Math.floor(rng() * 280);
    else if (kind === 2) updateScores[u] = Math.floor(rng() * 700);
    else updateScores[u] = 950 + Math.floor(rng() * 80);
  }

  const scope = cand.createScope();
  const col = scope.createCollection!(initialRows);
  let subAcc = 0;
  const unsub = col.subscribeTopK(700, 50, (rows) => {
    if (rows.length > 0) subAcc += rows[0]!.score + rows[rows.length - 1]!.id;
  });

  let pass = 0;
  try {
    const timing = measureTimed(
      UPDATES,
      () => {
        subAcc = 0;
        pass++;
        const offset = (pass & 7) - 3;
        for (let u = 0; u < UPDATES; u++) {
          col.updateRow(updateIds[u]!, { score: updateScores[u]! + offset });
        }
        return subAcc;
      },
      {
        minWarmupMs: 160,
        minWarmupRuns: cand.capabilities.incrementalCollection ? 3 : 2,
        measuredRuns: 5,
      },
    );
    return {
      supported: true as const,
      ...timing,
      msPerUpdate: round(timing.msPerOp, 4),
      usPerUpdate: round(timing.usPerOp, 2),
    };
  } finally {
    unsub();
  }
}

async function benchB10BundleAndMemory(cand: CandidateModule) {
  const entryPath = path.resolve(BENCH_DIR, cand.coreEntryFile);
  const bundle = await rolldown({
    input: entryPath,
    cwd: BENCH_DIR,
    treeshake: true,
    resolve: {
      modules: [path.join(BENCH_DIR, 'node_modules'), 'node_modules'],
    },
  });
  let code: Buffer;
  try {
    const generated = await bundle.generate({
      format: 'esm',
      minify: true,
      comments: false,
    });
    code = Buffer.from(generated.output[0]!.code, 'utf8');
  } finally {
    await bundle.close();
  }
  const minifiedBytes = code.byteLength;
  const gzippedBytes = zlib.gzipSync(code, { level: 9 }).byteLength;

  const COUNT = 10_000;
  const samples: number[] = [];

  for (let run = 0; run < 4; run++) {
    const atoms: WritableSignal<number>[] = new Array(COUNT);
    const unsubs: (() => void)[] = new Array(COUNT);
    let memSink = 0;
    const sharedListener = (v: number) => {
      memSink += v;
    };

    forceGC();
    const heapBefore = process.memoryUsage().heapUsed;

    const scope = cand.createScope();
    for (let i = 0; i < COUNT; i++) {
      const a = scope.atom(i);
      atoms[i] = a;
      unsubs[i] = scope.subscribe(a, sharedListener);
    }

    forceGC();
    const heapAfter = process.memoryUsage().heapUsed;

    atoms[0]!.set(123456);
    GLOBAL_SINK += memSink + atoms[COUNT - 1]!.get();

    for (let i = 0; i < COUNT; i++) {
      unsubs[i]!();
    }

    if (run >= 1) {
      samples.push(Math.max(0, heapAfter - heapBefore));
    }
  }

  const retainedHeapBytes = Math.round(median(samples));
  return {
    coreEntryFile: cand.coreEntryFile,
    minifiedBytes,
    minifiedKB: round(minifiedBytes / 1024, 2),
    gzippedBytes,
    gzippedKB: round(gzippedBytes / 1024, 2),
    atomsAndSubsCount: COUNT,
    retainedHeapBytes,
    retainedHeapKB: round(retainedHeapBytes / 1024, 2),
    bytesPerAtomSub: round(retainedHeapBytes / COUNT, 1),
    heapSamplesBytes: samples,
  };
}

async function runBenchmarksForCandidate(cand: CandidateModule) {
  // Brief CPU frequency spin-up inside the fresh worker process
  {
    const t0 = performance.now();
    let spin = 0;
    while (performance.now() - t0 < 80) {
      for (let i = 0; i < 50_000; i++) spin = (spin + i * 3) | 0;
    }
    GLOBAL_SINK += spin;
  }

  // Run pure-scalar benchmarks FIRST so object/array/custom-compare benchmarks
  // never pollute V8 scalar inline caches (critical for fair @tanstack/store measurement).
  const B1_single_rw = benchB1SingleRW(cand);
  forceGC();

  const B3a_diamond_depth50_propagate = benchB3aDiamondPropagate(cand);
  forceGC();

  const B3b_diamond_depth50_cutoff = benchB3bDiamondCutoff(cand);
  forceGC();

  const B4_dynamic_dep_flip = benchB4DynamicDepFlip(cand);
  forceGC();

  const B5_sub_churn_10k = benchB5SubChurn10k(cand);
  forceGC();

  const B6_batch_1000_writes = benchB6Batch1000Writes(cand);
  forceGC();

  const B7_optimistic_rebase_1k = benchB7OptimisticRebase1k(cand);
  forceGC();

  const B8_ssr_500_scopes = benchB8Ssr500Scopes(cand);
  forceGC();

  // Run B2b before B2a so tanstack-atom's decomposed scalar ceiling stays monomorphic
  const B2b_form_1000_setKey = benchB2bForm1000SetKey(cand);
  forceGC();

  const B2a_form_1000_set_immutable = benchB2aForm1000SetImmutable(cand);
  forceGC();

  const B9_collection_50k_update = benchB9Collection50kUpdate(cand);
  forceGC();

  const B10_bundle_and_memory = await benchB10BundleAndMemory(cand);
  forceGC();

  // Return in canonical B1..B10 key order
  return {
    checksumSink: GLOBAL_SINK,
    benchmarks: {
      B1_single_rw,
      B2a_form_1000_set_immutable,
      B2b_form_1000_setKey,
      B3a_diamond_depth50_propagate,
      B3b_diamond_depth50_cutoff,
      B4_dynamic_dep_flip,
      B5_sub_churn_10k,
      B6_batch_1000_writes,
      B7_optimistic_rebase_1k,
      B8_ssr_500_scopes,
      B9_collection_50k_update,
      B10_bundle_and_memory,
    },
  };
}

// ============================================================================
// Formatting Helpers for Clean Stdout Summary Tables
// ============================================================================

function pad(str: string, len: number, right = false): string {
  if (str.length >= len) return str.slice(0, len);
  const gap = ' '.repeat(len - str.length);
  return right ? gap + str : str + gap;
}

function printTable(title: string, headers: string[], rows: string[][], rightAlignCols: Set<number>): void {
  const widths = headers.map((h, i) => {
    let w = h.length;
    for (const r of rows) w = Math.max(w, (r[i] ?? '').length);
    return w;
  });

  console.log(`\n=== ${title} ===`);
  const headerLine = headers
    .map((h, i) => pad(h, widths[i]!, rightAlignCols.has(i)))
    .join(' | ');
  const sepLine = widths.map((w) => '-'.repeat(w)).join('-+-');
  console.log(headerLine);
  console.log(sepLine);
  for (const r of rows) {
    console.log(
      r.map((cell, i) => pad(cell, widths[i]!, rightAlignCols.has(i))).join(' | '),
    );
  }
}

function invokeWorker<T>(flag: '--worker-correctness' | '--worker-bench', candId: string): T {
  const stdout = execFileSync(
    process.execPath,
    ['--expose-gc', __filename, flag, candId],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 180_000 },
  );
  const marker = '__BENCH_JSON__';
  const idx = stdout.lastIndexOf(marker);
  if (idx === -1) {
    throw new Error(`Worker (${flag} ${candId}) produced no JSON marker:\n${stdout}`);
  }
  return JSON.parse(stdout.slice(idx + marker.length).trim()) as T;
}

// ============================================================================
// Main Entrypoint (Orchestrator + Isolated Per-Candidate Workers)
// ============================================================================

async function main(): Promise<void> {
  // Worker Mode 1: Isolated Correctness Gate for a single candidate
  const corrWorkerIdx = process.argv.indexOf('--worker-correctness');
  if (corrWorkerIdx !== -1) {
    const id = process.argv[corrWorkerIdx + 1]!;
    const cand = await loadCandidate(id);
    const correctness = runCorrectnessGateForCandidate(cand);
    process.stdout.write(
      `__BENCH_JSON__${JSON.stringify({
        id: cand.id,
        name: cand.name,
        architecture: cand.architecture,
        coreEntryFile: cand.coreEntryFile,
        capabilities: cand.capabilities,
        correctness,
      })}\n`,
    );
    return;
  }

  // Worker Mode 2: Isolated Performance, Memory & Bundle Benchmarks for a single candidate
  const benchWorkerIdx = process.argv.indexOf('--worker-bench');
  if (benchWorkerIdx !== -1) {
    const id = process.argv[benchWorkerIdx + 1]!;
    const cand = await loadCandidate(id);
    const result = await runBenchmarksForCandidate(cand);
    process.stdout.write(`__BENCH_JSON__${JSON.stringify(result)}\n`);
    return;
  }

  // Orchestrator Mode
  const onlyCorrectness = process.argv.includes('--correctness-only');

  console.log(
    `Node ${process.version} | platform: ${process.platform}/${process.arch} | expose-gc: ${typeof (globalThis as { gc?: unknown }).gc === 'function'} | process-isolated per candidate`,
  );
  console.log(`Candidates (${CANDIDATE_MANIFEST.length}): ${CANDIDATE_MANIFEST.map((c) => c.id).join(', ')}`);

  // --------------------------------------------------------------------------
  // Phase 1: Isolated Correctness Gate (ALL 7 candidates)
  // --------------------------------------------------------------------------
  interface CandidateMetaAndCorrectness {
    id: string;
    name: string;
    architecture: string;
    coreEntryFile: string;
    capabilities: CandidateModule['capabilities'];
    correctness: CorrectnessReport;
  }

  const candMetaList: CandidateMetaAndCorrectness[] = [];
  for (const entry of CANDIDATE_MANIFEST) {
    candMetaList.push(
      invokeWorker<CandidateMetaAndCorrectness>('--worker-correctness', entry.id),
    );
  }

  const testNames = [
    'basic_and_diamond',
    'early_cutoff',
    'dynamic_deps',
    'undefined_set',
    'exception_recovery',
    'ssr_isolation',
    'object_store_fanout',
    'optimistic_rebase',
    'collection_accuracy',
  ];

  const shortTestHeaders = [
    'Candidate',
    'Diamond',
    'Cutoff',
    'DynDep',
    'Undef',
    'ExcRec',
    'SSR',
    'ObjFan',
    'OptReb',
    'ColAcc',
  ];
  const corrRows = candMetaList.map((cm) => [
    cm.id,
    ...testNames.map((t) => {
      const r = cm.correctness[t]!;
      if (r.skipped) return 'N/A';
      return r.passed ? 'PASS' : 'FAIL';
    }),
  ]);
  printTable('CORRECTNESS GATE (9 CHECKS, PROCESS-ISOLATED PER CANDIDATE)', shortTestHeaders, corrRows, new Set());

  console.log('\nCorrectness Failures & Key Details:');
  for (const cm of candMetaList) {
    for (const t of testNames) {
      const r = cm.correctness[t]!;
      if (!r.passed) {
        console.log(`  [FAIL] ${cm.id} :: ${t} -> ${r.detail}`);
      } else if (
        t === 'object_store_fanout' ||
        t === 'optimistic_rebase' ||
        t === 'collection_accuracy'
      ) {
        if (!r.skipped || r.metrics?.cowDraftPassed) {
          console.log(`  [INFO] ${cm.id} :: ${t} -> ${r.detail}`);
        }
      }
    }
  }

  if (onlyCorrectness) {
    return;
  }

  // --------------------------------------------------------------------------
  // Phase 2: Isolated 10 Empirical Benchmarks (ALL 7 candidates)
  // --------------------------------------------------------------------------
  const benchmarksByCand: Record<string, Record<string, any>> = {};
  let totalChecksumSink = 0;

  for (const cm of candMetaList) {
    console.log(`\nRunning isolated benchmarks for [${cm.id}] ${cm.name}...`);
    const workerOut = invokeWorker<{ checksumSink: number; benchmarks: Record<string, any> }>(
      '--worker-bench',
      cm.id,
    );
    benchmarksByCand[cm.id] = workerOut.benchmarks;
    totalChecksumSink += workerOut.checksumSink;
  }

  // --------------------------------------------------------------------------
  // Print Clean Summary Tables
  // --------------------------------------------------------------------------
  const corePerfRows = candMetaList.map((cm) => {
    const b = benchmarksByCand[cm.id]!;
    return [
      cm.id,
      `${b.B1_single_rw.nsPerOp}`,
      `${b.B2a_form_1000_set_immutable.usPerOp} (${b.B2a_form_1000_set_immutable.selectorEvalsPerUpdate})`,
      `${b.B2b_form_1000_setKey.nsPerOp}${b.B2b_form_1000_setKey.mode === 'decomposed-atom-ceiling' ? '*' : ''}`,
      `${b.B3a_diamond_depth50_propagate.usPerOp}`,
      `${b.B3b_diamond_depth50_cutoff.nsPerOp}`,
      `${b.B4_dynamic_dep_flip.nsPerOp} (${b.B4_dynamic_dep_flip.heapDeltaKB}KB)`,
    ];
  });
  printTable(
    'CORE REACTIVE BENCHMARKS (MEDIAN, LOWER IS BETTER; * = decomposed-atom ceiling)',
    [
      'Candidate',
      'B1 ns/op',
      'B2a us/op (evals)',
      'B2b ns/op',
      'B3a us/op',
      'B3b ns/op',
      'B4 ns/op (heapΔ)',
    ],
    corePerfRows,
    new Set([1, 2, 3, 4, 5, 6]),
  );

  const scalePerfRows = candMetaList.map((cm) => {
    const b = benchmarksByCand[cm.id]!;
    return [
      cm.id,
      `${b.B5_sub_churn_10k.medianMs}ms (${b.B5_sub_churn_10k.retainedHeapKB}KB)`,
      `${b.B6_batch_1000_writes.usPerBatch}us`,
      b.B7_optimistic_rebase_1k.supported ? `${b.B7_optimistic_rebase_1k.usPerCycle}us` : 'N/A',
      b.B8_ssr_500_scopes.supported ? `${b.B8_ssr_500_scopes.msFor500Scopes}ms` : 'N/A',
      b.B9_collection_50k_update.supported
        ? `${b.B9_collection_50k_update.msPerUpdate}ms (${b.B9_collection_50k_update.usPerUpdate}us)`
        : 'N/A',
    ];
  });
  printTable(
    'CHURN, BATCH, OPTIMISTIC, SSR & COLLECTION BENCHMARKS (MEDIAN, LOWER IS BETTER)',
    [
      'Candidate',
      'B5 10k churn (ret)',
      'B6 batch/1k',
      'B7 opt cyc',
      'B8 500 SSR',
      'B9 50k upd',
    ],
    scalePerfRows,
    new Set([1, 2, 3, 4, 5]),
  );

  const bundleMemRows = candMetaList.map((cm) => {
    const b10 = benchmarksByCand[cm.id]!.B10_bundle_and_memory;
    return [
      cm.id,
      `${b10.minifiedBytes} B (${b10.minifiedKB} KB)`,
      `${b10.gzippedBytes} B (${b10.gzippedKB} KB)`,
      `${b10.retainedHeapKB} KB`,
      `${b10.bytesPerAtomSub} B`,
    ];
  });
  printTable(
    'B10: BUNDLE SIZE (ESBUILD MIN+GZIP) & MEMORY (10k ATOMS + 10k SUBS)',
    ['Candidate', 'Minified', 'Gzipped', 'Heap (10k+10k)', 'Bytes/Atom+Sub'],
    bundleMemRows,
    new Set([1, 2, 3, 4]),
  );

  // --------------------------------------------------------------------------
  // Write Structured JSON to bench/results.json
  // --------------------------------------------------------------------------
  const output = {
    meta: {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      exposeGc: typeof (globalThis as { gc?: unknown }).gc === 'function',
      isolationMode: 'process-isolated-per-candidate',
      checksumSink: totalChecksumSink,
      candidateBugFixes: [
        {
          candidate: 'cand-c-soa',
          file: 'bench/candidates/cand_c_soa_flat.ts',
          bug: 'flush() catch block aborted remaining queued subscribers without running them, leaving downstream computeds F_DIRTY while a subsequent unrelated flush cleared hasAbortedFlush = false, poisoning surviving downstream subscribers.',
          fix: 'Drained remaining queued subscribers inside flush() catch block (each wrapped in try/catch) so dirty upstream computeds refresh cleanly without adding any happy-path overhead.',
        },
        {
          candidate: 'cand-e-delta',
          file: 'bench/candidates/cand_e_delta_hybrid.ts',
          bug: 'DeltaScope stored mode ("ssr" | "client") but did not suppress watcher registration when mode === "ssr".',
          fix: 'Added early return NOOP when mode === "ssr" in DeltaScope.subscribe, ObjectStoreImpl.subscribeField, and DeltaCollection.subscribeTopK.',
        },
      ],
    },
    candidates: candMetaList.map((cm) => ({
      id: cm.id,
      name: cm.name,
      architecture: cm.architecture,
      coreEntryFile: cm.coreEntryFile,
      capabilities: cm.capabilities,
      correctness: cm.correctness,
      benchmarks: benchmarksByCand[cm.id],
    })),
  };

  writeFileSync(RESULTS_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(`\nWrote full structured benchmark results to ${RESULTS_PATH}`);
  console.log(`Checksum sink: ${totalChecksumSink}`);
}

main().catch((err) => {
  console.error('Fatal benchmark runner error:', err);
  process.exit(1);
});
