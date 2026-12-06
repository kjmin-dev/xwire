#[cfg(feature = "std")]
extern crate std;

use alloc::borrow::ToOwned;
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use core::cmp::Ordering;

use crate::Collection;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Row {
    id: u32,
    score: i32,
    active: bool,
    tag: String,
}

fn mulberry32(state: &mut u32) -> u32 {
    *state = state.wrapping_add(0x6D2B_79F5);
    let mut t = (*state ^ (*state >> 15)).wrapping_mul(1 | *state);
    t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(0x3D | t)) ^ t;
    t ^ (t >> 14)
}

#[test]
fn basic_filter_sort_and_deterministic_tie_break() {
    let mut col = Collection::with_filter(
        |r: &Row| r.id,
        |a, b| b.score.cmp(&a.score),
        |r: &Row| r.active,
    );

    col.upsert_many([
        Row {
            id: 3,
            score: 100,
            active: true,
            tag: "c".into(),
        },
        Row {
            id: 1,
            score: 100,
            active: true,
            tag: "a".into(),
        },
        Row {
            id: 2,
            score: 100,
            active: true,
            tag: "b".into(),
        },
        Row {
            id: 4,
            score: 500,
            active: false,
            tag: "inactive".into(),
        },
        Row {
            id: 5,
            score: 200,
            active: true,
            tag: "leader".into(),
        },
    ]);

    assert_eq!(col.len(), 5);
    assert_eq!(col.indexed_len(), 4);

    let top4: Vec<u32> = col.top_k_refs(4).into_iter().map(|r| r.id).collect();
    assert_eq!(top4, vec![5, 1, 2, 3]); // score desc, tie-break by id asc
}

#[test]
fn top_k_boundary_pruning_skips_irrelevant_updates() {
    let mut col = Collection::new(|r: &Row| r.id, |a, b| b.score.cmp(&a.score));
    col.upsert_many((0..500u32).map(|i| Row {
        id: i,
        score: i32::try_from(i).unwrap() * 10,
        active: true,
        tag: format!("r{i}"),
    }));

    let top5 = col.watch_top_k(5);
    assert!(!col.is_view_dirty(top5));
    let ids: Vec<u32> = col.view_items(top5).into_iter().map(|r| r.id).collect();
    assert_eq!(ids, vec![499, 498, 497, 496, 495]);

    // Update a row strictly outside Top-5 that stays outside Top-5 -> O(1) pruned!
    col.upsert(Row {
        id: 10,
        score: 250,
        active: true,
        tag: "still-outside".into(),
    });
    assert!(
        !col.is_view_dirty(top5),
        "update outside Top-K boundary must be pruned"
    );

    // Delete a row strictly outside Top-5 -> O(1) pruned!
    assert!(col.delete(&11).is_some());
    assert!(
        !col.is_view_dirty(top5),
        "delete outside Top-K boundary must be pruned"
    );

    // Update a row outside Top-5 so it enters Top-5 -> marks dirty!
    col.upsert(Row {
        id: 10,
        score: 9_999,
        active: true,
        tag: "new-leader".into(),
    });
    assert!(col.is_view_dirty(top5));
    assert!(col.sync_view(top5));
    let ids2: Vec<u32> = col.view_items(top5).into_iter().map(|r| r.id).collect();
    assert_eq!(ids2, vec![10, 499, 498, 497, 496]);

    // In-place payload update inside Top-5 (same score, different tag) -> marks dirty & changes!
    col.mutate(&10, |r| r.tag = "updated-leader".to_owned());
    assert!(col.is_view_dirty(top5));
    assert!(col.sync_view(top5));
    assert_eq!(col.view_items(top5)[0].tag, "updated-leader");

    // Deleting the exact boundary item (496) marks dirty and pulls in 495
    assert!(col.delete(&496).is_some());
    assert!(col.is_view_dirty(top5));
    assert!(col.sync_view(top5));
    let ids3: Vec<u32> = col.view_items(top5).into_iter().map(|r| r.id).collect();
    assert_eq!(ids3, vec![10, 499, 498, 497, 495]);
}

