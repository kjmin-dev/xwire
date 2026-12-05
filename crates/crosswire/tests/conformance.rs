//! Shared cross-language conformance tests verifying exact behavioral and wire-format parity
//! between Rust `crosswire` and TypeScript `@xwire/core` via `spec/conformance.json`.

use std::collections::BTreeMap;

use crosswire::prelude::*;

const SPEC_JSON: &str = include_str!("conformance.json");

#[test]
fn conformance_optimistic_rebase_vectors() {
    let root = WireValue::from_json(SPEC_JSON).expect("valid conformance.json");
    let cases = root
        .as_object()
        .unwrap()
        .get("optimisticRebaseCases")
        .unwrap()
        .as_array()
        .unwrap();

    for case in cases {
        let obj = case.as_object().unwrap();
        let name = obj.get("name").unwrap().as_str().unwrap();
        let initial = obj.get("initial").unwrap().as_i64().unwrap();
        let ops = obj.get("ops").unwrap().as_array().unwrap();

        let scope = Scope::new();
        let atom = scope.atom(initial);
        let mut layers: BTreeMap<String, OptimisticLayer> = BTreeMap::new();

        for op_val in ops {
            let op = op_val.as_object().unwrap();
            match op.get("op").unwrap().as_str().unwrap() {
                "layer_add" => {
                    let lname = op.get("layer").unwrap().as_str().unwrap().to_owned();
                    let layer = layers
                        .entry(lname)
                        .or_insert_with(|| OptimisticLayer::new(&scope));
                    if let Some(delta) = op.get("delta").and_then(WireValue::as_i64) {
                        layer.update(atom, move |v| v + delta);
                    } else if let Some(mul) = op.get("mul").and_then(WireValue::as_i64) {
                        layer.update(atom, move |v| v * mul);
                    }
                }
                "server_set" => {
                    let v = op.get("value").unwrap().as_i64().unwrap();
                    scope.set(atom, v);
                }
                "layer_revert" => {
                    let lname = op.get("layer").unwrap().as_str().unwrap();
                    layers.get_mut(lname).unwrap().revert();
                }
                "layer_settle" => {
                    let lname = op.get("layer").unwrap().as_str().unwrap();
                    let srv = op.get("serverValue").unwrap().as_i64().unwrap();
                    layers
                        .get_mut(lname)
                        .unwrap()
                        .settle_with(|| scope.set(atom, srv));
                }
                "layer_settle_fail" => {
                    let lname = op.get("layer").unwrap().as_str().unwrap();
                    let srv = op.get("serverValue").unwrap().as_i64().unwrap();
                    let res: Result<(), &'static str> =
                        layers.get_mut(lname).unwrap().try_settle(|| {
                            scope.set(atom, srv);
                            Err("simulated server failure")
                        });
                    assert_eq!(res, Err("simulated server failure"));
                }
                "assert" => {
                    let expected = op.get("expected").unwrap().as_i64().unwrap();
                    assert_eq!(scope.get(atom), expected, "case '{name}' mismatch");
                }
                other => panic!("unknown op '{other}' in conformance.json"),
            }
        }
    }
}

#[test]
fn conformance_stm_draft_vectors() {
    let root = WireValue::from_json(SPEC_JSON).expect("valid conformance.json");
    let cases = root
        .as_object()
        .unwrap()
        .get("stmDraftCases")
        .unwrap()
        .as_array()
        .unwrap();

    for case in cases {
        let obj = case.as_object().unwrap();
        let name = obj.get("name").unwrap().as_str().unwrap();
        let initial = obj.get("initial").unwrap().as_i64().unwrap();
        let opt_delta = obj.get("optimisticDelta").unwrap().as_i64().unwrap();
        let exp_committed = obj.get("expectedCommittedRead").unwrap().as_i64().unwrap();
        let exp_effective = obj.get("expectedEffectiveRead").unwrap().as_i64().unwrap();
        let write_delta = obj.get("draftWriteDelta").unwrap().as_i64().unwrap();
        let concurrent_srv = obj.get("concurrentServerWrite").unwrap().as_i64().unwrap();
        let exp_after_conflict = obj
            .get("expectedAfterConflictEffective")
            .unwrap()
            .as_i64()
            .unwrap();
        let exp_after_clean = obj
            .get("expectedAfterCleanCommitEffective")
            .unwrap()
            .as_i64()
            .unwrap();

        let scope = Scope::new();
        let atom = scope.atom(initial);
        let mut layer = OptimisticLayer::new(&scope);
        layer.update(atom, move |v| v + opt_delta);

        let mut committed_draft = Draft::with_base(&scope, DraftBase::Committed);
        let mut effective_draft = Draft::with_base(&scope, DraftBase::Effective);
        assert_eq!(
            committed_draft.get(atom).unwrap(),
            exp_committed,
            "case '{name}' committed read"
        );
        assert_eq!(
            effective_draft.get(atom).unwrap(),
            exp_effective,
            "case '{name}' effective read"
        );
        effective_draft.discard();

        let cur = committed_draft.get(atom).unwrap();
        committed_draft.set(atom, cur + write_delta).unwrap();
        scope.set(atom, concurrent_srv);
        assert!(
            matches!(
                committed_draft.commit_verified(),
                Err(DraftError::StmConflict { .. })
            ),
            "case '{name}' expected STM conflict"
        );
        assert_eq!(
            scope.get(atom),
            exp_after_conflict,
            "case '{name}' effective after conflict"
        );

        let mut clean_draft = Draft::with_base(&scope, DraftBase::Committed);
        let cur2 = clean_draft.get(atom).unwrap();
        clean_draft.set(atom, cur2 + write_delta).unwrap();
        clean_draft.commit_verified().unwrap();
        assert_eq!(
            scope.get(atom),
            exp_after_clean,
            "case '{name}' effective after clean commit"
        );
    }
}

