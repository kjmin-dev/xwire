//! Zero-dependency micro-benchmark harness for the `zwire` Rust workspace.
//!
//! Run full measurements:
//! ```bash
//! cargo bench -p zwire --bench engine_bench
//! ```
//!
//! Run a fast smoke check (used in CI):
//! ```bash
//! cargo bench -p zwire --bench engine_bench -- --quick
//! ```

use core::cmp::Reverse;
use core::hint::black_box;
use core::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Instant;

use zwire::prelude::*;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Row {
    id: u32,
    score: i32,
    active: bool,
}

fn run_timed(name: &str, iters: u32, mut f: impl FnMut(u32)) {
    // Warmup
    let warmup = (iters / 10).max(1);
    for i in 0..warmup {
        f(i);
    }
    let start = Instant::now();
    for i in 0..iters {
        f(i);
    }
    let elapsed = start.elapsed();
    let ns_per_op = (elapsed.as_secs_f64() * 1e9) / f64::from(iters);
    println!("{name:<46} | {iters:>8} iters | {ns_per_op:>10.1} ns/op");
}

fn bench_scope_rw(quick: bool) {
    let scope = Scope::new();
    let a = scope.atom(0i64);
    let doubled = scope.computed(move |cx| cx.get(a) * 2);
    let _sub = scope.subscribe(doubled, |&v| {
        black_box(v);
    });
    let iters = if quick { 2_000 } else { 200_000 };
    run_timed("B1  Scope atom set + watched computed", iters, |i| {
        scope.set(a, i64::from(i));
        black_box(scope.get(doubled));
    });
}

fn bench_diamond_50(quick: bool) {
    let scope = Scope::new();
    let root = scope.atom(1i64);
    let mut cur = root.as_signal();
    for _ in 0..50 {
        let prev = cur;
        let l = scope.computed(move |cx| cx.get(prev) + 1);
        let r = scope.computed(move |cx| cx.get(prev) + 2);
        let join = scope.computed(move |cx| cx.get(l) + cx.get(r));
        cur = join.as_signal();
    }
    let _sub = scope.subscribe(cur, |&v| {
        black_box(v);
    });
    let iters = if quick { 200 } else { 5_000 };
    run_timed("B2a Scope 50-layer diamond propagate", iters, |i| {
        scope.set(root, i64::from(i));
        black_box(scope.get(cur));
    });

    // Early cutoff variant: non-negative inputs always map to 1, cutting off all 50 layers
    let cut_root = scope.atom(0i64);
    let gate = scope.computed(move |cx| i64::from(cx.get(cut_root) >= 0));
    let mut ccur = gate.as_signal();
    for _ in 0..50 {
        let prev = ccur;
        let l = scope.computed(move |cx| cx.get(prev) + 1);
        let r = scope.computed(move |cx| cx.get(prev) + 2);
        let join = scope.computed(move |cx| cx.get(l) + cx.get(r));
        ccur = join.as_signal();
    }
    let _sub2 = scope.subscribe(ccur, |&v| {
        black_box(v);
    });
    run_timed("B2b Scope 50-layer diamond early cutoff", iters, |i| {
        scope.set(cut_root, i64::from(i));
        black_box(scope.get(ccur));
    });
}

