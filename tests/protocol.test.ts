import assert from 'node:assert/strict';
import { createScope, type Unsubscribe } from '../src/index.ts';
import type { AtomNode, Link, ScopeImpl } from '../src/core/internal.ts';
import { hydratable } from '../src/ssr/index.ts';
import { StmConflictError, createDraft, createOptimisticLayer } from '../src/transactions/index.ts';
import { focus } from '../src/optics/index.ts';
import {
  attachInspector,
  createSyncBridge,
  fromExternalSource,
  type ComputeTraceEvent,
  type ExternalSource,
  type FlushTraceEvent,
  type StatePatch,
  type SyncAdapter,
  type WriteTraceEvent,
} from '../src/protocol/index.ts';

function subLinkCount(node: unknown): number {
  let n = 0;
  for (let l: Link | undefined = (node as AtomNode<unknown>)._subs; l; l = l.b) n++;
  return n;
}

function createMockExternalSource<T>(initial: T): {
  source: ExternalSource<T>;
  set: (next: T, notify?: boolean) => void;
  pushRaw: (next: T) => void;
  readonly subscribeCalls: number;
  readonly unsubscribeCalls: number;
  readonly activeListeners: number;
} {
  let current = initial;
  const listeners = new Set<(next: T) => void>();
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;

  return {
    source: {
      getSnapshot: () => current,
      subscribe(onUpdate) {
        subscribeCalls++;
        listeners.add(onUpdate);
        return () => {
          unsubscribeCalls++;
          listeners.delete(onUpdate);
        };
      },
    },
    set(next: T, notify = true) {
      current = next;
      if (notify) {
        for (const fn of Array.from(listeners)) fn(next);
      }
    },
    pushRaw(next: T) {
      current = next;
      for (const fn of Array.from(listeners)) fn(next);
    },
    get subscribeCalls(): number {
      return subscribeCalls;
    },
    get unsubscribeCalls(): number {
      return unsubscribeCalls;
    },
    get activeListeners(): number {
      return listeners.size;
    },
  };
}