#[test]
fn conformance_collection_top_k_vectors() {
    #[derive(Debug, Clone, PartialEq, Eq)]
    struct Item {
        id: i64,
        score: i64,
        active: bool,
    }

    fn parse_item(v: &WireValue) -> Item {
        let obj = v.as_object().unwrap();
        Item {
            id: obj.get("id").unwrap().as_i64().unwrap(),
            score: obj.get("score").unwrap().as_i64().unwrap(),
            active: obj.get("active").unwrap().as_bool().unwrap(),
        }
    }

    let root = WireValue::from_json(SPEC_JSON).expect("valid conformance.json");
    let cases = root
        .as_object()
        .unwrap()
        .get("collectionTopKCases")
        .unwrap()
        .as_array()
        .unwrap();

    for case in cases {
        let obj = case.as_object().unwrap();
        let name = obj.get("name").unwrap().as_str().unwrap();
        let k = usize::try_from(obj.get("k").unwrap().as_i64().unwrap()).unwrap();
        let min_score = obj.get("minScore").unwrap().as_i64().unwrap();

        let scope = Scope::new();
        let col = ReactiveCollection::with_filter(
            &scope,
            |r: &Item| r.id,
            |a, b| b.score.cmp(&a.score),
            move |r| r.active && r.score >= min_score,
        );
        let top_k_sig = col.top_k_signal(k);

        let initial: Vec<Item> = obj
            .get("initial")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(parse_item)
            .collect();
        col.upsert_many(initial);

        let expected_init: Vec<i64> = obj
            .get("expectedInitialTopK")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        let got_init: Vec<i64> = scope.get(top_k_sig).into_iter().map(|r| r.id).collect();
        assert_eq!(
            got_init, expected_init,
            "case '{name}' initial topK mismatch"
        );

        for m in obj.get("mutations").unwrap().as_array().unwrap() {
            let mo = m.as_object().unwrap();
            match mo.get("op").unwrap().as_str().unwrap() {
                "upsert" => col.upsert(parse_item(mo.get("item").unwrap())),
                "delete" => {
                    let id = mo.get("id").unwrap().as_i64().unwrap();
                    col.delete(&id);
                }
                other => panic!("unknown collection mutation '{other}'"),
            }
        }

        let expected_final: Vec<i64> = obj
            .get("expectedFinalTopK")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        let got_final: Vec<i64> = scope.get(top_k_sig).into_iter().map(|r| r.id).collect();
        assert_eq!(
            got_final, expected_final,
            "case '{name}' final topK mismatch"
        );
    }
}