fn bench_sync_scope_contention(quick: bool) {
    let scope = SyncScope::new();
    let a = scope.atom(0i64);
    let doubled = scope.computed(move |cx| cx.get(a) * 2);
    let last = Arc::new(AtomicI64::new(0));
    let sink = Arc::clone(&last);
    let _sub = scope.subscribe(doubled, move |&v| {
        sink.store(v, Ordering::Relaxed);
    });

    let per_thread = if quick { 500u32 } else { 20_000u32 };
    let threads = 4u32;
    let start = Instant::now();
    let mut handles = Vec::with_capacity(threads as usize);
    for _ in 0..threads {
        let sc = scope.clone();
        handles.push(thread::spawn(move || {
            for i in 0..per_thread {
                sc.set(a, i64::from(i));
                black_box(sc.get(doubled));
            }
        }));
    }
    for h in handles {
        h.join().expect("bench worker panicked");
    }
    let elapsed = start.elapsed();
    let total_ops = threads * per_thread;
    let ns_per_op = (elapsed.as_secs_f64() * 1e9) / f64::from(total_ops);
    black_box(last.load(Ordering::Relaxed));
    println!(
        "{:<46} | {:>8} iters | {:>10.1} ns/op",
        "B3  SyncScope 4-thread concurrent R/W", total_ops, ns_per_op
    );
}

fn bench_optimistic_rebase(quick: bool) {
    let scope = Scope::new();
    let likes = scope.atom(10i64);
    let view = scope.computed(move |cx| cx.get(likes) + 1);
    let _sub = scope.subscribe(view, |&v| {
        black_box(v);
    });

    let iters = if quick { 1_000 } else { 50_000 };
    run_timed("B4  OptimisticLayer rebase + revert + settle", iters, |i| {
        let mut l1 = OptimisticLayer::new(&scope);
        let mut l2 = OptimisticLayer::new(&scope);
        l1.update(likes, |v| v + 1);
        l2.update(likes, |v| v + 2);
        let base = i64::from(i) + 100;
        scope.set(likes, base);
        l1.revert();
        l2.settle_with(|| scope.set(likes, base + 2));
        black_box(scope.get(view));
    });
}

fn bench_collection_top_k(quick: bool) {
    let scope = Scope::new();
    let rows_n = if quick { 5_000u32 } else { 50_000u32 };
    let col = ReactiveCollection::with_filter(
        &scope,
        |r: &Row| r.id,
        |a, b| b.score.cmp(&a.score),
        |r| r.active && r.score >= 700,
    );
    let mut seed = 0x1234_5678u32;
    let mut next_u32 = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed
    };
    col.upsert_many((0..rows_n).map(|id| {
        let r = next_u32();
        Row {
            id,
            score: i32::try_from(r % 1_000).unwrap_or(0),
            active: (r & 1) == 0,
        }
    }));
    let top50 = col.top_k_signal(50);
    let _sub = scope.subscribe(top50, |rows| {
        black_box(rows.len());
    });
    black_box(scope.with(top50, Vec::len));

    let iters = if quick { 1_000 } else { 50_000 };
    let label = if quick {
        "B5  ReactiveCollection 5k upsert + Top-50"
    } else {
        "B5  ReactiveCollection 50k upsert + Top-50"
    };
    run_timed(label, iters, |_| {
        let id = next_u32() % rows_n;
        let score = i32::try_from(next_u32() % 1_000).unwrap_or(0);
        col.upsert(Row {
            id,
            score,
            active: true,
        });
        black_box(scope.with(top50, Vec::len));
    });
}

fn bench_pure_collection_top_k(quick: bool) {
    let scope = Scope::new();
    let rows_n = if quick { 5_000u32 } else { 50_000u32 };
    let col = PureReactiveCollection::with_filter(
        &scope,
        |r: &Row| r.id,
        |r: &Row| Reverse(r.score),
        |r| r.active && r.score >= 700,
    );
    let mut seed = 0x1234_5678u32;
    let mut next_u32 = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed
    };
    col.upsert_many((0..rows_n).map(|id| {
        let r = next_u32();
        Row {
            id,
            score: i32::try_from(r % 1_000).unwrap_or(0),
            active: (r & 1) == 0,
        }
    }));
    let top50 = col.top_k_signal(50);
    let _sub = scope.subscribe(top50, |rows| {
        black_box(rows.len());
    });
    black_box(scope.with(top50, Vec::len));

    let iters = if quick { 1_000 } else { 50_000 };
    let label = if quick {
        "B5b PureReactiveCollection 5k upsert + Top-50"
    } else {
        "B5b PureReactiveCollection 50k upsert + Top-50"
    };
    run_timed(label, iters, |_| {
        let id = next_u32() % rows_n;
        let score = i32::try_from(next_u32() % 1_000).unwrap_or(0);
        col.upsert(Row {
            id,
            score,
            active: true,
        });
        black_box(scope.with(top50, Vec::len));
    });
}

