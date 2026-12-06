//! Threaded transaction, collection, and protocol integration.
#![cfg(all(
    feature = "sync",
    feature = "tx",
    feature = "protocol",
    feature = "collections"
))]

use core::sync::atomic::{AtomicBool, AtomicI32, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::thread;
use zwire::prelude::*;

#[test]
fn remote_base_rebases_overlapping_layers_and_settles_without_flicker() {
    let scope = SyncScope::new();
    sync_hydrate_json(&scope, r#"{"n":5}"#).unwrap();
    let n = sync_hydratable(&scope, "n", 0i32);
    let alt = sync_hydratable(&scope, "alt", 0i32);
    let mut first = SyncOptimisticGuard::new(&scope);
    let mut second = SyncOptimisticGuard::new(&scope);
    second.update(n, |v| v * 2);
    first.update(n, |v| v + 1);
    assert_eq!(scope.get(n), 12);
    thread::scope(|s| {
        s.spawn(|| sync_hydrate_json(&scope, r#"{"n":20}"#).unwrap());
    });
    assert_eq!(scope.get(n), 42);
    assert_eq!(sync_dehydrate_json(&scope), r#"{"alt":0,"n":20}"#);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let snapshots = Arc::clone(&seen);
    let both = scope.computed(move |cx| (cx.get(n), cx.get(alt)));
    let _sub = scope.subscribe(both, move |v| snapshots.lock().unwrap().push(*v));
    assert_eq!(
        first.settle_with(|draft| {
            draft.set(alt, 90)?;
            Err(DraftError::Closed)
        }),
        Err(DraftError::Closed)
    );
    assert_eq!(scope.get(both), (40, 0));
    let mut replacement = SyncOptimisticGuard::new(&scope);
    replacement
        .settle_with(|draft| {
            draft.set(n, 30)?;
            draft.set(alt, 90)
        })
        .unwrap();
    assert_eq!(scope.get(both), (60, 90));
    assert_eq!(seen.lock().unwrap().as_slice(), [(40, 0), (60, 90)]);
    drop(second);
    assert_eq!(scope.get(both), (30, 90));
}

#[test]
fn concurrent_verified_commits_are_atomic() {
    let scope = SyncScope::new();
    let a = scope.atom(0);
    let b = scope.atom(0);
    let barrier = Barrier::new(2);
    let writer = || {
        let mut draft = SyncDraft::new(&scope);
        assert_eq!(draft.get(a), Ok(0));
        draft.set(a, 1).unwrap();
        draft.set(b, 1).unwrap();
        barrier.wait();
        draft.commit_verified()
    };
    thread::scope(|s| {
        let one = s.spawn(writer);
        let two = s.spawn(writer);
        let both = [one.join().unwrap(), two.join().unwrap()];
        assert_eq!(both.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(
            both.iter()
                .filter(|r| matches!(r,Err(DraftError::StmConflict{node}) if *node==a.id()))
                .count(),
            1
        );
    });
    assert_eq!((scope.get(a), scope.get(b)), (1, 1));
    let mut draft = SyncDraft::new(&scope);
    draft.set(a, 2).unwrap();
    draft.set(b, 2).unwrap();
    scope.dispose(b);
    assert_eq!(draft.commit(), Err(DraftError::Core(CoreError::Disposed)));
    assert_eq!(scope.get(a), 1);
}

type Receiver = Arc<dyn Fn(&[StatePatch]) + Send + Sync>;
#[derive(Clone, Default)]
struct Loopback {
    sent: Arc<Mutex<Vec<Vec<StatePatch>>>>,
    receiver: Arc<Mutex<Option<Receiver>>>,
}
impl ThreadSyncAdapter for Loopback {
    fn push(&self, patches: &[StatePatch]) {
        self.sent.lock().unwrap().push(patches.to_vec());
        let receive = self.receiver.lock().unwrap().clone().unwrap();
        receive(patches);
    }
    fn subscribe(&self, receive: Receiver) -> SyncCleanupFn {
        *self.receiver.lock().unwrap() = Some(receive);
        let receivers = Arc::clone(&self.receiver);
        Box::new(move || {
            receivers.lock().unwrap().take();
        })
    }
}
#[test]
fn threaded_bridge_coalesces_and_deduplicates_in_both_directions() {
    let adapter = Loopback::default();
    let scope = SyncScope::new();
    let a = sync_hydratable(&scope, "a", 0i32);
    let b = sync_hydratable(&scope, "b", 0i32);
    let mut bridge = create_thread_sync_bridge(&scope, adapter.clone());
    scope.batch(|| {
        scope.set(a, 1);
        scope.set(a, 2);
        scope.set(b, 3);
    });
    let batch = adapter.sent.lock().unwrap()[0].clone();
    assert_eq!(batch.len(), 2);
    assert_eq!(batch[0].tx_id, batch[1].tx_id);
    assert_eq!(adapter.sent.lock().unwrap().len(), 1);
    let received = adapter.receiver.lock().unwrap().clone().unwrap();
    let remote=StatePatch::vec_from_json(r#"[{"key":"a","value":7,"origin":"remote","txId":"peer-1"},{"key":"b","value":8,"origin":"remote","txId":"peer-1"}]"#).unwrap();
    received(&remote);
    assert_eq!((scope.get(a), scope.get(b)), (7, 8));
    assert_eq!(adapter.sent.lock().unwrap().len(), 1);
    scope.set(a, 10);
    received(&remote);
    assert_eq!(scope.get(a), 10);
    bridge.dispose();
    received(&remote);
    scope.set(a, 11);
    assert_eq!(adapter.sent.lock().unwrap().len(), 2);
    assert!(adapter.receiver.lock().unwrap().is_none());
}

struct Source {
    value: Arc<AtomicI32>,
    listener: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
}
impl SyncExternalSource<i32> for Source {
    fn get_snapshot(&self) -> i32 {
        self.value.load(Ordering::Acquire)
    }
    fn subscribe(&self, callback: Arc<dyn Fn() + Send + Sync>) -> SyncCleanupFn {
        *self.listener.lock().unwrap() = Some(callback);
        let listener = Arc::clone(&self.listener);
        Box::new(move || {
            listener.lock().unwrap().take();
        })
    }
}
#[test]
fn external_pulls_transitively_and_releases_watched_subscription() {
    let scope = SyncScope::new();
    let value = Arc::new(AtomicI32::new(1));
    let listener = Arc::new(Mutex::new(None));
    let ext = from_sync_external_source(
        &scope,
        Source {
            value: Arc::clone(&value),
            listener: Arc::clone(&listener),
        },
    );
    let x = scope.computed(move |cx| cx.get(ext) * 2);
    let y = scope.computed(move |cx| cx.get(x) + 1);
    assert_eq!(scope.get(y), 3);
    value.store(4, Ordering::Release);
    assert_eq!(scope.get(y), 9);
    assert!(listener.lock().unwrap().is_none());
    let sub = scope.subscribe(y, |_| {});
    let cb = listener.lock().unwrap().clone().unwrap();
    value.store(6, Ordering::Release);
    cb();
    assert_eq!(scope.get(y), 13);
    drop(sub);
    assert!(listener.lock().unwrap().is_none());
    value.store(8, Ordering::Release);
    assert_eq!(scope.get(y), 17);
}

#[test]
fn observers_run_unlocked_and_collection_writers_preserve_all_rows() {
    let scope = SyncScope::new();
    let other = scope.atom(0);
    let count = Arc::new(AtomicUsize::new(0));
    let events = Arc::clone(&count);
    let weak = scope.downgrade();
    let mut guard = attach_sync_inspector(
        &scope,
        SyncInspectorHook {
            on_write: Some(Arc::new(move |ev| {
                events.fetch_add(1, Ordering::Relaxed);
                if ev.target != other.id() {
                    weak.upgrade().unwrap().update(other, |n| n + 1);
                }
            })),
            ..SyncInspectorHook::default()
        },
    );
    let col = SyncReactiveCollection::new(&scope, |r: &(i32, i32)| r.0, |a, b| b.1.cmp(&a.1));
    let top = col.top_k_signal(3);
    thread::scope(|s| {
        for t in 0..4 {
            let col = &col;
            s.spawn(move || {
                for i in 0..20 {
                    col.upsert((t * 20 + i, i));
                }
            });
        }
    });
    assert_eq!(col.len(), 80);
    assert_eq!(scope.get(top), [(19, 19), (39, 19), (59, 19)]);
    assert_eq!(scope.get(other), 80);
    guard.dispose();
    assert_eq!(count.load(Ordering::Relaxed), 160);
}

#[test]
fn keyed_checkpoints_never_tear_across_multi_atom_commits() {
    let scope = SyncScope::new();
    let left = sync_hydratable(&scope, "left", 0i32);
    let right = sync_hydratable(&scope, "right", 0i32);
    let start = Barrier::new(2);
    thread::scope(|s| {
        s.spawn(|| {
            start.wait();
            for n in 1..=2000 {
                let mut draft = SyncDraft::new(&scope);
                draft.set(left, n).unwrap();
                draft.set(right, n).unwrap();
                draft.commit().unwrap();
            }
        });
        start.wait();
        for _ in 0..2000 {
            let checkpoint = sync_dehydrate(&scope);
            assert_eq!(checkpoint["left"], checkpoint["right"]);
        }
    });
}

#[test]
fn speculative_revisions_are_independent_from_committed_revisions() {
    let scope = SyncScope::new();
    let a = scope.atom(10);
    let mut committed = SyncDraft::new(&scope);
    let mut effective = SyncDraft::with_base(&scope, DraftBase::Effective);
    let mut layer = SyncOptimisticLayer::new(&scope);
    assert_eq!(committed.get(a), Ok(10));
    assert_eq!(effective.get(a), Ok(10));
    layer.update(a, |n| n + 1);
    layer.revert();
    assert_eq!(scope.get(a), 10);
    assert_eq!(
        effective.commit_verified(),
        Err(DraftError::StmConflict { node: a.id() })
    );
    assert!(committed.commit_verified().is_ok());
}

#[test]
fn inspector_and_subscriber_panics_drain_independently() {
    let scope = SyncScope::new();
    let a = scope.atom(0);
    let delivered = Arc::new(AtomicUsize::new(0));
    let _inspector = scope.observe_commits(|_| panic!("inspector"));
    let seen = Arc::clone(&delivered);
    let _other = scope.observe_commits(move |_| {
        seen.fetch_add(1, Ordering::Relaxed);
    });
    let _sub = scope.subscribe(a, |_| panic!("subscriber"));
    for value in 1..=2 {
        let error = std::panic::catch_unwind(core::panic::AssertUnwindSafe(|| scope.set(a, value)))
            .unwrap_err();
        assert_eq!(error.downcast_ref::<&str>(), Some(&"inspector"));
    }
    assert_eq!(delivered.load(Ordering::Relaxed), 2);
}

#[test]
fn sync_collection_migrates_keys_and_disposes_owned_rows() {
    let scope = SyncScope::new();
    let top;
    {
        let col = SyncReactiveCollection::new(&scope, |r: &(i32, i32)| r.0, Ord::cmp);
        col.upsert((1, 1));
        assert!(col.update(&1, |_| (2, 2)));
        assert!(col.get(&1).is_none());
        assert!(!col.update(&2, |old| {
            col.upsert((2, 4));
            (2, old.1 + 1)
        }));
        top = col.top_k_signal(1);
    }
    assert_eq!(scope.get(top), [(2, 4)]);
    scope.dispose(top);
    assert_eq!(scope.live_node_count(), 0);
}

#[test]
fn active_threaded_protocol_handles_do_not_retain_the_scope() {
    let adapter = Loopback::default();
    let value = Arc::new(AtomicI32::new(1));
    let listener = Arc::new(Mutex::new(None));
    let (weak, mut bridge, inspector) = {
        let scope = SyncScope::new();
        let ext = from_sync_external_source(
            &scope,
            Source {
                value: Arc::clone(&value),
                listener: Arc::clone(&listener),
            },
        );
        scope.subscribe(ext, |_| {}).detach();
        assert!(listener.lock().unwrap().is_some());
        let inspector = attach_sync_inspector(
            &scope,
            SyncInspectorHook {
                on_write: Some(Arc::new(|_| {})),
                ..SyncInspectorHook::default()
            },
        );
        let bridge = create_thread_sync_bridge(&scope, adapter.clone());
        (scope.downgrade(), bridge, inspector)
    };
    assert!(weak.upgrade().is_none());
    assert!(listener.lock().unwrap().is_none());
    bridge.dispose();
    assert!(adapter.receiver.lock().unwrap().is_none());
    drop(inspector);
}

#[test]
fn mixed_snapshot_conflicts_retry_blind_writes_and_reject_stale_reads() {
    use core::sync::atomic::AtomicBool;
    for conflict_on_read in [false, true] {
        let scope = SyncScope::new();
        let read = scope.atom(0);
        let gate = Arc::new(Barrier::new(2));
        let preparing = Arc::clone(&gate);
        let first = AtomicBool::new(true);
        let target = scope.atom_with(
            0,
            SyncAtomOptions::new().equals(move |old, next| {
                if *next == 100 && first.swap(false, Ordering::SeqCst) {
                    preparing.wait();
                    preparing.wait();
                }
                old == next
            }),
        );
        let sibling = scope.atom(0);
        let mut draft = SyncDraft::new(&scope);
        assert_eq!(draft.get(read), Ok(0));
        draft.set(target, 100).unwrap();
        draft.set(sibling, 200).unwrap();
        thread::scope(|threads| {
            let committing = threads.spawn(move || draft.commit_verified());
            gate.wait();
            scope.set(target, 5);
            if conflict_on_read {
                scope.set(read, 1);
            }
            gate.wait();
            let result = committing.join().unwrap();
            if conflict_on_read {
                assert_eq!(result, Err(DraftError::StmConflict { node: read.id() }));
                assert_eq!((scope.get(target), scope.get(sibling)), (5, 0));
            } else {
                assert_eq!(result, Ok(()));
                assert_eq!((scope.get(target), scope.get(sibling)), (100, 200));
            }
        });
    }
}

#[test]
fn settlement_panic_releases_layer_even_when_sibling_replay_panics() {
    use core::panic::AssertUnwindSafe;
    let scope = SyncScope::new();
    let target = scope.atom(10);
    let unrelated = scope.atom(0);
    let mut first = SyncOptimisticGuard::new(&scope);
    first.update(target, |v| v + 2);
    let mut sibling = SyncOptimisticGuard::new(&scope);
    sibling.update(target, |v| {
        assert_ne!(*v, 10, "invalid input");
        v + 1
    });
    assert_eq!(scope.get(target), 13);
    let failed = std::panic::catch_unwind(AssertUnwindSafe(|| {
        let _result = first.settle_with(|stage| {
            stage.set(unrelated, 99)?;
            panic!("stage failed");
        });
    }));
    assert_eq!(
        failed.unwrap_err().downcast_ref::<&str>(),
        Some(&"stage failed")
    );
    assert_eq!((scope.get(target), scope.get(unrelated)), (10, 0));
    // The sibling is still registered and can consume a subsequent valid base.
    scope.set(target, 11);
    assert_eq!(scope.get(target), 12);
    drop(sibling);
    assert_eq!(scope.get(target), 11);
}

#[test]
fn a_publication_observer_panic_keeps_the_committed_settlement() {
    use core::panic::AssertUnwindSafe;
    let scope = SyncScope::new();
    let atom = scope.atom(1);
    let mut first = SyncOptimisticLayer::new(&scope);
    first.update(atom, |v| v * 2);
    let mut sibling = SyncOptimisticGuard::new(&scope);
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&calls);
    sibling.update(atom, move |v| {
        observed.fetch_add(1, Ordering::Relaxed);
        v + 1
    });
    let before = calls.load(Ordering::Relaxed);
    let _watch = scope.subscribe(atom, |v| assert_ne!(*v, 31, "listener failed"));
    assert!(
        std::panic::catch_unwind(AssertUnwindSafe(|| {
            first.settle_with(|s| s.set(atom, 30)).unwrap();
        }))
        .is_err()
    );
    assert!(!first.is_active());
    assert_eq!(scope.get(atom), 31);
    assert_eq!(calls.load(Ordering::Relaxed), before + 1);
    drop(sibling);
    assert_eq!(scope.get(atom), 30);
}

#[test]
fn draft_computed_uses_detached_overlay_and_verifies_external_reads() {
    let scope = SyncScope::new();
    let value = Arc::new(AtomicI32::new(1));
    let ext = from_sync_external_source(
        &scope,
        Source {
            value: Arc::clone(&value),
            listener: Arc::new(Mutex::new(None)),
        },
    );
    let a = scope.atom(2);
    let x = scope.computed(move |cx| cx.get(a) + cx.get(ext));
    let y = scope.computed(move |cx| cx.untracked(|cx| cx.get(x)) * 2);
    assert_eq!(scope.get(y), 6);
    let mut draft = SyncDraft::new(&scope);
    draft.set(a, 5).unwrap();
    assert_eq!(draft.get(y), Ok(12));
    assert_eq!(scope.get(y), 6);
    value.store(3, Ordering::Release);
    assert!(
        matches!(draft.commit_verified(),Err(DraftError::StmConflict {node}) if node==ext.id())
    );
    assert_eq!(scope.get(x), 5);
    assert_eq!(scope.get(y), 6); // y intentionally reads x untracked.
}

#[test]
fn equal_and_panicking_base_writes_leave_active_intents_untouched() {
    let scope = SyncScope::new();
    let a = sync_hydratable(&scope, "a", 1);
    let count = Arc::new(AtomicUsize::new(0));
    let calls = Arc::clone(&count);
    let mut layer = SyncOptimisticGuard::new(&scope);
    layer.update(a, move |n| {
        calls.fetch_add(1, Ordering::Relaxed);
        assert_ne!(n, &3);
        n + 2
    });
    scope.set(a, 1);
    assert_eq!(count.load(Ordering::Relaxed), 1);
    assert!(std::panic::catch_unwind(core::panic::AssertUnwindSafe(|| scope.set(a, 3))).is_err());
    assert_eq!(scope.get(a), 3);
    assert_eq!(sync_dehydrate_json(&scope), r#"{"a":1}"#);
    drop(layer);
    assert_eq!(scope.get(a), 1);
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BenchRow {
    id: u32,
    score: i32,
    active: bool,
}

#[test]
fn sync_reactive_collection_prunes_out_of_boundary_top_k_writes() {
    let scope = SyncScope::new();
    let col =
        SyncReactiveCollection::new(&scope, |r: &BenchRow| r.id, |a, b| b.score.cmp(&a.score));
    col.upsert_many((0..20u32).map(|id| BenchRow {
        id,
        score: i32::try_from(id * 10).unwrap_or(0),
        active: true,
    }));
    let top3 = col.top_k_signal(3);
    let fires = Arc::new(AtomicUsize::new(0));
    let f = Arc::clone(&fires);
    let _sub = scope.subscribe(top3, move |_| {
        f.fetch_add(1, Ordering::Relaxed);
    });
    assert_eq!(
        scope
            .get(top3)
            .into_iter()
            .map(|r| r.id)
            .collect::<Vec<_>>(),
        vec![19, 18, 17]
    );

    // Updating low-ranked rows strictly outside Top-3 must not fire the subscriber.
    for id in 0..10u32 {
        col.upsert(BenchRow {
            id,
            score: 5,
            active: true,
        });
    }
    assert_eq!(fires.load(Ordering::Relaxed), 0);

    // Promoting row 0 above the Top-3 boundary must fire exactly once.
    col.upsert(BenchRow {
        id: 0,
        score: 999,
        active: true,
    });
    assert_eq!(fires.load(Ordering::Relaxed), 1);
    assert_eq!(
        scope
            .get(top3)
            .into_iter()
            .map(|r| r.id)
            .collect::<Vec<_>>(),
        vec![0, 19, 18]
    );
}

#[test]
fn sync_pure_reactive_collection_matches_sync_reactive_collection_over_1000_ops() {
    use core::cmp::Reverse;

    let scope = SyncScope::new();
    let sync_col = SyncReactiveCollection::with_filter(
        &scope,
        |r: &BenchRow| r.id,
        |a, b| b.score.cmp(&a.score),
        |r: &BenchRow| r.active && r.score >= 700,
    );
    let pure_col = SyncPureReactiveCollection::with_filter(
        &scope,
        |r: &BenchRow| r.id,
        |r: &BenchRow| Reverse(r.score),
        |r| r.active && r.score >= 700,
    );

    let mut seed = 0xDEAD_BEEFu32;
    let mut next_u32 = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed
    };

    let initial_rows: Vec<BenchRow> = (0..300u32)
        .map(|id| {
            let r = next_u32();
            BenchRow {
                id,
                score: i32::try_from(r % 1_000).unwrap_or(0),
                active: (r & 1) == 0,
            }
        })
        .collect();
    sync_col.upsert_many(initial_rows.clone());
    pure_col.upsert_many(initial_rows);

    let sync_top50 = sync_col.top_k_signal(50);
    let pure_top50 = pure_col.top_k_signal(50);

    let sync_notifs = Arc::new(AtomicUsize::new(0));
    let pure_notifs = Arc::new(AtomicUsize::new(0));
    let sn = Arc::clone(&sync_notifs);
    let pn = Arc::clone(&pure_notifs);
    let _sub_sync = scope.subscribe(sync_top50, move |_| {
        sn.fetch_add(1, Ordering::Relaxed);
    });
    let _sub_pure = scope.subscribe(pure_top50, move |_| {
        pn.fetch_add(1, Ordering::Relaxed);
    });

    assert_eq!(scope.get(sync_top50), scope.get(pure_top50));
    assert_eq!(sync_col.len(), pure_col.len());
    assert_eq!(sync_col.indexed_len(), pure_col.indexed_len());

    for step in 0..1_000u32 {
        let op = next_u32() % 5;
        let id = next_u32() % 400;
        if op == 0 {
            let removed_sync = sync_col.delete(&id);
            let removed_pure = pure_col.delete(&id);
            assert_eq!(
                removed_sync.as_deref(),
                removed_pure.as_deref(),
                "delete mismatch at step {step}"
            );
        } else {
            let score = i32::try_from(next_u32() % 1_000).unwrap_or(0);
            let active = (next_u32() & 1) == 0;
            let row = BenchRow { id, score, active };
            sync_col.upsert(row.clone());
            pure_col.upsert(row);
        }

        assert_eq!(
            sync_col.len(),
            pure_col.len(),
            "len mismatch at step {step}"
        );
        assert_eq!(
            sync_col.indexed_len(),
            pure_col.indexed_len(),
            "indexed_len mismatch at step {step}"
        );
        assert_eq!(
            sync_col.get(&id).as_deref(),
            pure_col.get(&id).as_deref(),
            "get mismatch for id {id} at step {step}"
        );
        assert_eq!(
            scope.get(sync_top50),
            scope.get(pure_top50),
            "top_k(50) signal mismatch at step {step}"
        );
    }

    assert_eq!(
        sync_notifs.load(Ordering::Relaxed),
        pure_notifs.load(Ordering::Relaxed)
    );
    assert!(pure_notifs.load(Ordering::Relaxed) > 0);
    assert!(pure_notifs.load(Ordering::Relaxed) < 1_000);
}

#[test]
fn sync_pure_reactive_collection_concurrent_writers_reentrant_update_and_disposal() {
    use core::cmp::Reverse;

    let scope = SyncScope::new();
    let col = SyncPureReactiveCollection::new(
        &scope,
        |r: &(i32, i32)| r.0,
        |r: &(i32, i32)| Reverse(r.1),
    );
    let top3 = col.top_k_signal(3);
    let notifs = Arc::new(AtomicUsize::new(0));
    let n = Arc::clone(&notifs);
    let sub = scope.subscribe(top3, move |_| {
        n.fetch_add(1, Ordering::Relaxed);
    });

    thread::scope(|s| {
        for t in 0..4 {
            let col = &col;
            s.spawn(move || {
                for i in 0..50 {
                    col.upsert((t * 50 + i, i));
                }
            });
        }
    });

    assert_eq!(col.len(), 200);
    assert_eq!(col.get_top_k(3), [(49, 49), (99, 49), (149, 49)]);
    assert_eq!(scope.get(top3), [(49, 49), (99, 49), (149, 49)]);
    assert!(notifs.load(Ordering::Relaxed) > 0);

    // Re-entrant update where closure mutates the same key must return false.
    assert!(col.update(&49, |_| (49, 100)));
    assert!(!col.update(&49, |old| {
        col.upsert((49, 200));
        (49, old.1 + 1)
    }));
    assert_eq!(col.get(&49).as_deref(), Some(&(49, 200)));

    // Key migration through update().
    assert!(col.update(&49, |_| (999, 300)));
    assert!(!col.contains_key(&49));
    assert_eq!(col.get(&999).as_deref(), Some(&(999, 300)));
    assert_eq!(scope.get(top3)[0], (999, 300));

    drop(sub);
    assert!(col.dispose_top_k_signal(top3));
    drop(col);
    assert_eq!(scope.live_node_count(), 0);
}

#[test]
fn sync_collections_reexecute_effect_when_upserted_during_initial_run() {
    use core::cmp::Reverse;

    // 1. SyncReactiveCollection::top_k_signal
    {
        let scope = SyncScope::new();
        let col = SyncReactiveCollection::new(&scope, |r: &(i32, i32)| r.0, |a, b| b.1.cmp(&a.1));
        col.upsert((1, 10));
        let top = col.top_k_signal(1);
        let gate = Arc::new(Barrier::new(2));
        let runs = Arc::new(AtomicUsize::new(0));
        let last = Arc::new(Mutex::new(Vec::new()));

        thread::scope(|s| {
            let writer_gate = Arc::clone(&gate);
            let col_ref = &col;
            s.spawn(move || {
                writer_gate.wait();
                col_ref.upsert((1, 20));
                writer_gate.wait();
            });

            let eff_gate = Arc::clone(&gate);
            let eff_runs = Arc::clone(&runs);
            let eff_last = Arc::clone(&last);
            let _eff = scope.effect(move |cx| {
                let v = cx.get(top);
                *eff_last.lock().unwrap() = v;
                if eff_runs.fetch_add(1, Ordering::SeqCst) == 0 {
                    eff_gate.wait();
                    eff_gate.wait();
                }
                None
            });
            assert_eq!(runs.load(Ordering::SeqCst), 2);
            assert_eq!(*last.lock().unwrap(), vec![(1, 20)]);
            assert_eq!(scope.get(top), vec![(1, 20)]);
        });
    }

    // 2. SyncReactiveCollection::range_signal
    {
        let scope = SyncScope::new();
        let col = SyncReactiveCollection::new(&scope, |r: &(i32, i32)| r.0, |a, b| b.1.cmp(&a.1));
        col.upsert((1, 10));
        let range = col.range_signal(0, 1);
        let gate = Arc::new(Barrier::new(2));
        let runs = Arc::new(AtomicUsize::new(0));
        let last = Arc::new(Mutex::new(Vec::new()));

        thread::scope(|s| {
            let writer_gate = Arc::clone(&gate);
            let col_ref = &col;
            s.spawn(move || {
                writer_gate.wait();
                col_ref.upsert((1, 20));
                writer_gate.wait();
            });

            let eff_gate = Arc::clone(&gate);
            let eff_runs = Arc::clone(&runs);
            let eff_last = Arc::clone(&last);
            let _eff = scope.effect(move |cx| {
                let v = cx.get(range);
                *eff_last.lock().unwrap() = v;
                if eff_runs.fetch_add(1, Ordering::SeqCst) == 0 {
                    eff_gate.wait();
                    eff_gate.wait();
                }
                None
            });
            assert_eq!(runs.load(Ordering::SeqCst), 2);
            assert_eq!(*last.lock().unwrap(), vec![(1, 20)]);
            assert_eq!(scope.get(range), vec![(1, 20)]);
        });
    }

    // 3. SyncPureReactiveCollection::top_k_signal
    {
        let scope = SyncScope::new();
        let col = SyncPureReactiveCollection::new(
            &scope,
            |r: &(i32, i32)| r.0,
            |r: &(i32, i32)| Reverse(r.1),
        );
        col.upsert((1, 10));
        let top = col.top_k_signal(1);
        let gate = Arc::new(Barrier::new(2));
        let runs = Arc::new(AtomicUsize::new(0));
        let last = Arc::new(Mutex::new(Vec::new()));

        thread::scope(|s| {
            let writer_gate = Arc::clone(&gate);
            let col_ref = &col;
            s.spawn(move || {
                writer_gate.wait();
                col_ref.upsert((1, 20));
                writer_gate.wait();
            });

            let eff_gate = Arc::clone(&gate);
            let eff_runs = Arc::clone(&runs);
            let eff_last = Arc::clone(&last);
            let _eff = scope.effect(move |cx| {
                let v = cx.get(top);
                *eff_last.lock().unwrap() = v;
                if eff_runs.fetch_add(1, Ordering::SeqCst) == 0 {
                    eff_gate.wait();
                    eff_gate.wait();
                }
                None
            });
            assert_eq!(runs.load(Ordering::SeqCst), 2);
            assert_eq!(*last.lock().unwrap(), vec![(1, 20)]);
            assert_eq!(scope.get(top), vec![(1, 20)]);
        });
    }
}

#[test]
fn sync_collections_never_lose_concurrent_upsert_on_subscribe_start() {
    use core::cmp::Reverse;

    const ROUNDS: usize = 2_000;

    // 1. SyncReactiveCollection::top_k_signal
    for round in 0..ROUNDS {
        let scope = SyncScope::new();
        let col = SyncReactiveCollection::new(&scope, |r: &(i32, i32)| r.0, |a, b| b.1.cmp(&a.1));
        col.upsert((1, 1));
        let top = col.top_k_signal(1);
        let gate = Arc::new(Barrier::new(2));
        let last = Arc::new(Mutex::new(Vec::new()));

        thread::scope(|s| {
            let writer_gate = Arc::clone(&gate);
            let col_ref = &col;
            let writer = s.spawn(move || {
                writer_gate.wait();
                col_ref.upsert((1, 2));
            });

            let eff_last = Arc::clone(&last);
            gate.wait();
            let _eff = scope.effect(move |cx| {
                *eff_last.lock().unwrap() = cx.get(top);
                None
            });
            writer.join().unwrap();
        });

        assert_eq!(
            *last.lock().unwrap(),
            vec![(1, 2)],
            "SyncReactiveCollection::top_k_signal stale on round {round}"
        );
        assert_eq!(scope.get(top), vec![(1, 2)]);
    }

    // 2. SyncReactiveCollection::range_signal
    for round in 0..ROUNDS {
        let scope = SyncScope::new();
        let col = SyncReactiveCollection::new(&scope, |r: &(i32, i32)| r.0, |a, b| b.1.cmp(&a.1));
        col.upsert((1, 1));
        let range = col.range_signal(0, 1);
        let gate = Arc::new(Barrier::new(2));
        let last = Arc::new(Mutex::new(Vec::new()));

        thread::scope(|s| {
            let writer_gate = Arc::clone(&gate);
            let col_ref = &col;
            let writer = s.spawn(move || {
                writer_gate.wait();
                col_ref.upsert((1, 2));
            });

            let eff_last = Arc::clone(&last);
            gate.wait();
            let _eff = scope.effect(move |cx| {
                *eff_last.lock().unwrap() = cx.get(range);
                None
            });
            writer.join().unwrap();
        });

        assert_eq!(
            *last.lock().unwrap(),
            vec![(1, 2)],
            "SyncReactiveCollection::range_signal stale on round {round}"
        );
        assert_eq!(scope.get(range), vec![(1, 2)]);
    }

    // 3. SyncPureReactiveCollection::top_k_signal
    for round in 0..ROUNDS {
        let scope = SyncScope::new();
        let col = SyncPureReactiveCollection::new(
            &scope,
            |r: &(i32, i32)| r.0,
            |r: &(i32, i32)| Reverse(r.1),
        );
        col.upsert((1, 1));
        let top = col.top_k_signal(1);
        let gate = Arc::new(Barrier::new(2));
        let last = Arc::new(Mutex::new(Vec::new()));

        thread::scope(|s| {
            let writer_gate = Arc::clone(&gate);
            let col_ref = &col;
            let writer = s.spawn(move || {
                writer_gate.wait();
                col_ref.upsert((1, 2));
            });

            let eff_last = Arc::clone(&last);
            gate.wait();
            let _eff = scope.effect(move |cx| {
                *eff_last.lock().unwrap() = cx.get(top);
                None
            });
            writer.join().unwrap();
        });

        assert_eq!(
            *last.lock().unwrap(),
            vec![(1, 2)],
            "SyncPureReactiveCollection::top_k_signal stale on round {round}"
        );
        assert_eq!(scope.get(top), vec![(1, 2)]);
    }
}

type Row = (i32, i32);
type Upsert = Box<dyn Fn(Row) + Send + Sync>;

/// One writer handle and Top-1-by-score signal per thread-safe collection flavor.
fn top1_fixtures(scope: &SyncScope) -> [(&'static str, Upsert, SyncSignal<Vec<Row>>); 2] {
    let sync = SyncReactiveCollection::new(scope, |r: &Row| r.0, |a: &Row, b: &Row| b.1.cmp(&a.1));
    let sync_top = sync.top_k_signal(1).into();
    let pure =
        SyncPureReactiveCollection::new(scope, |r: &Row| r.0, |r: &Row| core::cmp::Reverse(r.1));
    let pure_top = pure.top_k_signal(1);
    [
        (
            "SyncReactiveCollection",
            Box::new(move |row| sync.upsert(row)),
            sync_top,
        ),
        (
            "SyncPureReactiveCollection",
            Box::new(move |row| pure.upsert(row)),
            pure_top,
        ),
    ]
}

/// Runs `a` on a helper thread and `b` on the caller, released together by a spin gate so the
/// two bodies overlap within a few instructions.
fn race<A: Send, B>(a: impl FnOnce() -> A + Send, b: impl FnOnce() -> B) -> (A, B) {
    let ready = AtomicBool::new(false);
    let go = AtomicBool::new(false);
    thread::scope(|s| {
        let helper = s.spawn(|| {
            ready.store(true, Ordering::SeqCst);
            while !go.load(Ordering::SeqCst) {
                core::hint::spin_loop();
            }
            a()
        });
        while !ready.load(Ordering::SeqCst) {
            core::hint::spin_loop();
        }
        go.store(true, Ordering::SeqCst);
        let out = b();
        (helper.join().unwrap(), out)
    })
}

#[test]
fn sync_collections_keep_views_live_when_resubscribe_races_last_unsubscribe() {
    for round in 0..1_000 {
        let scope = SyncScope::new();
        for (name, upsert, top) in top1_fixtures(&scope) {
            upsert((1, 1));
            let leaving = scope.subscribe(top, |_| {});
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&seen);
            let ((), _joined) = race(
                move || drop(leaving),
                || scope.subscribe(top, move |v: &Vec<Row>| sink.lock().unwrap().clone_from(v)),
            );
            upsert((1, 2));
            assert_eq!(
                *seen.lock().unwrap(),
                [(1, 2)],
                "{name}: live subscriber missed a write on round {round}"
            );
            assert_eq!(scope.get(top), [(1, 2)], "{name}: stale on round {round}");
        }
    }
}

#[test]
fn sync_collections_concurrent_unwatched_reads_observe_a_completed_write() {
    for round in 0..1_000 {
        let scope = SyncScope::new();
        for (name, upsert, top) in top1_fixtures(&scope) {
            upsert((1, 1));
            let reads = race(|| scope.get(top), || scope.get(top));
            assert_eq!(
                reads,
                (vec![(1, 1)], vec![(1, 1)]),
                "{name}: a read returned the pre-write rows on round {round}"
            );
        }
    }
}

#[test]
fn sync_collections_never_strand_a_new_subscriber_behind_an_unwatched_refresh() {
    for round in 0..2_000 {
        let scope = SyncScope::new();

        // An effect whose first run overlaps another thread's pull-on-read refresh.
        for (name, upsert, top) in top1_fixtures(&scope) {
            upsert((1, 1));
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&seen);
            let (_, _effect) = race(
                || scope.get(top),
                || {
                    scope.effect(move |cx| {
                        *sink.lock().unwrap() = cx.get(top);
                        None
                    })
                },
            );
            assert_eq!(
                *seen.lock().unwrap(),
                [(1, 1)],
                "{name}: effect left on stale rows on round {round}"
            );
        }

        // A plain subscriber that renders once and then relies on change notifications.
        for (name, upsert, top) in top1_fixtures(&scope) {
            upsert((1, 1));
            let notified = Arc::new(AtomicUsize::new(0));
            let counter = Arc::clone(&notified);
            let (_, (_sub, rendered)) = race(
                || scope.get(top),
                || {
                    let sub = scope.subscribe(top, move |_| {
                        counter.fetch_add(1, Ordering::SeqCst);
                    });
                    (sub, scope.get(top))
                },
            );
            assert!(
                rendered == [(1, 1)] || notified.load(Ordering::SeqCst) > 0,
                "{name}: subscriber rendered {rendered:?} and was never notified on round {round}"
            );
        }
    }
}

#[test]
fn sync_collections_survive_a_three_way_subscribe_write_read_race() {
    for round in 0..2_000 {
        let scope = SyncScope::new();
        for (name, upsert, top) in top1_fixtures(&scope) {
            upsert((1, 1));
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&seen);
            let ready = AtomicUsize::new(0);
            let go = AtomicBool::new(false);
            let wait = || {
                ready.fetch_add(1, Ordering::SeqCst);
                while !go.load(Ordering::SeqCst) {
                    core::hint::spin_loop();
                }
            };
            let _effect = thread::scope(|s| {
                s.spawn(|| {
                    wait();
                    upsert((2, 9));
                });
                s.spawn(|| {
                    wait();
                    for _ in 0..4 {
                        drop(scope.get(top));
                    }
                });
                while ready.load(Ordering::SeqCst) < 2 {
                    core::hint::spin_loop();
                }
                go.store(true, Ordering::SeqCst);
                scope.effect(move |cx| {
                    *sink.lock().unwrap() = cx.get(top);
                    None
                })
            });
            assert_eq!(
                *seen.lock().unwrap(),
                [(2, 9)],
                "{name}: effect left on stale rows on round {round}"
            );
            assert_eq!(scope.get(top), [(2, 9)], "{name}: stale on round {round}");
        }
    }
}

#[test]
fn sync_collections_never_show_subscribers_an_older_top_k_after_a_newer_one() {
    for round in 0..50 {
        let scope = SyncScope::new();
        for (name, upsert, top) in top1_fixtures(&scope) {
            // Rows are only ever inserted, so the best score can never legitimately decrease.
            upsert((-1, -1));
            let best = Arc::new(AtomicI32::new(i32::MIN));
            let regressions = Arc::new(AtomicUsize::new(0));
            let (max_seen, went_back) = (Arc::clone(&best), Arc::clone(&regressions));
            let _sub = scope.subscribe(top, move |v: &Vec<Row>| {
                let score = v[0].1;
                if score < max_seen.fetch_max(score, Ordering::SeqCst) {
                    went_back.fetch_add(1, Ordering::SeqCst);
                }
            });
            thread::scope(|s| {
                for t in 0..4 {
                    let upsert = &upsert;
                    s.spawn(move || {
                        for i in 0..200 {
                            upsert((t * 1_000 + i, i * 4 + t));
                        }
                    });
                }
            });
            assert_eq!(
                regressions.load(Ordering::SeqCst),
                0,
                "{name}: subscriber saw the best score go backwards on round {round}"
            );
            assert_eq!(scope.get(top), [(3_199, 799)]);
        }
    }
}

#[test]
fn sync_reactive_collection_unwatched_range_reads_see_writes_after_contended_watched_writes() {
    for round in 0..40 {
        let scope = SyncScope::new();
        let col =
            SyncReactiveCollection::new(&scope, |r: &Row| r.0, |a: &Row, b: &Row| a.0.cmp(&b.0));
        let range = col.range_signal(0, 1_000);
        let sub = scope.subscribe(range, |_| {});
        thread::scope(|s| {
            for t in 0..4 {
                let col = &col;
                s.spawn(move || {
                    for i in 0..100 {
                        col.upsert((t * 1_000 + i, i));
                    }
                });
            }
        });
        assert_eq!(scope.get(range).len(), 400);
        drop(sub);

        // With no watcher left, the next reads must still pull every later write.
        for extra in 1..=3 {
            col.upsert((10_000 + extra, 0));
            assert_eq!(
                scope.get(range).len(),
                400 + usize::try_from(extra).unwrap_or(0),
                "unwatched range read missed a write on round {round}"
            );
        }
    }
}

#[test]
fn verified_drafts_conflict_when_a_read_top_k_signal_was_refreshed() {
    let scope = SyncScope::new();
    for (name, upsert, top) in top1_fixtures(&scope) {
        upsert((1, 1));
        let best = scope.atom(0);
        let mut draft = SyncDraft::new(&scope);
        let rows = draft.get(top).unwrap();
        draft.set(best, rows[0].1).unwrap();

        // The Top-1 changes while unwatched, so only the pull-on-read refresh can reveal it.
        upsert((2, 9));
        assert!(
            matches!(draft.commit_verified(), Err(DraftError::StmConflict { .. })),
            "{name}: verified commit ignored a changed Top-K read"
        );
        assert_eq!(scope.get(best), 0);
    }
}

#[test]
fn sync_collections_converge_under_mixed_writers_readers_and_resubscribing_effects() {
    for round in 0..300u32 {
        let scope = SyncScope::new();
        let sync =
            SyncReactiveCollection::new(&scope, |r: &Row| r.0, |a: &Row, b: &Row| b.1.cmp(&a.1));
        let pure = SyncPureReactiveCollection::new(
            &scope,
            |r: &Row| r.0,
            |r: &Row| core::cmp::Reverse(r.1),
        );
        let signals: [SyncSignal<Vec<Row>>; 3] = [
            sync.top_k_signal(5).into(),
            sync.range_signal(0, 5).into(),
            pure.top_k_signal(5),
        ];
        let done = AtomicBool::new(false);

        let observers = thread::scope(|s| {
            let writers: Vec<_> = (0..2u32)
                .map(|writer| {
                    let (sync, pure) = (&sync, &pure);
                    let mut seed = (round * 2 + writer + 1).wrapping_mul(0x9E37_79B9) | 1;
                    let mut next = move |bound: u32| {
                        seed ^= seed << 13;
                        seed ^= seed >> 17;
                        seed ^= seed << 5;
                        i32::try_from(seed % bound).unwrap_or(0)
                    };
                    s.spawn(move || {
                        for _ in 0..200 {
                            let (id, score) = (next(48), next(1_000));
                            match next(16) {
                                0 => {
                                    sync.delete(&id);
                                    pure.delete(&id);
                                }
                                1 => {
                                    sync.update(&id, |r| (r.0, r.1 + 1));
                                    pure.update(&id, |r| (r.0, r.1 + 1));
                                }
                                2 => {
                                    sync.update(&id, |r| (r.0 + 100, r.1));
                                    pure.update(&id, |r| (r.0 + 100, r.1));
                                }
                                3 if next(8) == 0 => {
                                    sync.clear();
                                    pure.clear();
                                }
                                4 => {
                                    sync.upsert_many([(id, score), (id + 1, score / 2)]);
                                    pure.upsert_many([(id, score), (id + 1, score / 2)]);
                                }
                                _ => {
                                    sync.upsert((id, score));
                                    pure.upsert((id, score));
                                }
                            }
                        }
                    })
                })
                .collect();
            let reader = s.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    for signal in signals {
                        drop(scope.get(signal));
                    }
                }
            });
            let churners: Vec<_> = (0..2)
                .map(|_| {
                    s.spawn(|| {
                        let mut live = Vec::new();
                        while !done.load(Ordering::Relaxed) {
                            // Dropping first lets every signal toggle between watched and unwatched.
                            live.clear();
                            live.extend(signals.map(|signal| {
                                let seen = Arc::new(Mutex::new(Vec::new()));
                                let sink = Arc::clone(&seen);
                                let effect = scope.effect(move |cx| {
                                    *sink.lock().unwrap() = cx.get(signal);
                                    None
                                });
                                (effect, seen)
                            }));
                        }
                        live
                    })
                })
                .collect();
            for writer in writers {
                writer.join().unwrap();
            }
            done.store(true, Ordering::Relaxed);
            reader.join().unwrap();
            churners
                .into_iter()
                .map(|churner| churner.join().unwrap())
                .collect::<Vec<_>>()
        });

        let sync_rows = scope.get(sync.range_signal(0, 5));
        let expected = [sync_rows.clone(), sync_rows, pure.get_top_k(5)];
        for (signal, rows) in signals.iter().zip(&expected) {
            assert_eq!(
                &scope.get(*signal),
                rows,
                "signal diverged on round {round}"
            );
        }
        for live in &observers {
            for ((_effect, seen), rows) in live.iter().zip(&expected) {
                assert_eq!(
                    &*seen.lock().unwrap(),
                    rows,
                    "live effect left on stale rows on round {round}"
                );
            }
        }
    }
}