#[test]
fn conformance_wire_json_fixtures() {
    let root = WireValue::from_json(SPEC_JSON).expect("valid conformance.json");
    let fixtures = root
        .as_object()
        .unwrap()
        .get("wireFixtures")
        .unwrap()
        .as_object()
        .unwrap();

    let hydrated_json = fixtures.get("hydratedJson").unwrap().as_str().unwrap();
    let patches_json = fixtures.get("statePatchesJson").unwrap().as_str().unwrap();

    // Out-of-order hydrate from shared JSON fixture -> exact dehydrate JSON parity
    let scope = Scope::new();
    hydrate_json(&scope, hydrated_json).unwrap();
    let count = hydratable(&scope, "count", 0i64);
    let enabled = hydratable(&scope, "enabled", false);
    let user = hydratable(&scope, "user", String::new());
    assert_eq!(scope.get(count), 42);
    assert!(scope.get(enabled));
    assert_eq!(scope.get(user), "Ada");
    assert_eq!(dehydrate_json(&scope), hydrated_json);

    // StatePatch[] JSON fixture round-trip parity
    let patches = StatePatch::vec_from_json(patches_json).unwrap();
    assert_eq!(patches.len(), 2);
    assert_eq!(patches[0].key, "count");
    assert_eq!(patches[0].origin, PatchOrigin::Remote);
    assert_eq!(patches[0].value, WireValue::Int(99));
    assert_eq!(patches[1].key, "user");
    assert_eq!(patches[1].value, WireValue::String("Grace".into()));
    assert_eq!(StatePatch::slice_to_json(&patches), patches_json);

    // Nested escaped & unicode JSON wire round-trip parity
    let nested_json = fixtures.get("nestedEscapedJson").unwrap().as_str().unwrap();
    let nested_scope = Scope::new();
    hydrate_json(&nested_scope, nested_json).unwrap();
    let arr = hydratable(&nested_scope, "arr", WireValue::Array(Vec::new()));
    let meta = hydratable(&nested_scope, "meta", WireValue::Object(BTreeMap::new()));
    let unicode = hydratable(&nested_scope, "unicode", String::new());
    assert_eq!(
        nested_scope.get(arr),
        WireValue::Array(vec![
            WireValue::Int(0),
            WireValue::Int(-7),
            WireValue::Bool(true),
            WireValue::Bool(false),
            WireValue::Null,
            WireValue::String("line\n\"q\"".into()),
        ])
    );
    assert!(nested_scope.get(meta).as_object().is_some());
    assert_eq!(nested_scope.get(unicode), "한글/Ω");
    assert_eq!(dehydrate_json(&nested_scope), nested_json);
}

#[test]
fn conformance_unsigned_hydration_is_lossless() {
    let root = WireValue::from_json(SPEC_JSON).unwrap();
    let fixtures = root.as_object().unwrap()["wireFixtures"]
        .as_object()
        .unwrap();
    let json = fixtures["unsignedJson"].as_str().unwrap();
    let scope = Scope::new();
    let upper = hydratable(&scope, "upper", 0u64);
    hydrate_json(&scope, json).unwrap();
    assert_eq!(scope.get(upper), 1 << 63);
    for (key, expected) in [
        ("safe", (1 << 53) - 1),
        ("firstString", 1 << 53),
        ("max", u64::MAX),
    ] {
        let atom = hydratable(&scope, key, 0u64);
        assert_eq!(scope.get(atom), expected);
    }
    assert_eq!(dehydrate_json(&scope), json);
}

#[test]
fn conformance_collection_range_vectors() {
    #[derive(Debug, Clone, PartialEq, Eq)]
    struct Item {
        id: i64,
        score: i64,
        active: bool,
    }

    fn parse_item(v: &WireValue) -> Item {
        let obj = v.as_object().unwrap();
        Item {
            id: obj.get("id").unwrap().as_i64().unwrap(),
            score: obj.get("score").unwrap().as_i64().unwrap(),
            active: obj.get("active").unwrap().as_bool().unwrap(),
        }
    }

    let root = WireValue::from_json(SPEC_JSON).expect("valid conformance.json");
    let cases = root
        .as_object()
        .unwrap()
        .get("collectionRangeCases")
        .unwrap()
        .as_array()
        .unwrap();

    for case in cases {
        let obj = case.as_object().unwrap();
        let name = obj.get("name").unwrap().as_str().unwrap();
        let offset = usize::try_from(obj.get("offset").unwrap().as_i64().unwrap()).unwrap();
        let limit = usize::try_from(obj.get("limit").unwrap().as_i64().unwrap()).unwrap();
        let min_score = obj.get("minScore").unwrap().as_i64().unwrap();

        let scope = Scope::new();
        let col = ReactiveCollection::with_filter(
            &scope,
            |r: &Item| r.id,
            |a, b| b.score.cmp(&a.score),
            move |r| r.active && r.score >= min_score,
        );
        let range_sig = col.range_signal(offset, limit);
        let _sub = scope.subscribe(range_sig, |_| {});

        let initial: Vec<Item> = obj
            .get("initial")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(parse_item)
            .collect();
        col.upsert_many(initial);

        let expected_init: Vec<i64> = obj
            .get("expectedInitialRange")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        let got_init: Vec<i64> = scope.get(range_sig).into_iter().map(|r| r.id).collect();
        assert_eq!(got_init, expected_init, "case '{name}' initial range");

        for m in obj.get("mutations").unwrap().as_array().unwrap() {
            let mo = m.as_object().unwrap();
            match mo.get("op").unwrap().as_str().unwrap() {
                "upsert" => col.upsert(parse_item(mo.get("item").unwrap())),
                "delete" => {
                    let id = mo.get("id").unwrap().as_i64().unwrap();
                    col.delete(&id);
                }
                other => panic!("unknown range mutation '{other}'"),
            }
        }

        let expected_final: Vec<i64> = obj
            .get("expectedFinalRange")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        let got_final: Vec<i64> = scope.get(range_sig).into_iter().map(|r| r.id).collect();
        assert_eq!(got_final, expected_final, "case '{name}' final range");
    }
}

