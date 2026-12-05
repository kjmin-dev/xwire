use alloc::boxed::Box;
use alloc::rc::Rc;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use core::cell::{Cell, RefCell};

use crosswire_core::{CleanupFn, Scope};
use crosswire_tx::{Draft, DraftError, OptimisticLayer};

use crate::{
    ExternalSource, InspectorHook, PatchOrigin, StatePatch, SyncAdapter, SyncBridgeOptions,
    WireValue, attach_inspector, create_sync_bridge, dehydrate, dehydrate_json,
    from_external_source, from_external_source_with_eq, hydratable, hydrate_json,
};

#[derive(Clone)]
struct MockSource<T: Clone + 'static> {
    current: Rc<RefCell<T>>,
    listeners: Rc<RefCell<Vec<(usize, Box<dyn Fn(T)>)>>>,
    next_id: Rc<Cell<usize>>,
    sub_calls: Rc<Cell<usize>>,
    unsub_calls: Rc<Cell<usize>>,
}

impl<T: Clone + 'static> MockSource<T> {
    fn new(initial: T) -> Self {
        Self {
            current: Rc::new(RefCell::new(initial)),
            listeners: Rc::new(RefCell::new(Vec::new())),
            next_id: Rc::new(Cell::new(0)),
            sub_calls: Rc::new(Cell::new(0)),
            unsub_calls: Rc::new(Cell::new(0)),
        }
    }

    fn set(&self, val: T, notify: bool) {
        *self.current.borrow_mut() = val.clone();
        if notify {
            let count = self.listeners.borrow().len();
            for i in 0..count {
                // invoke safely without holding borrow across re-entrant callbacks
                let is_valid = i < self.listeners.borrow().len();
                if is_valid {
                    let cb_ref = self.listeners.borrow();
                    (cb_ref[i].1)(val.clone());
                }
            }
        }
    }
}

impl<T: Clone + 'static> ExternalSource<T> for MockSource<T> {
    fn get_snapshot(&self) -> T {
        self.current.borrow().clone()
    }

    fn subscribe(&self, on_update: Box<dyn Fn(T)>) -> CleanupFn {
        self.sub_calls.set(self.sub_calls.get() + 1);
        let id = self.next_id.get() + 1;
        self.next_id.set(id);
        self.listeners.borrow_mut().push((id, on_update));
        let listeners = Rc::clone(&self.listeners);
        let unsub_calls = Rc::clone(&self.unsub_calls);
        Box::new(move || {
            unsub_calls.set(unsub_calls.get() + 1);
            listeners.borrow_mut().retain(|(lid, _)| *lid != id);
        })
    }
}

#[test]
fn wire_value_json_roundtrip_and_unicode_escapes() {
    let raw =
        r#"{"active":true,"arr":[1,-42,3.5,null],"msg":"hello\n\"world\" \u2603 \uD83D\uDE80"}"#;
    let parsed = WireValue::from_json(raw).expect("valid JSON");
    let obj = parsed.as_object().unwrap();
    assert_eq!(obj.get("active"), Some(&WireValue::Bool(true)));
    assert_eq!(
        obj.get("msg").and_then(WireValue::as_str),
        Some("hello\n\"world\" ☃ 🚀")
    );
    let roundtrip = WireValue::from_json(&parsed.to_json()).expect("roundtrip JSON");
    assert_eq!(parsed, roundtrip);
}