function testFromExternalSource(): void {
  const scope = createScope();
  const mock = createMockExternalSource({ id: 1, tag: 'a' });
  const ext = fromExternalSource(mock.source, {
    scope,
    equals: (x, y) => x.id === y.id,
  });

  // Unwatched reads poll getSnapshot() fresh without subscribing
  assert.deepStrictEqual(ext.get(), { id: 1, tag: 'a' });
  assert.strictEqual(mock.subscribeCalls, 0);

  // Unwatched computed propagates F_EXTERNAL and observes fresh external mutations
  // even across unrelated atom writes
  const unrelated = scope.atom(0);
  let compRuns = 0;
  const derived = scope.computed(() => {
    compRuns++;
    return `${ext.get().id}:${ext.get().tag}`;
  });
  assert.strictEqual(derived.get(), '1:a');
  assert.strictEqual(compRuns, 1);

  unrelated.set(1);
  assert.strictEqual(derived.get(), '1:a');
  assert.strictEqual(compRuns, 1);

  mock.set({ id: 2, tag: 'b' }, false);
  assert.strictEqual(derived.get(), '2:b');
  assert.strictEqual(compRuns, 2);

  // Subscribing lazily attaches external listener & honors custom equals
  const seen: string[] = [];
  const unsub = derived.subscribe((v) => seen.push(v));
  assert.strictEqual(mock.subscribeCalls, 1);
  assert.strictEqual(mock.activeListeners, 1);

  mock.set({ id: 2, tag: 'b-same-id' }); // equal by custom equals -> suppressed
  assert.deepStrictEqual(seen, []);

  mock.set({ id: 3, tag: 'c' });
  assert.deepStrictEqual(seen, ['3:c']);

  // Unsubscribing cleans up external listener and resumes unwatched polling
  unsub();
  assert.strictEqual(mock.unsubscribeCalls, 1);
  assert.strictEqual(mock.activeListeners, 0);

  mock.set({ id: 4, tag: 'd' }, false);
  assert.strictEqual(ext.get().id, 4);
  assert.strictEqual(derived.get(), '4:d');

  // Stale callback emitted by buggy external source after unsubscribe is ignored
  let leakedCallback: ((v: number) => void) | undefined;
  let extVal = 10;
  const leakySource: ExternalSource<number> = {
    getSnapshot: () => extVal,
    subscribe(cb) {
      leakedCallback = cb;
      return () => {};
    },
  };
  const leakySig = fromExternalSource(leakySource, scope);
  const leakySeen: number[] = [];
  const stopLeaky = leakySig.subscribe((v) => leakySeen.push(v));
  extVal = 20;
  leakedCallback!(20);
  assert.deepStrictEqual(leakySeen, [20]);
  stopLeaky();
  extVal = 30;
  leakedCallback!(30); // must be ignored after unsubscribe
  assert.deepStrictEqual(leakySeen, [20]);

  // SSR mode never subscribes to external source, but reads fresh snapshots
  const ssrScope = createScope({ mode: 'ssr' });
  const ssrMock = createMockExternalSource('ssr-0');
  const ssrExt = fromExternalSource(ssrMock.source, ssrScope);
  assert.strictEqual(ssrExt.get(), 'ssr-0');
  const ssrUnsub = ssrExt.subscribe(() => {
    assert.fail('SSR subscription should never fire');
  });
  assert.strictEqual(ssrMock.subscribeCalls, 0);
  ssrMock.set('ssr-1', false);
  assert.strictEqual(ssrExt.get(), 'ssr-1');
  ssrUnsub();

  // Regression (Bug 1): ExternalSourceNode inside Draft (direct get, draft.run, computed)
  // records STM read-set & commit({ verifyReads: true }) detects both watched and unwatched changes
  const extNum = createMockExternalSource(100);
  const extSig = fromExternalSource(extNum.source, scope);
  const extComp = scope.computed(() => extSig.get() + 1);
  const target = scope.atom(0);

  // 1) Unwatched external read via draft.run() + unwatched mutation before commit -> StmConflictError
  const d1 = createDraft(scope);
  const v1 = d1.run(() => extSig.get());
  assert.strictEqual(v1, 100);
  d1.set(target, v1 + 5);
  extNum.set(101, false); // mutated while unwatched
  assert.throws(() => d1.commit({ verifyReads: true }), StmConflictError);
  assert.strictEqual(target.get(), 0);

  // 2) Unwatched external read via computed inside draft -> StmConflictError on mutation
  const d2 = createDraft(scope);
  assert.strictEqual(d2.get(extComp), 102);
  d2.set(target, 42);
  extNum.set(102, false);
  assert.throws(() => d2.commit({ verifyReads: true }), StmConflictError);
  assert.strictEqual(target.get(), 0);

  // 3) No external change -> verifyReads succeeds
  const d3 = createDraft(scope);
  assert.strictEqual(
    d3.run(() => extSig.get()),
    102,
  );
  d3.set(target, 77);
  d3.commit({ verifyReads: true });
  assert.strictEqual(target.get(), 77);

  // 4) Watched external source change -> verifyReads throws StmConflictError
  const stopWatch = extSig.subscribe(() => {});
  const d4 = createDraft(scope);
  assert.strictEqual(d4.get(extSig), 102);
  d4.set(target, 88);
  extNum.set(200, true);
  assert.throws(() => d4.commit({ verifyReads: true }), StmConflictError);
  assert.strictEqual(target.get(), 77);
  stopWatch();
  assert.strictEqual(subLinkCount(extSig), 0);
}