#[test]
fn non_clone_in_place_mutation_and_key_migration() {
    struct NonCloneItem {
        id: u32,
        weight: i32,
    }

    let mut col = Collection::new(|x: &NonCloneItem| x.id, |a, b| b.weight.cmp(&a.weight));
    col.insert(NonCloneItem { id: 1, weight: 10 });
    col.insert(NonCloneItem { id: 2, weight: 20 });
    col.insert(NonCloneItem { id: 3, weight: 30 });

    let view = col.watch_top_k(2);
    assert_eq!(
        col.view_items(view)
            .into_iter()
            .map(|x| x.id)
            .collect::<Vec<_>>(),
        vec![3, 2]
    );

    // Mutate weight & migrate id 1 -> id 2 (displacing old id 2!)
    assert!(col.mutate(&1, |x| {
        x.id = 2;
        x.weight = 100;
    }));
    assert!(!col.contains_key(&1));
    assert_eq!(col.len(), 2);
    assert!(col.sync_view(view));
    assert_eq!(
        col.view_items(view)
            .into_iter()
            .map(|x| (x.id, x.weight))
            .collect::<Vec<_>>(),
        vec![(2, 100), (3, 30)]
    );
}

#[test]
fn filtered_top_k_view_and_unwatch_generation_safety() {
    let mut col = Collection::new(|r: &Row| r.id, |a, b| b.score.cmp(&a.score));
    for i in 0..50u32 {
        col.insert(Row {
            id: i,
            score: i32::try_from(i).unwrap(),
            active: i % 2 == 0,
            tag: String::new(),
        });
    }

    let even_top3 = col.watch_top_k_filtered(3, |r| r.active);
    let ids: Vec<u32> = col
        .view_items(even_top3)
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(ids, vec![48, 46, 44]);

    // Odd high score should not dirty the even-only view
    col.insert(Row {
        id: 99,
        score: 999,
        active: false,
        tag: String::new(),
    });
    assert!(!col.is_view_dirty(even_top3));

    // Even high score dirties it
    col.insert(Row {
        id: 100,
        score: 1000,
        active: true,
        tag: String::new(),
    });
    assert!(col.is_view_dirty(even_top3));
    assert!(col.sync_view(even_top3));
    assert_eq!(
        col.view_items(even_top3)
            .into_iter()
            .map(|r| r.id)
            .collect::<Vec<_>>(),
        vec![100, 48, 46]
    );

    // Unwatch and verify stale TopKViewId cannot alias a newly created view
    assert!(col.unwatch_top_k(even_top3));
    assert!(!col.unwatch_top_k(even_top3));
    let new_view = col.watch_top_k(2);
    assert_ne!(even_top3, new_view);
    assert!(!col.unwatch_top_k(even_top3));
    assert_eq!(col.active_view_count(), 1);
}

