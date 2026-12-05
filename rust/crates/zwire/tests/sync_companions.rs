//! Threaded transaction, collection, and protocol integration.
#![cfg(all(
    feature = "sync",
    feature = "tx",
    feature = "protocol",
    feature = "collections"
))]

use core::sync::atomic::{AtomicI32, AtomicUsize, Ordering};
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