function testCreateSyncBridge(): void {
  const scope = createScope();
  const pushedBatches: (readonly StatePatch[])[] = [];
  let remoteListener: ((patches: readonly StatePatch[]) => void) | undefined;
  let remoteUnsubCount = 0;

  const adapter: SyncAdapter = {
    push(patches) {
      pushedBatches.push(patches);
    },
    subscribe(onRemotePatches) {
      remoteListener = onRemotePatches;
      return () => {
        remoteUnsubCount++;
        remoteListener = undefined;
      };
    },
  };

  const user = hydratable('user', 'Ada', { scope });
  const secret = hydratable('internal.secret', 'hidden', { scope });
  const explicitAtom = scope.atom(1);
  const rootObj = scope.atom({ title: 'v1' });
  const titleLens = focus(rootObj, 'title');

  let txCount = 0;
  const bridge = createSyncBridge(scope, adapter, {
    atoms: {
      explicit: explicitAtom,
      title: titleLens,
    },
    filter: (k) => !k.startsWith('internal.'),
    createTxId: () => `custom_${++txCount}`,
  });

  // Batched local writes coalesce into a single push with one txId; filtered keys excluded
  scope.batch(() => {
    user.set('Grace');
    user.set('Linus'); // last write wins within batch
    secret.set('still-hidden');
    explicitAtom.set(2);
    assert.strictEqual(bridge.pendingCount, 2);
  });

  assert.strictEqual(bridge.pendingCount, 0);
  assert.strictEqual(pushedBatches.length, 1);
  assert.deepStrictEqual(pushedBatches[0], [
    { key: 'user', value: 'Linus', origin: 'local', txId: 'custom_1' },
    { key: 'explicit', value: 2, origin: 'local', txId: 'custom_1' },
  ]);

  // Manual flush() inside a batch pushes immediately
  scope.batch(() => {
    user.set('Margaret');
    assert.strictEqual(bridge.pendingCount, 1);
    bridge.flush();
    assert.strictEqual(bridge.pendingCount, 0);
  });
  assert.strictEqual(pushedBatches.length, 2);
  assert.deepStrictEqual(pushedBatches[1], [
    { key: 'user', value: 'Margaret', origin: 'local', txId: 'custom_2' },
  ]);

  // Optimistic layer updates must NOT trigger local sync pushes; remote patches rebase them
  const layer = createOptimisticLayer(scope);
  layer.update(explicitAtom, (n) => n + 10);
  assert.strictEqual(explicitAtom.get(), 12);
  assert.strictEqual(pushedBatches.length, 2);

  // Remote patches update keyed, explicit, lens, and late-registered atoms without echoing back
  const userSeen: string[] = [];
  const uUser = user.subscribe((v) => userSeen.push(v));
  remoteListener!([
    { key: 'user', value: 'Katherine', origin: 'remote', txId: 'r1' },
    { key: 'explicit', value: 5, origin: 'remote', txId: 'r1' },
    { key: 'title', value: 'v2', origin: 'remote', txId: 'r1' },
    { key: 'internal.secret', value: 'blocked', origin: 'remote', txId: 'r1' },
    { key: 'lateKey', value: 999, origin: 'remote', txId: 'r1' },
  ]);

  assert.strictEqual(pushedBatches.length, 2); // zero echo loop
  assert.strictEqual(user.get(), 'Katherine');
  assert.deepStrictEqual(userSeen, ['Katherine']);
  assert.strictEqual(explicitAtom.get(), 15); // rebased: remote base 5 + optimistic +10
  assert.strictEqual(rootObj.get().title, 'v2');
  assert.strictEqual(secret.get(), 'still-hidden'); // filtered out

  // Out-of-order remote patch buffered in _hydrated and consumed by late atom
  const lateAtom = hydratable('lateKey', 0, { scope });
  assert.strictEqual(lateAtom.get(), 999);
  assert.strictEqual((scope as ScopeImpl)._hydrated, undefined);

  layer.revert();
  assert.strictEqual(explicitAtom.get(), 5);
  uUser();

  // dispose() cancels pending pushes and tears down instrumentation + remote subscription
  scope.batch(() => {
    user.set('AfterDisposePending');
    assert.strictEqual(bridge.pendingCount, 1);
    bridge.dispose();
    assert.strictEqual(bridge.pendingCount, 0);
  });
  bridge.dispose(); // idempotent
  assert.strictEqual(pushedBatches.length, 2);
  assert.strictEqual(remoteUnsubCount, 1);
  assert.strictEqual((scope as ScopeImpl)._inst, undefined);
}