fn bench_sync_pure_collection_top_k(quick: bool) {
    let scope = SyncScope::new();
    let rows_n = if quick { 5_000u32 } else { 50_000u32 };
    let col = Arc::new(SyncPureReactiveCollection::with_filter(
        &scope,
        |r: &Row| r.id,
        |r: &Row| Reverse(r.score),
        |r| r.active && r.score >= 700,
    ));
    let mut seed = 0x1234_5678u32;
    let mut next_u32 = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed
    };
    col.upsert_many((0..rows_n).map(|id| {
        let r = next_u32();
        Row {
            id,
            score: i32::try_from(r % 1_000).unwrap_or(0),
            active: (r & 1) == 0,
        }
    }));
    let top50 = col.top_k_signal(50);
    let _sub = scope.subscribe(top50, |rows| {
        black_box(rows.len());
    });
    black_box(scope.with(top50, Vec::len));

    let threads = 4u32;
    let per_thread = if quick { 250u32 } else { 12_500u32 };
    let start = Instant::now();
    let mut handles = Vec::with_capacity(threads as usize);
    for t in 0..threads {
        let sc = scope.clone();
        let col = Arc::clone(&col);
        handles.push(thread::spawn(move || {
            let mut s = 0x1234_5678u32 ^ ((t + 1).wrapping_mul(0x9E37_79B9));
            let mut next = || {
                s ^= s << 13;
                s ^= s >> 17;
                s ^= s << 5;
                s
            };
            for _ in 0..per_thread {
                let id = next() % rows_n;
                let score = i32::try_from(next() % 1_000).unwrap_or(0);
                col.upsert(Row {
                    id,
                    score,
                    active: true,
                });
                black_box(sc.with(top50, Vec::len));
            }
        }));
    }
    for h in handles {
        h.join().expect("bench worker panicked");
    }
    let elapsed = start.elapsed();
    let total_ops = threads * per_thread;
    let ns_per_op = (elapsed.as_secs_f64() * 1e9) / f64::from(total_ops);
    let label = if quick {
        "B5c SyncPureReactiveCollection 5k 4T + Top-50"
    } else {
        "B5c SyncPureReactiveCollection 50k 4T + Top-50"
    };
    println!("{label:<46} | {total_ops:>8} iters | {ns_per_op:>10.1} ns/op");
}

fn bench_wire_json_roundtrip(quick: bool) {
    let payload = r#"{"count":42,"enabled":true,"tags":["fast","zero-dep","no-std"],"user":"Ada"}"#;
    let iters = if quick { 1_000 } else { 50_000 };
    run_timed("B6  WireValue JSON parse + serialize", iters, |_| {
        let val = WireValue::from_json(black_box(payload)).expect("valid json");
        black_box(val.to_json());
    });
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // Run fast smoke mode under `cargo test --all-targets` (no `--bench`) or explicit `--quick`.
    let quick = args.iter().any(|arg| arg == "--quick") || !args.iter().any(|arg| arg == "--bench");
    println!(
        "\n=== zwire Rust 1.100 Micro-Benchmarks ({}) ===",
        if quick { "quick smoke" } else { "full" }
    );
    bench_scope_rw(quick);
    bench_diamond_50(quick);
    bench_sync_scope_contention(quick);
    bench_optimistic_rebase(quick);
    bench_collection_top_k(quick);
    bench_pure_collection_top_k(quick);
    bench_sync_pure_collection_top_k(quick);
    bench_wire_json_roundtrip(quick);
}