#[test]
fn conformance_sync_bridge_echo_dedupe_vectors() {
    use core::cell::RefCell;
    use std::rc::Rc;

    struct EchoTestAdapter {
        last_tx: Rc<RefCell<String>>,
        remote_cb: Rc<RefCell<Option<Box<dyn Fn(&[StatePatch])>>>>,
    }

    impl SyncAdapter for EchoTestAdapter {
        fn push(&self, patches: &[StatePatch]) {
            if let Some(first) = patches.first() {
                *self.last_tx.borrow_mut() = first.tx_id.clone();
            }
        }

        fn subscribe(&self, on_remote: Box<dyn Fn(&[StatePatch])>) -> crosswire::core::CleanupFn {
            *self.remote_cb.borrow_mut() = Some(on_remote);
            let slot = Rc::clone(&self.remote_cb);
            Box::new(move || {
                *slot.borrow_mut() = None;
            })
        }
    }

    let root = WireValue::from_json(SPEC_JSON).expect("valid conformance.json");
    let cases = root
        .as_object()
        .unwrap()
        .get("syncBridgeEchoDedupeCases")
        .unwrap()
        .as_array()
        .unwrap();

    for case in cases {
        let obj = case.as_object().unwrap();
        let name = obj.get("name").unwrap().as_str().unwrap();
        let key = obj.get("key").unwrap().as_str().unwrap();
        let initial = obj.get("initial").unwrap().as_i64().unwrap();
        let local_write = obj.get("localWrite").unwrap().as_i64().unwrap();
        let echo_value = obj.get("echoValue").unwrap().as_i64().unwrap();
        let remote_tx_id = obj.get("remoteTxId").unwrap().as_str().unwrap().to_owned();
        let remote_value = obj.get("remoteValue").unwrap().as_i64().unwrap();
        let exp_after_echo = obj.get("expectedAfterEcho").unwrap().as_i64().unwrap();
        let exp_after_remote = obj.get("expectedAfterRemote").unwrap().as_i64().unwrap();

        let scope = Scope::new();
        let a = hydratable(&scope, key, initial);
        let last_tx = Rc::new(RefCell::new(String::new()));
        let remote_cb: Rc<RefCell<Option<Box<dyn Fn(&[StatePatch])>>>> =
            Rc::new(RefCell::new(None));
        let mut bridge = create_sync_bridge(
            &scope,
            EchoTestAdapter {
                last_tx: Rc::clone(&last_tx),
                remote_cb: Rc::clone(&remote_cb),
            },
            SyncBridgeOptions::new(),
        );

        scope.set(a, local_write);
        let echoed_tx = last_tx.borrow().clone();
        assert_ne!(echoed_tx, "");

        if let Some(cb) = remote_cb.borrow().as_ref() {
            cb(&[StatePatch {
                key: key.to_owned(),
                value: WireValue::Int(echo_value),
                origin: PatchOrigin::Remote,
                tx_id: echoed_tx,
            }]);
        }
        assert_eq!(scope.get(a), exp_after_echo, "case '{name}' after echo");

        if let Some(cb) = remote_cb.borrow().as_ref() {
            cb(&[StatePatch {
                key: key.to_owned(),
                value: WireValue::Int(remote_value),
                origin: PatchOrigin::Remote,
                tx_id: remote_tx_id,
            }]);
        }
        assert_eq!(scope.get(a), exp_after_remote, "case '{name}' after remote");
        bridge.dispose();
    }
}