function testAttachInspectorAndErrorSources(): void {
  const scope = createScope();
  const scImpl = scope as ScopeImpl;
  const writes: WriteTraceEvent[] = [];
  const computes: ComputeTraceEvent[] = [];
  const flushes: FlushTraceEvent[] = [];
  const errors: { err: unknown; source: 'compute' | 'effect' | 'flushHook' }[] = [];

  const unsub1 = attachInspector(scope, {
    onWrite: (e) => writes.push(e),
    onCompute: (e) => computes.push(e),
    onFlush: (e) => flushes.push(e),
    onError: (err, source) => errors.push({ err, source }),
  });

  // Second concurrent inspector composes cleanly via InstHub
  const writes2: WriteTraceEvent[] = [];
  const unsub2 = attachInspector(scope, {
    onWrite: (e) => writes2.push(e),
  });

  const a = hydratable('count', 1, { scope });
  const parity = scope.computed(() => a.get() & 1);
  const seen: number[] = [];
  const uParity = parity.subscribe((v) => seen.push(v));

  assert.strictEqual(computes.length, 1);
  assert.strictEqual(computes[0]!.changed, true);
  assert.ok(computes[0]!.durationMs >= 0);

  // Same parity -> write + compute(changed: false) + flush(effectCount: 0)
  a.set(3);
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0]!.key, 'count');
  assert.strictEqual(writes[0]!.prevValue, 1);
  assert.strictEqual(writes[0]!.nextValue, 3);
  assert.strictEqual(writes[0]!.version, 1);
  assert.strictEqual(writes2.length, 1);
  assert.strictEqual(computes.length, 2);
  assert.strictEqual(computes[1]!.changed, false);
  assert.strictEqual(flushes.length, 1);
  assert.strictEqual(flushes[0]!.effectCount, 0);

  // Different parity -> flush(effectCount: 1)
  a.set(4);
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(flushes[1]!.effectCount, 1);
  uParity();

  // Regression (Bug 2): accurate onError source classification ('compute' vs 'effect' vs 'flushHook')
  // 1) Throwing computed during watched flush -> reported ONCE as 'compute' (NOT duplicated as 'effect')
  const boomFlag = scope.atom(false);
  const boomComp = scope.computed(() => {
    if (boomFlag.get()) throw new Error('comp-boom');
    return 1;
  });
  const uBoomComp = boomComp.subscribe(() => {});
  assert.throws(() => boomFlag.set(true), /comp-boom/);
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0]!.source, 'compute');
  assert.match((errors[0]!.err as Error).message, /comp-boom/);
  uBoomComp();

  // 2) Throwing subscriber listener -> reported as 'effect'
  const effAtom = scope.atom(0);
  const uEffBoom = effAtom.subscribe((v) => {
    if (v === 1) throw new Error('eff-boom');
  });
  assert.throws(() => effAtom.set(1), /eff-boom/);
  assert.strictEqual(errors.length, 2);
  assert.strictEqual(errors[1]!.source, 'effect');
  assert.match((errors[1]!.err as Error).message, /eff-boom/);
  uEffBoom();

  // 3) Throwing flush hook (e.g. SyncAdapter.push throwing synchronously) -> reported as 'flushHook'
  const hookAtom = hydratable('hookKey', 0, { scope });
  const throwingBridge = createSyncBridge(scope, {
    push() {
      throw new Error('hook-boom');
    },
    subscribe: () => () => {},
  });
  assert.throws(() => hookAtom.set(1), /hook-boom/);
  assert.strictEqual(errors.length, 3);
  assert.strictEqual(errors[2]!.source, 'flushHook');
  assert.match((errors[2]!.err as Error).message, /hook-boom/);
  throwingBridge.dispose();

  // Detaching both inspectors clears sc._inst completely (zero-cost fast path)
  unsub1();
  unsub1(); // idempotent
  assert.ok(scImpl._inst !== undefined); // unsub2 still attached
  unsub2();
  assert.strictEqual(scImpl._inst, undefined);
}

