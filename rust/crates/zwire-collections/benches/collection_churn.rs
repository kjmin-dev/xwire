//! Measures indexed repricing against an ordered tuple projection, excluding initialization.
use core::hint::black_box;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;
use zwire_collections::{Collection, KeyedCollection};

fn workload(n: u32, round: u32, edits: u32) -> Vec<(u32, u32)> {
    let mut seed = round;
    (0..edits)
        .map(|_| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let id = seed % n;
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (id, seed)
        })
        .collect()
}

fn main() {
    // Match the engine bench: cargo test --all-targets executes a small correctness case.
    let full = std::env::args().any(|arg| arg == "--bench");
    let (sizes, edits, rounds): (&[u32], _, _) = if full {
        (&[100_000, 1_000_000], 200_000, 5)
    } else {
        (&[1_000], 2_000, 1)
    };
    for &n in sizes {
        let mut block = Vec::new();
        let mut keyed = Vec::new();
        let mut btree_keyed = Vec::new();
        let mut tree = Vec::new();
        for round in 1..=rounds {
            let changes = workload(n, round, edits);

            let mut index = Collection::new(|r: &(u32, u32)| r.0, |a, b| a.1.cmp(&b.1));
            index.upsert_many((0..n).map(|id| (id, id)));
            let started = Instant::now();
            for &row in &changes {
                index.upsert(row);
            }
            block.push(started.elapsed().as_millis());
            black_box(index.top_k(8));

            let mut sort_key_index =
                Collection::with_sort_key(|r: &(u32, u32)| r.0, |r: &(u32, u32)| r.1);
            sort_key_index.upsert_many((0..n).map(|id| (id, id)));
            let started = Instant::now();
            for &row in &changes {
                sort_key_index.upsert(row);
            }
            keyed.push(started.elapsed().as_millis());
            black_box(sort_key_index.top_k(8));

            let mut btree_index = KeyedCollection::new(|r: &(u32, u32)| r.0, |r: &(u32, u32)| r.1);
            btree_index.upsert_many((0..n).map(|id| (id, id)));
            let started = Instant::now();
            for &row in &changes {
                btree_index.upsert(row);
            }
            btree_keyed.push(started.elapsed().as_millis());
            black_box(btree_index.top_k(8));

            let mut rows: BTreeMap<u32, u32> = (0..n).map(|id| (id, id)).collect();
            let mut sorted: BTreeSet<(u32, u32)> = (0..n).map(|id| (id, id)).collect();
            let started = Instant::now();
            for &(id, rank) in &changes {
                let old = rows.insert(id, rank).unwrap();
                sorted.remove(&(old, id));
                sorted.insert((rank, id));
            }
            tree.push(started.elapsed().as_millis());

            let expected: Vec<_> = sorted.iter().take(8).map(|&(v, k)| (k, v)).collect();
            assert_eq!(index.top_k(8), expected);
            assert_eq!(sort_key_index.top_k(8), expected);
            assert_eq!(btree_index.top_k(8), expected);
        }
        block.sort_unstable();
        keyed.sort_unstable();
        btree_keyed.sort_unstable();
        tree.sort_unstable();
        println!(
            "{n} rows, chunks {block:?}, chunks_sort_key {keyed:?}, btree_keyed {btree_keyed:?}, raw_BTreeSet {tree:?} ms"
        );
    }
}