#[test]
fn out_of_order_hydration_and_json_compat() {
    // Server scope dehydrates committed state
    let ssr = Scope::ssr();
    let s_user = hydratable(&ssr, "user", String::from("Ada"));
    let s_count = hydratable(&ssr, "count", 42i64);
    ssr.set(s_count, 99);
    assert_eq!(ssr.get(s_user), "Ada");

    let json = dehydrate_json(&ssr);
    assert_eq!(json, r#"{"count":99,"user":"Ada"}"#);

    // Client hydrates BEFORE lazy routes register atoms!
    let client = Scope::new();
    hydrate_json(&client, &json).unwrap();

    let c_user = hydratable(&client, "user", String::from("guest"));
    let c_count = hydratable(&client, "count", 0i64);
    assert_eq!(client.get(c_user), "Ada");
    assert_eq!(client.get(c_count), 99);

    // Re-dehydrate matches exactly
    assert_eq!(dehydrate(&client), dehydrate(&ssr));
}

#[test]
fn external_source_unwatched_polling_lazy_watch_and_stm_draft_conflict() {
    let scope = Scope::new();
    let mock = MockSource::new((1u32, String::from("a")));
    let ext = from_external_source_with_eq(&scope, mock.clone(), |x, y| x.0 == y.0);

    // Unwatched reads poll fresh without subscribing
    assert_eq!(scope.get(ext), (1, String::from("a")));
    assert_eq!(mock.sub_calls.get(), 0);

    // Unwatched computed inherits F_EXTERNAL and observes fresh external mutations
    let derived = scope.computed(move |cx| {
        let (id, tag) = cx.get(ext);
        alloc::format!("{id}:{tag}")
    });
    assert_eq!(scope.get(derived), "1:a");

    mock.set((2, String::from("b")), false);
    assert_eq!(scope.get(derived), "2:b");

    // Subscribing lazily attaches listener and honors custom equals
    let seen = Rc::new(RefCell::new(Vec::<String>::new()));
    let seen_c = Rc::clone(&seen);
    let mut sub = scope.subscribe(derived, move |v| seen_c.borrow_mut().push(v.clone()));
    assert_eq!(mock.sub_calls.get(), 1);

    mock.set((2, String::from("same-id")), true); // suppressed by eq
    assert!(seen.borrow().is_empty());

    mock.set((3, String::from("c")), true);
    assert_eq!(*seen.borrow(), vec![String::from("3:c")]);

    sub.unsubscribe();
    assert_eq!(mock.unsub_calls.get(), 1);

    // Regression: ExternalSource inside STM Draft detects unwatched external mutation!
    let num_src = MockSource::new(100i64);
    let ext_num = from_external_source(&scope, num_src.clone());
    let target = scope.atom(0i64);

    let mut d = Draft::new(&scope);
    let v = d.get(ext_num).unwrap();
    assert_eq!(v, 100);
    d.set(target, v + 5).unwrap();
    num_src.set(101, false);
    assert_eq!(
        d.commit_verified(),
        Err(DraftError::StmConflict { node: ext_num.id() })
    );
    assert_eq!(scope.get(target), 0);
}

#[derive(Clone)]
struct MockSyncAdapter {
    pushed: Rc<RefCell<Vec<Vec<StatePatch>>>>,
    remote_cb: Rc<RefCell<Option<Box<dyn Fn(&[StatePatch])>>>>,
}

impl MockSyncAdapter {
    fn new() -> Self {
        Self {
            pushed: Rc::new(RefCell::new(Vec::new())),
            remote_cb: Rc::new(RefCell::new(None)),
        }
    }

    fn emit_remote(&self, patches: &[StatePatch]) {
        if let Some(cb) = self.remote_cb.borrow().as_ref() {
            cb(patches);
        }
    }
}

impl SyncAdapter for MockSyncAdapter {
    fn push(&self, patches: &[StatePatch]) {
        self.pushed.borrow_mut().push(patches.to_vec());
    }

    fn subscribe(&self, on_remote: Box<dyn Fn(&[StatePatch])>) -> CleanupFn {
        *self.remote_cb.borrow_mut() = Some(on_remote);
        let slot = Rc::clone(&self.remote_cb);
        Box::new(move || {
            *slot.borrow_mut() = None;
        })
    }
}

#[test]
fn sync_bridge_batches_local_writes_and_rebases_active_optimistic_layers_on_remote_push() {
    let scope = Scope::new();
    let adapter = MockSyncAdapter::new();

    let user = hydratable(&scope, "user", String::from("Ada"));
    let secret = hydratable(&scope, "internal.secret", String::from("hidden"));
    let likes = scope.atom(10i64);

    let bridge = create_sync_bridge(
        &scope,
        adapter.clone(),
        SyncBridgeOptions::new()
            .bind_atom("likes", likes)
            .filter(|k| !k.starts_with("internal.")),
    );

    // Batched local writes coalesce into 1 push with 1 tx_id; filtered keys excluded
    scope.batch(|| {
        scope.set(user, String::from("Grace"));
        scope.set(user, String::from("Linus"));
        scope.set(secret, String::from("still-hidden"));
        scope.set(likes, 12);
        assert_eq!(bridge.pending_count(), 2);
    });

    assert_eq!(bridge.pending_count(), 0);
    assert_eq!(adapter.pushed.borrow().len(), 1);
    let batch = &adapter.pushed.borrow()[0];
    assert_eq!(batch.len(), 2);
    assert_eq!(batch[0].key, "likes");
    assert_eq!(batch[0].value, WireValue::Int(12));
    assert_eq!(batch[0].origin, PatchOrigin::Local);
    assert_eq!(batch[1].key, "user");
    assert_eq!(batch[1].value, WireValue::String("Linus".into()));
    assert_eq!(batch[0].tx_id, batch[1].tx_id);

    // JSON round-trip of StatePatch[] matches @xwire/core/protocol wire schema
    let json = StatePatch::slice_to_json(batch);
    let decoded = StatePatch::vec_from_json(&json).unwrap();
    assert_eq!(decoded, *batch);

    // Active optimistic layer auto-rebases when remote patch arrives via SyncBridge (zero echo!)
    let mut layer = OptimisticLayer::new(&scope);
    layer.update(likes, |n| n + 1); // UI: 13
    assert_eq!(scope.get(likes), 13);

    adapter.emit_remote(&[
        StatePatch {
            key: "likes".into(),
            value: WireValue::Int(20),
            origin: PatchOrigin::Remote,
            tx_id: "srv_1".into(),
        },
        StatePatch {
            key: "lazy.title".into(),
            value: WireValue::String("Buffered".into()),
            origin: PatchOrigin::Remote,
            tx_id: "srv_1".into(),
        },
    ]);

    assert_eq!(
        scope.get(likes),
        21,
        "remote push must rebase active optimistic intent"
    );
    assert_eq!(
        adapter.pushed.borrow().len(),
        1,
        "remote push must not echo back"
    );

    // Late-registered atom consumes buffered remote patch
    let lazy_title = hydratable(&scope, "lazy.title", String::from("default"));
    assert_eq!(scope.get(lazy_title), "Buffered");

    layer.revert();
    assert_eq!(scope.get(likes), 20);
}

#[test]
fn inspector_traces_writes_computes_and_flushes() {
    let scope = Scope::new();
    let a = hydratable(&scope, "a", 1i64);
    let doubled = scope.computed(move |cx| cx.get(a) * 2);

    let write_keys = Rc::new(RefCell::new(Vec::<Option<String>>::new()));
    let compute_changes = Rc::new(RefCell::new(Vec::<bool>::new()));
    let flush_counts = Rc::new(RefCell::new(Vec::<usize>::new()));

    let wk = Rc::clone(&write_keys);
    let cc = Rc::clone(&compute_changes);
    let fc = Rc::clone(&flush_counts);

    let mut guard = attach_inspector(
        &scope,
        InspectorHook {
            on_write: Some(Rc::new(move |ev| wk.borrow_mut().push(ev.key.clone()))),
            on_compute: Some(Rc::new(move |ev| cc.borrow_mut().push(ev.changed))),
            on_flush: Some(Rc::new(move |ev| fc.borrow_mut().push(ev.effect_count))),
            on_error: None,
        },
    );

    let _sub = scope.subscribe(doubled, |_| {});
    scope.set(a, 5);
    assert_eq!(*write_keys.borrow(), vec![Some(String::from("a"))]);
    assert_eq!(*compute_changes.borrow(), vec![true, true]);
    assert_eq!(*flush_counts.borrow(), vec![1]);

    guard.unregister();
    scope.set(a, 6);
    assert_eq!(write_keys.borrow().len(), 1);
}

#[test]
fn disposing_a_watched_external_source_unsubscribes_once() {
    let scope = Scope::new();
    let source = MockSource::new(1);
    let external = from_external_source(&scope, source.clone());
    let sub = scope.subscribe(external, |_| {});
    assert_eq!(source.sub_calls.get(), 1);
    assert!(scope.dispose(external));
    drop(sub);
    assert_eq!(source.unsub_calls.get(), 1);
    assert!(source.listeners.borrow().is_empty());
}

#[test]
fn unsigned_codec_reads_legacy_values_and_rejects_overflow() {
    use crate::WireCodec;
    assert_eq!(
        u64::from_wire(&WireValue::Int(i64::MAX)),
        Ok(i64::MAX as u64)
    );
    assert_eq!(
        u64::from_wire(&WireValue::Float(2f64.powi(63))),
        Ok(1u64 << 63)
    );
    for invalid in [
        WireValue::Float(2f64.powi(64)),
        WireValue::Float(1.5),
        WireValue::Int(-1),
        WireValue::String("18446744073709551616".into()),
    ] {
        assert!(u64::from_wire(&invalid).is_err());
    }
}

#[test]
fn registering_a_foreign_handle_preserves_pending_hydration() {
    let scope = Scope::new();
    let other = Scope::new();
    let foreign = other.atom(1);
    hydrate_json(&scope, r#"{"value":12}"#).unwrap();
    crate::register_hydratable(&scope, foreign, "value");
    let own = hydratable(&scope, "value", 0);
    assert_eq!(scope.get(own), 12);
    assert_eq!(other.get(foreign), 1);
}

#[cfg(feature = "std")]
#[test]
fn external_source_reverts_to_polling_after_failed_startup() {
    struct FailingSource(Rc<Cell<i32>>);
    impl ExternalSource<i32> for FailingSource {
        fn get_snapshot(&self) -> i32 {
            self.0.get()
        }
        fn subscribe(&self, _: Box<dyn Fn(i32)>) -> CleanupFn {
            panic!("connect failed");
        }
    }
    let scope = Scope::new();
    let value = Rc::new(Cell::new(1));
    let external = from_external_source(&scope, FailingSource(Rc::clone(&value)));
    assert!(
        std::panic::catch_unwind(core::panic::AssertUnwindSafe(
            || scope.subscribe(external, |_| {})
        ))
        .is_err()
    );
    value.set(2);
    assert_eq!(scope.get(external), 2);
    assert_eq!(scope.live_node_count(), 1);
}

#[test]
fn sync_bridge_dedupes_echoed_tx_ids_and_honors_opt_out() {
    let scope = Scope::new();
    let a = hydratable(&scope, "v", 1i64);
    let adapter = MockSyncAdapter::new();
    let mut bridge = create_sync_bridge(&scope, adapter.clone(), SyncBridgeOptions::new());

    scope.set(a, 10);
    let pushed = adapter.pushed.borrow().clone();
    assert_eq!(pushed.len(), 1);
    let tx_id = pushed[0][0].tx_id.clone();

    // Echoed patch with same tx_id is suppressed
    adapter.emit_remote(&[StatePatch {
        key: "v".into(),
        value: WireValue::Int(999),
        origin: PatchOrigin::Remote,
        tx_id,
    }]);
    assert_eq!(scope.get(a), 10);

    // Distinct remote tx_id applies normally
    adapter.emit_remote(&[StatePatch {
        key: "v".into(),
        value: WireValue::Int(42),
        origin: PatchOrigin::Remote,
        tx_id: "srv_1".into(),
    }]);
    assert_eq!(scope.get(a), 42);
    bridge.dispose();

    // Opting out with `dedupe_tx_ids(false)` allows echoed tx_id through
    let scope2 = Scope::new();
    let b = hydratable(&scope2, "v", 1i64);
    let adapter2 = MockSyncAdapter::new();
    let mut bridge2 = create_sync_bridge(
        &scope2,
        adapter2.clone(),
        SyncBridgeOptions::new().dedupe_tx_ids(false),
    );
    scope2.set(b, 5);
    let tx2 = adapter2.pushed.borrow()[0][0].tx_id.clone();
    adapter2.emit_remote(&[StatePatch {
        key: "v".into(),
        value: WireValue::Int(77),
        origin: PatchOrigin::Remote,
        tx_id: tx2,
    }]);
    assert_eq!(scope2.get(b), 77);
    bridge2.dispose();
}