function testSettleInstrumentationPreservation(): void {
  // Regression (Bug 3): attachInspector / createSyncBridge lifecycle inside OptimisticLayer.settle()
  // Case A: inspector attached BEFORE settle() sees writes ONLY on success, never on rollback
  const scA = createScope();
  const atomA = scA.atom(1);
  const writesA: number[] = [];
  const unsubA = attachInspector(scA, {
    onWrite: (e) => writesA.push(e.nextValue as number),
  });

  const lFail = createOptimisticLayer(scA);
  lFail.update(atomA, (n) => n + 10);
  assert.throws(() => {
    lFail.settle(() => {
      atomA.set(99);
      throw new Error('rollback-me');
    });
  }, /rollback-me/);
  assert.strictEqual(atomA.get(), 1);
  assert.deepStrictEqual(writesA, []);

  const lOk = createOptimisticLayer(scA);
  lOk.update(atomA, (n) => n + 5);
  lOk.settle(() => {
    atomA.set(6);
  });
  assert.deepStrictEqual(writesA, [6]);
  unsubA();
  assert.strictEqual((scA as ScopeImpl)._inst, undefined);

  // Case B: inspector attached INSIDE serverUpdate() stays attached AND writes still roll back on throw
  const scB = createScope();
  const atomB1 = scB.atom(10);
  const atomB2 = scB.atom(20);
  const writesB: number[] = [];
  let unsubLate: Unsubscribe | undefined;

  const lAttachFail = createOptimisticLayer(scB);
  lAttachFail.update(atomB1, (n) => n + 1);
  assert.throws(() => {
    lAttachFail.settle(() => {
      atomB1.set(11);
      unsubLate = attachInspector(scB, {
        onWrite: (e) => writesB.push(e.nextValue as number),
      });
      atomB2.set(22); // must still be captured in undo and rolled back!
      throw new Error('fail-after-attach');
    });
  }, /fail-after-attach/);

  assert.strictEqual(atomB1.get(), 10);
  assert.strictEqual(atomB2.get(), 20);
  assert.deepStrictEqual(writesB, []); // rolled back writes never leaked
  assert.ok((scB as ScopeImpl)._inst !== undefined); // late inspector remained attached!

  atomB2.set(25);
  assert.deepStrictEqual(writesB, [25]); // late inspector is live after settle!
  unsubLate!();
  assert.strictEqual((scB as ScopeImpl)._inst, undefined);

  // Case C: inspector attached INSIDE succeeding serverUpdate() stays attached & sees post-attach writes
  const writesC: number[] = [];
  let unsubLateOk: Unsubscribe | undefined;
  const lAttachOk = createOptimisticLayer(scB);
  lAttachOk.update(atomB1, (n) => n + 2);
  lAttachOk.settle(() => {
    atomB1.set(12); // before attach -> not forwarded to late inspector
    unsubLateOk = attachInspector(scB, {
      onWrite: (e) => writesC.push(e.nextValue as number),
    });
    atomB2.set(30); // after attach -> forwarded on settle success
  });
  assert.deepStrictEqual(writesC, [30]);
  atomB2.set(31);
  assert.deepStrictEqual(writesC, [30, 31]);

  // Case D: inspector detached INSIDE serverUpdate() clears sc._inst cleanly after settle()
  const lDetach = createOptimisticLayer(scB);
  lDetach.update(atomB1, (n) => n + 1);
  lDetach.settle(() => {
    unsubLateOk!();
    atomB1.set(13);
  });
  assert.strictEqual((scB as ScopeImpl)._inst, undefined);
  assert.deepStrictEqual(writesC, [30, 31]);

  // Case E: nested settle() rollback & success propagation
  const scE = createScope();
  const e1 = scE.atom(1);
  const e2 = scE.atom(10);
  const writesE: unknown[] = [];
  const unsubE = attachInspector(scE, {
    onWrite: (ev) => writesE.push([ev.prevValue, ev.nextValue]),
  });

  const outerFail = createOptimisticLayer(scE);
  const innerOk = createOptimisticLayer(scE);
  outerFail.update(e1, (v) => v + 1);
  innerOk.update(e2, (v) => v + 1);

  assert.throws(() => {
    outerFail.settle(() => {
      e1.set(2);
      innerOk.settle(() => {
        e2.set(11);
      });
      throw new Error('outer-boom');
    });
  }, /outer-boom/);

  assert.strictEqual(e1.get(), 1);
  assert.strictEqual(e2.get(), 10); // inner settle write was captured & rolled back by outer!
  assert.deepStrictEqual(writesE, []);

  const outerOk = createOptimisticLayer(scE);
  const innerOk2 = createOptimisticLayer(scE);
  outerOk.update(e1, (v) => v + 1);
  innerOk2.update(e2, (v) => v + 1);
  outerOk.settle(() => {
    e1.set(2);
    innerOk2.settle(() => {
      e2.set(11);
    });
  });
  assert.strictEqual(e1.get(), 2);
  assert.strictEqual(e2.get(), 11);
  assert.deepStrictEqual(writesE, [
    [1, 2],
    [10, 11],
  ]);

  unsubE();
  assert.strictEqual((scE as ScopeImpl)._inst, undefined);
}

export function test17ProtocolAndInstrumentation(): void {
  testFromExternalSource();
  testCreateSyncBridge();
  testAttachInspectorAndErrorSources();
  testSettleInstrumentationPreservation();
}