#[test]
fn randomized_parity_against_naive_filter_sort_with_block_splits_and_merges() {
    let mut rng = 0xDEAD_BEEFu32;
    let mut oracle: BTreeMap<u32, Row> = BTreeMap::new();
    let mut col = Collection::with_filter(
        |r: &Row| r.id,
        |a, b| b.score.cmp(&a.score),
        |r: &Row| r.active && r.score >= 300,
    );

    let v_top20 = col.watch_top_k(20);
    let v_top5_even = col.watch_top_k_filtered(5, |r| r.id % 2 == 0);

    // Seed 1,200 rows (forces multiple block splits > 256)
    let mut initial = Vec::with_capacity(1200);
    for id in 0..1200u32 {
        let score = i32::try_from(mulberry32(&mut rng) % 1000).unwrap();
        let active = (mulberry32(&mut rng) % 10) < 7;
        let row = Row {
            id,
            score,
            active,
            tag: format!("init-{id}"),
        };
        oracle.insert(id, row.clone());
        initial.push(row);
    }
    col.upsert_many(initial);
    col.sync_dirty_views();

    // 3,000 random inserts, updates, deletes, and filter flips
    for step in 0..3000u32 {
        let op = mulberry32(&mut rng) % 10;
        let id = mulberry32(&mut rng) % 1500;
        if op < 5 {
            let row = Row {
                id,
                score: i32::try_from(mulberry32(&mut rng) % 1000).unwrap(),
                active: (mulberry32(&mut rng) % 10) < 7,
                tag: format!("s{step}"),
            };
            oracle.insert(id, row.clone());
            col.upsert(row);
        } else if op < 8 {
            let new_score = i32::try_from(mulberry32(&mut rng) % 1000).unwrap();
            let new_active = (mulberry32(&mut rng) % 10) < 7;
            if let Some(r) = oracle.get_mut(&id) {
                r.score = new_score;
                r.active = new_active;
                r.tag = format!("m{step}");
            }
            col.mutate(&id, |r| {
                r.score = new_score;
                r.active = new_active;
                r.tag = format!("m{step}");
            });
        } else {
            oracle.remove(&id);
            col.delete(&id);
        }

        if step % 150 == 149 {
            col.sync_dirty_views();
            let mut expected: Vec<&Row> = oracle
                .values()
                .filter(|r| r.active && r.score >= 300)
                .collect();
            expected.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.id.cmp(&b.id)));

            assert_eq!(col.len(), oracle.len());
            assert_eq!(col.indexed_len(), expected.len());

            let exp20: Vec<&Row> = expected.iter().take(20).copied().collect();
            assert_eq!(col.view_items(v_top20), exp20);
            assert_eq!(col.top_k_refs(20), exp20);

            let exp5_even: Vec<&Row> = expected
                .iter()
                .copied()
                .filter(|r| r.id % 2 == 0)
                .take(5)
                .collect();
            assert_eq!(col.view_items(v_top5_even), exp5_even);
        }
    }

    // Mass delete down to < 30 rows to exercise block merges (< BLOCK_MIN)
    for id in 30..1500u32 {
        oracle.remove(&id);
        col.delete(&id);
    }
    col.sync_dirty_views();

    let mut expected: Vec<&Row> = oracle
        .values()
        .filter(|r| r.active && r.score >= 300)
        .collect();
    expected.sort_by(|a, b| {
        let ord = b.score.cmp(&a.score);
        if ord == Ordering::Equal {
            a.id.cmp(&b.id)
        } else {
            ord
        }
    });
    assert_eq!(col.iter_sorted().collect::<Vec<_>>(), expected);
    assert_eq!(
        col.view_items(v_top20),
        expected.iter().take(20).copied().collect::<Vec<_>>()
    );
}

#[test]
fn clear_invalidates_view_slots_without_oob_or_stale_item_leak() {
    let mut col = Collection::new(|r: &Row| r.id, |a, b| b.score.cmp(&a.score));
    for i in 1..=5u32 {
        col.upsert(Row {
            id: i,
            score: i32::try_from(i).unwrap() * 10,
            active: true,
            tag: format!("r{i}"),
        });
    }
    let view = col.watch_top_k(3);
    assert_eq!(col.view_items(view).len(), 3);

    col.clear();
    assert!(col.is_view_dirty(view));
    assert!(
        col.view_items(view).is_empty(),
        "view_items immediately after clear() must return empty without OOB panic"
    );

    // Reusing slot 0 before sync_view() must not leak an unrelated row through stale slots.
    col.upsert(Row {
        id: 99,
        score: 1,
        active: true,
        tag: "fresh".into(),
    });
    assert_eq!(col.view_items(view), Vec::<&Row>::new());

    assert!(col.sync_view(view));
    let ids: Vec<u32> = col.view_items(view).into_iter().map(|r| r.id).collect();
    assert_eq!(ids, vec![99]);
}

