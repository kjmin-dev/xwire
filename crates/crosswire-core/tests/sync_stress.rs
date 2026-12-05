//! High-contention `SyncScope` stress tests and deterministic differential DAG fuzzing for `Scope`.

use core::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;

use crosswire_core::{Scope, Subscription};

struct Rng(u32);

impl Rng {
    const fn new(seed: u32) -> Self {
        Self(seed)
    }

    const fn next(&mut self) -> u32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        x
    }

    const fn range_usize(&mut self, upper: usize) -> usize {
        (self.next() as usize) % upper
    }

    fn range_i64(&mut self, low: i64, high_exclusive: i64) -> i64 {
        let span = u32::try_from(high_exclusive - low).expect("positive span");
        low + i64::from(self.next() % span)
    }
}

#[test]
fn scope_differential_dag_fuzz_matches_oracle() {
    let mut rng = Rng::new(0x1234_5678);
    let scope = Scope::new();

    let mut committed = [1i64, 2, 3, 4, 0, 1];
    let a0 = scope.atom(committed[0]);
    let a1 = scope.atom(committed[1]);
    let a2 = scope.atom(committed[2]);
    let a3 = scope.atom(committed[3]);
    let a4 = scope.atom(committed[4]);
    let a5 = scope.atom(committed[5]);
    let atoms = [a0, a1, a2, a3, a4, a5];

    let c0 = scope.computed(move |cx| cx.get(a0) + cx.get(a1));
    let c1 = scope.computed(move |cx| cx.get(a1) * 2 - cx.get(a2));
    let c2 = scope.computed(move |cx| (cx.get(a2) + cx.get(a3)) & 3);
    let c3 = scope.computed(move |cx| {
        if cx.get(a4) % 2 == 0 {
            cx.get(a0)
        } else {
            cx.get(a3)
        }
    });

    let c4 = scope.computed(move |cx| cx.get(c0) + cx.get(c1));
    let c5 = scope.computed(move |cx| {
        if cx.get(a5) % 2 == 0 {
            cx.get(c0) + cx.get(c2)
        } else {
            cx.get(c1) + cx.get(c3)
        }
    });
    let c6 = scope.computed(move |cx| {
        if cx.get(c2) >= 2 {
            cx.get(c3) * 3
        } else {
            cx.get(c0) - cx.get(c3)
        }
    });
    let c7 = scope.computed(move |cx| (cx.get(c4) + cx.get(c5)) % 7);

    let c8 = scope.computed(move |cx| cx.get(c4) + cx.get(c6) + cx.get(c7));
    let c9 = scope.computed(move |cx| {
        let pick = if cx.get(a4) % 3 == 0 {
            cx.get(c5)
        } else {
            cx.get(c6)
        };
        pick + cx.get(c7)
    });
    let c10 = scope.computed(move |cx| cx.get(c8) - cx.get(c9));
    let c11 = scope.computed(move |cx| {
        if cx.get(c7) == 0 {
            cx.get(a2)
        } else {
            cx.get(c8) + cx.get(c10)
        }
    });

    let computeds = [c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11];

    let oracle = |vals: &[i64; 6]| -> [i64; 12] {
        let o0 = vals[0] + vals[1];
        let o1 = vals[1] * 2 - vals[2];
        let o2 = (vals[2] + vals[3]) & 3;
        let o3 = if vals[4] % 2 == 0 { vals[0] } else { vals[3] };
        let o4 = o0 + o1;
        let o5 = if vals[5] % 2 == 0 { o0 + o2 } else { o1 + o3 };
        let o6 = if o2 >= 2 { o3 * 3 } else { o0 - o3 };
        let o7 = (o4 + o5) % 7;
        let o8 = o4 + o6 + o7;
        let o9 = (if vals[4] % 3 == 0 { o5 } else { o6 }) + o7;
        let o10 = o8 - o9;
        let o11 = if o7 == 0 { vals[2] } else { o8 + o10 };
        [o0, o1, o2, o3, o4, o5, o6, o7, o8, o9, o10, o11]
    };

    let mut subs: BTreeMap<usize, (Subscription, Rc<RefCell<(i64, usize)>>)> = BTreeMap::new();

    for step in 0..350usize {
        match rng.range_usize(10) {
            0..=3 => {
                let idx = rng.range_usize(atoms.len());
                let next = rng.range_i64(-10, 11);
                committed[idx] = next;
                scope.set(atoms[idx], next);
            }
            4..=6 => {
                let before: BTreeMap<usize, usize> = subs
                    .iter()
                    .map(|(&k, (_, st))| (k, st.borrow().1))
                    .collect();
                let writes = 2 + rng.range_usize(4);
                scope.batch(|| {
                    for _ in 0..writes {
                        let idx = rng.range_usize(atoms.len());
                        let next = rng.range_i64(-10, 11);
                        committed[idx] = next;
                        scope.set(atoms[idx], next);
                    }
                });
                for (&idx, (_, st)) in &subs {
                    let prev_calls = before.get(&idx).copied().unwrap_or(0);
                    let delta = st.borrow().1 - prev_calls;
                    assert!(
                        delta <= 1,
                        "step {step}: glitch on c{idx} ({delta} notifications in one batch)"
                    );
                }
            }
            _ => {
                let idx = rng.range_usize(computeds.len());
                if subs.remove(&idx).is_none() {
                    let init = scope.get(computeds[idx]);
                    let state = Rc::new(RefCell::new((init, 0usize)));
                    let sink = Rc::clone(&state);
                    let sub = scope.subscribe(computeds[idx], move |&v| {
                        let mut s = sink.borrow_mut();
                        s.0 = v;
                        s.1 += 1;
                    });
                    subs.insert(idx, (sub, state));
                }
            }
        }

        let expected = oracle(&committed);
        for (&idx, (_, st)) in &subs {
            assert_eq!(
                st.borrow().0,
                expected[idx],
                "step {step}: subscriber c{idx} mismatch"
            );
        }
        for (idx, &comp) in computeds.iter().enumerate() {
            assert_eq!(
                scope.get(comp),
                expected[idx],
                "step {step}: computed c{idx} mismatch"
            );
        }
    }

    drop(subs);
    let expected = oracle(&committed);
    for (idx, &comp) in computeds.iter().enumerate() {
        assert_eq!(scope.get(comp), expected[idx]);
    }
}