#[cfg(feature = "std")]
#[test]
fn mutate_panic_preserves_index_invariants() {
    let mut col = Collection::new(|r: &Row| r.id, |a, b| b.score.cmp(&a.score));
    col.upsert_many([
        Row {
            id: 1,
            score: 10,
            active: true,
            tag: "a".into(),
        },
        Row {
            id: 2,
            score: 20,
            active: true,
            tag: "b".into(),
        },
        Row {
            id: 3,
            score: 30,
            active: true,
            tag: "c".into(),
        },
    ]);

    let res = std::panic::catch_unwind(core::panic::AssertUnwindSafe(|| {
        col.mutate(&2, |r| {
            r.score = 100;
            panic!("mutate panic");
        });
    }));
    assert!(res.is_err());
    assert_eq!(col.len(), 3);
    assert_eq!(col.indexed_len(), 3);
    let ids: Vec<u32> = col.top_k_refs(3).into_iter().map(|r| r.id).collect();
    assert_eq!(ids, vec![2, 3, 1]);
}

#[test]
fn same_block_moves_and_upsert_many_preserve_order_and_top_k_pruning() {
    let mut col = Collection::new(|r: &Row| r.id, |a, b| a.score.cmp(&b.score));
    col.upsert_many((0..300u32).map(|id| Row {
        id,
        score: i32::try_from(id).unwrap() * 10,
        active: true,
        tag: format!("r{id}"),
    }));
    let top5 = col.watch_top_k(5);
    assert!(!col.is_view_dirty(top5));

    // Same-block move to head (pos == 0) and back right inside block 1 (rows ~128..256),
    // strictly outside Top-5.
    col.upsert(Row {
        id: 140,
        score: 1285,
        active: true,
        tag: "left".into(),
    });
    assert!(!col.is_view_dirty(top5));
    col.upsert(Row {
        id: 128,
        score: 1275,
        active: true,
        tag: "head-left".into(),
    });
    assert!(!col.is_view_dirty(top5));
    col.upsert(Row {
        id: 128,
        score: 1355,
        active: true,
        tag: "head-right".into(),
    });
    assert!(!col.is_view_dirty(top5));

    // Non-empty upsert_many strictly outside Top-5 must keep top5 clean!
    col.upsert_many([
        Row {
            id: 200,
            score: 2005,
            active: true,
            tag: "b1".into(),
        },
        Row {
            id: 210,
            score: 2115,
            active: true,
            tag: "b2".into(),
        },
        Row {
            id: 350,
            score: 3500,
            active: true,
            tag: "b3".into(),
        },
    ]);
    assert!(
        !col.is_view_dirty(top5),
        "upsert_many outside Top-5 boundary must not dirty watched Top-K view"
    );

    // Verify exact total sorted order across all blocks after same-block and batch moves.
    let sorted: Vec<(i32, u32)> = col.iter_sorted().map(|r| (r.score, r.id)).collect();
    let mut expected = sorted.clone();
    expected.sort_unstable();
    assert_eq!(sorted, expected);

    // upsert_many touching an item inside Top-5 DOES dirty top5.
    col.upsert_many([
        Row {
            id: 299,
            score: 2999,
            active: true,
            tag: "outside".into(),
        },
        Row {
            id: 250,
            score: 5,
            active: true,
            tag: "inside".into(),
        },
    ]);
    assert!(col.is_view_dirty(top5));
    assert!(col.sync_view(top5));
    let top_ids: Vec<u32> = col.view_items(top5).into_iter().map(|r| r.id).collect();
    assert_eq!(top_ids, vec![0, 250, 1, 2, 3]);
}

#[test]
fn with_sort_key_parity_ties_moves_and_view_mapped() {
    let mut col = Collection::with_sort_key_and_filter(
        |r: &Row| r.id,
        |r: &Row| core::cmp::Reverse(r.score),
        |r: &Row| r.active,
    );
    let mut oracle: BTreeMap<u32, Row> = BTreeMap::new();

    let initial: Vec<Row> = (0..400u32)
        .map(|i| Row {
            id: i,
            score: i32::try_from(i % 25).unwrap(),
            active: i % 5 != 0,
            tag: format!("init{i}"),
        })
        .collect();
    for r in &initial {
        oracle.insert(r.id, r.clone());
    }
    col.upsert_many(initial);

    let v_top10 = col.watch_top_k(10);
    let mut seed = 0x5EED_CAFEu64;
    let mut next_u32 = || {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (seed >> 32) as u32
    };

    for step in 0..800u32 {
        let op = next_u32() % 10;
        let id = next_u32() % 450;
        if op < 5 {
            let row = Row {
                id,
                score: i32::try_from(next_u32() % 30).unwrap(),
                active: next_u32() % 4 != 0,
                tag: format!("u{step}"),
            };
            oracle.insert(id, row.clone());
            col.upsert(row);
        } else if op < 8 {
            let new_score = i32::try_from(next_u32() % 30).unwrap();
            let new_active = next_u32() % 4 != 0;
            if let Some(r) = oracle.get_mut(&id) {
                r.score = new_score;
                r.active = new_active;
                r.tag = format!("m{step}");
            }
            col.mutate(&id, |r| {
                r.score = new_score;
                r.active = new_active;
                r.tag = format!("m{step}");
            });
        } else {
            oracle.remove(&id);
            col.delete(&id);
        }
    }

    col.sync_dirty_views();
    let mut expected: Vec<&Row> = oracle.values().filter(|r| r.active).collect();
    expected.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.id.cmp(&b.id)));

    assert_eq!(col.len(), oracle.len());
    assert_eq!(col.indexed_len(), expected.len());
    assert_eq!(col.iter_sorted().collect::<Vec<_>>(), expected);
    assert_eq!(
        col.view_mapped(v_top10, |r| r.id),
        expected.iter().take(10).map(|r| r.id).collect::<Vec<_>>()
    );
}

#[test]
fn keyed_collection_parity_and_boundary_pruning() {
    use crate::KeyedCollection;

    let mut keyed = KeyedCollection::with_filter(
        |r: &Row| r.id,
        |r: &Row| core::cmp::Reverse(r.score),
        |r: &Row| r.active,
    );
    let mut oracle: BTreeMap<u32, Row> = BTreeMap::new();

    let initial: Vec<Row> = (0..300u32)
        .map(|i| Row {
            id: i,
            score: i32::try_from(i % 100).unwrap(),
            active: i % 3 != 0,
            tag: format!("init{i}"),
        })
        .collect();
    for r in &initial {
        oracle.insert(r.id, r.clone());
    }
    keyed.upsert_many(initial);

    let v_top10 = keyed.watch_top_k(10);
    assert!(!keyed.is_view_dirty(v_top10));

    // Mutate a row strictly below the top-10 boundary: view must stay clean.
    keyed.upsert(Row {
        id: 9_999,
        score: -10,
        active: true,
        tag: String::from("low"),
    });
    oracle.insert(
        9_999,
        Row {
            id: 9_999,
            score: -10,
            active: true,
            tag: String::from("low"),
        },
    );
    assert!(!keyed.is_view_dirty(v_top10));

    let mut seed = 0xCAFE_BABEu64;
    let mut next_u32 = || {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (seed >> 32) as u32
    };

    for step in 0..600u32 {
        let op = next_u32() % 5;
        let id = next_u32() % 350;
        if op == 0 {
            let r1 = oracle.remove(&id);
            let r2 = keyed.delete(&id);
            assert_eq!(r1, r2);
        } else {
            let row = Row {
                id,
                score: i32::try_from(next_u32() % 100).unwrap(),
                active: next_u32() % 3 != 0,
                tag: format!("u{step}"),
            };
            oracle.insert(id, row.clone());
            keyed.upsert(row);
        }
        keyed.sync_view(v_top10);
    }

    let mut expected: Vec<&Row> = oracle.values().filter(|r| r.active).collect();
    expected.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
    let expected_top10: Vec<Row> = expected.iter().take(10).map(|r| (*r).clone()).collect();

    assert_eq!(keyed.len(), oracle.len());
    assert_eq!(keyed.indexed_len(), expected.len());
    assert_eq!(keyed.top_k(10), expected_top10);
    assert_eq!(keyed.view_cloned(v_top10), expected_top10);
    assert!(keyed.unwatch_top_k(v_top10));
    assert!(!keyed.unwatch_top_k(v_top10));

    keyed.clear();
    assert!(keyed.is_empty());
    assert_eq!(keyed.indexed_len(), 0);
}