#[cfg(feature = "sync")]
#[test]
fn sync_scope_high_contention_multi_thread_stress() {
    use core::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};
    use std::thread;

    use crosswire_core::SyncScope;

    const THREADS: usize = 6;
    const ITERS: usize = 120;

    for round in 0..8usize {
        let scope = SyncScope::new();
        let counter = scope.atom(0i64);
        let side = scope.atom(1i64);
        let toggle = scope.atom(false);

        let left = scope.computed(move |cx| cx.get(counter) + cx.get(side));
        let right = scope.computed(move |cx| cx.get(counter) * 2 - cx.get(side));
        let join = scope.computed(move |cx| cx.get(left) + cx.get(right));
        let dyn_view = scope.computed(move |cx| {
            if cx.get(toggle) {
                cx.get(join)
            } else {
                cx.get(left) * 3
            }
        });

        let last_join = Arc::new(AtomicI64::new(i64::MIN));
        let last_dyn = Arc::new(AtomicI64::new(i64::MIN));
        let notify_count = Arc::new(AtomicUsize::new(0));

        let lj = Arc::clone(&last_join);
        let nc = Arc::clone(&notify_count);
        let _sub_join = scope.subscribe(join, move |&v| {
            lj.store(v, Ordering::SeqCst);
            nc.fetch_add(1, Ordering::Relaxed);
        });

        let ld = Arc::clone(&last_dyn);
        let _sub_dyn = scope.subscribe(dyn_view, move |&v| {
            ld.store(v, Ordering::SeqCst);
        });

        let barrier = Arc::new(Barrier::new(THREADS));
        let mut handles = Vec::with_capacity(THREADS);

        for tid in 0..THREADS {
            let sc = scope.clone();
            let bar = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                bar.wait();
                for i in 0..ITERS {
                    match (tid + i) % 5 {
                        0 => {
                            // Exact CAS increment on counter (must never lose increments)
                            sc.update(counter, |v| v + 1);
                        }
                        1 => {
                            // Batched multi-atom mutation
                            sc.batch(|| {
                                sc.update(counter, |v| v + 1);
                                sc.set(side, i64::try_from((i + tid) % 17).unwrap_or(0));
                            });
                        }
                        2 => {
                            // Dynamic dependency toggle + concurrent read
                            sc.update(toggle, |b| !b);
                            let _ = sc.get(dyn_view);
                        }
                        3 => {
                            // Ephemeral subscriber churn under write load
                            let seen = Arc::new(AtomicI64::new(0));
                            let sink = Arc::clone(&seen);
                            let sub = sc.subscribe(right, move |&v| {
                                sink.store(v, Ordering::Relaxed);
                            });
                            let _ = sc.get(join);
                            drop(sub);
                        }
                        _ => {
                            sc.update(counter, |v| v + 1);
                            let _ = sc.get(left);
                        }
                    }
                }
            }));
        }

        for h in handles {
            h.join().expect("stress worker panicked");
        }

        // Count how many times branches 0, 1, or 4 executed across all threads
        let mut expected_increments = 0i64;
        for tid in 0..THREADS {
            for i in 0..ITERS {
                if matches!((tid + i) % 5, 0 | 1 | 4) {
                    expected_increments += 1;
                }
            }
        }

        let fc = scope.get(counter);
        let fs = scope.get(side);
        let ft = scope.get(toggle);
        assert_eq!(
            fc, expected_increments,
            "round {round}: lost CAS update increments"
        );

        let exp_left = fc + fs;
        let exp_right = fc * 2 - fs;
        let exp_join = exp_left + exp_right;
        let exp_dyn = if ft { exp_join } else { exp_left * 3 };

        assert_eq!(scope.get(left), exp_left, "round {round}: stale left");
        assert_eq!(scope.get(right), exp_right, "round {round}: stale right");
        assert_eq!(scope.get(join), exp_join, "round {round}: stale join");
        assert_eq!(
            scope.get(dyn_view),
            exp_dyn,
            "round {round}: stale dyn_view"
        );
        assert_eq!(
            last_join.load(Ordering::SeqCst),
            exp_join,
            "round {round}: join subscriber missed final value"
        );
        assert_eq!(
            last_dyn.load(Ordering::SeqCst),
            exp_dyn,
            "round {round}: dyn_view subscriber missed final value"
        );
        assert!(notify_count.load(Ordering::Relaxed) > 0);
    }
}
