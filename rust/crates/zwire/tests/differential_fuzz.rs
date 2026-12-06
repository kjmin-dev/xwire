//! Cross-language deterministic differential fuzzing matching TypeScript `@zwire/core`
//! bit-for-bit across `spec/conformance.json` v4 on both `Scope` and `SyncScope`.

use core::cell::Cell;
use std::collections::BTreeSet;
use std::rc::Rc;

use zwire::prelude::*;

const SPEC_JSON: &str = include_str!("conformance.json");

struct XorShift32(u32);

impl XorShift32 {
    const fn next(&mut self) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        self.0
    }
}

#[derive(Clone, Copy)]
enum IntentKind {
    Add(i64),
    Mul(i64),
}

struct OracleIntent {
    atom_idx: usize,
    kind: IntentKind,
}

const fn mix_u64(hash: u64, val: i64) -> u64 {
    let u = val.cast_unsigned();
    (hash ^ u).wrapping_mul(0x0100_0000_01b3)
}

fn mix_usize(hash: u64, val: usize) -> u64 {
    (hash ^ u64::try_from(val).unwrap()).wrapping_mul(0x0100_0000_01b3)
}

struct SubSlot {
    _sub: Subscription,
    last_seen: Rc<Cell<i64>>,
}

fn oracle_eff(committed: &[i64; 6], layers: &[Vec<OracleIntent>], idx: usize) -> i64 {
    let mut val = committed[idx];
    for intents in layers {
        for it in intents {
            if it.atom_idx == idx {
                val = match it.kind {
                    IntentKind::Add(arg) => val + arg,
                    IntentKind::Mul(arg) => val * arg,
                };
            }
        }
    }
    val
}

fn oracle_computeds(committed: &[i64; 6], layers: &[Vec<OracleIntent>]) -> [i64; 12] {
    let a0 = oracle_eff(committed, layers, 0);
    let a1 = oracle_eff(committed, layers, 1);
    let a2 = oracle_eff(committed, layers, 2);
    let a3 = oracle_eff(committed, layers, 3);
    let a4 = oracle_eff(committed, layers, 4);
    let a5 = oracle_eff(committed, layers, 5);
    let o0 = a0 + a1;
    let o1 = a1 * 2 - a2;
    let o2 = (a2 + a3) & 3;
    let o3 = if a4.rem_euclid(2) == 0 { a0 } else { a3 };
    let o4 = o0 + o1;
    let o5 = if a5.rem_euclid(2) == 0 {
        o0 + o2
    } else {
        o1 + o3
    };
    let o6 = if o2 >= 2 { o3 * 3 } else { o0 - o3 };
    let o7 = (o4 + o5).rem_euclid(7);
    let o8 = a0 * 3;
    let o9 = o8 + 7;
    let o10 = if a4.rem_euclid(3) == 0 {
        a4
    } else {
        a4 + a0 + o9
    };
    let o11 = if o9.rem_euclid(2) == 0 { o9 } else { o9 + o10 };
    [o0, o1, o2, o3, o4, o5, o6, o7, o8, o9, o10, o11]
}

struct FuzzTarget {
    seed: u32,
    steps: usize,
    final_atoms: Vec<i64>,
    final_computeds: Vec<i64>,
    final_committed: Vec<i64>,
    total_notifications: usize,
    trace_hash: u64,
}

fn load_fuzz_spec() -> FuzzTarget {
    let root = WireValue::from_json(SPEC_JSON).expect("valid conformance.json");
    let fuzz = root.as_object().unwrap()["differentialFuzz"]
        .as_object()
        .unwrap();
    let hex = fuzz["expectedTraceHash"]
        .as_str()
        .unwrap()
        .strip_prefix("0x")
        .unwrap();
    FuzzTarget {
        seed: u32::try_from(fuzz["seed"].as_i64().unwrap()).unwrap(),
        steps: usize::try_from(fuzz["steps"].as_i64().unwrap()).unwrap(),
        final_atoms: fuzz["expectedFinalAtoms"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect(),
        final_computeds: fuzz["expectedFinalComputeds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect(),
        final_committed: fuzz["expectedFinalCommitted"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect(),
        total_notifications: usize::try_from(fuzz["expectedTotalNotifications"].as_i64().unwrap())
            .unwrap(),
        trace_hash: u64::from_str_radix(hex, 16).unwrap(),
    }
}

#[test]
fn conformance_differential_fuzz_local_scope() {
    let spec = load_fuzz_spec();
    let mut rng = XorShift32(spec.seed);
    let mut trace_hash = 0xcbf2_9ce4_8422_2325_u64;

    let scope = Scope::new();
    let mut committed = [1_i64, 2, 3, 4, 0, 1];
    let atoms = committed.map(|v| scope.atom(v));
    let mut layers: Vec<(OptimisticLayer, Vec<OracleIntent>)> = Vec::new();

    let [a0, a1, a2, a3, a4, a5] = atoms;
    let c0 = scope.computed(move |cx| cx.get(a0) + cx.get(a1));
    let c1 = scope.computed(move |cx| cx.get(a1) * 2 - cx.get(a2));
    let c2 = scope.computed(move |cx| (cx.get(a2) + cx.get(a3)) & 3);
    let c3 = scope.computed(move |cx| {
        if cx.get(a4).rem_euclid(2) == 0 {
            cx.get(a0)
        } else {
            cx.get(a3)
        }
    });
    let c4 = scope.computed(move |cx| cx.get(c0) + cx.get(c1));
    let c5 = scope.computed(move |cx| {
        if cx.get(a5).rem_euclid(2) == 0 {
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
    let c7 = scope.computed(move |cx| (cx.get(c4) + cx.get(c5)).rem_euclid(7));
    let c8 = scope.computed(move |cx| cx.get(a0) * 3);
    let c9 = scope.computed(move |cx| cx.get(c8) + 7);
    let c10 = scope.computed(move |cx| {
        let sel = cx.get(a4);
        if sel.rem_euclid(3) == 0 {
            sel
        } else {
            sel + cx.get(a0) + cx.get(c9)
        }
    });
    let c11 = scope.computed(move |cx| {
        let v = cx.get(c9);
        if v.rem_euclid(2) == 0 {
            v
        } else {
            v + cx.get(c10)
        }
    });
    let computeds = [c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11];

    let mut subs: [Option<SubSlot>; 12] = core::array::from_fn(|_| None);
    let sub_calls: [Rc<Cell<usize>>; 12] = core::array::from_fn(|_| Rc::new(Cell::new(0)));

    let verify = |step: usize,
                  committed: &[i64; 6],
                  layers: &[(OptimisticLayer, Vec<OracleIntent>)],
                  subs: &[Option<SubSlot>; 12],
                  trace_hash: &mut u64| {
        let intents_view: Vec<Vec<OracleIntent>> = layers
            .iter()
            .map(|(_, ints)| {
                ints.iter()
                    .map(|it| OracleIntent {
                        atom_idx: it.atom_idx,
                        kind: it.kind,
                    })
                    .collect()
            })
            .collect();
        let exp = oracle_computeds(committed, &intents_view);
        *trace_hash = mix_usize(*trace_hash, step);
        for (i, atom) in atoms.iter().enumerate() {
            let av = scope.get(*atom);
            assert_eq!(av, oracle_eff(committed, &intents_view, i));
            *trace_hash = mix_u64(*trace_hash, av);
        }
        for (i, comp) in computeds.iter().enumerate() {
            let cv = scope.get(*comp);
            assert_eq!(cv, exp[i]);
            if let Some(sub) = &subs[i] {
                assert_eq!(sub.last_seen.get(), exp[i]);
            }
            *trace_hash = mix_u64(*trace_hash, cv);
        }
        let mut cd = Draft::with_base(&scope, DraftBase::Committed);
        for (i, atom) in atoms.iter().enumerate() {
            let comm_val = cd.get(*atom).unwrap();
            assert_eq!(comm_val, committed[i]);
            *trace_hash = mix_u64(*trace_hash, comm_val);
        }
        cd.discard();
        for c in &sub_calls {
            *trace_hash = mix_usize(*trace_hash, c.get());
        }
    };

    for step in 0..spec.steps {
        let action = rng.next() % 12;
        if action <= 2 {
            let idx = (rng.next() as usize) % 6;
            let val = i64::from(rng.next() % 21) - 10;
            committed[idx] = val;
            scope.set(atoms[idx], val);
        } else if action <= 4 {
            let before: [usize; 12] = core::array::from_fn(|i| sub_calls[i].get());
            let writes = 2 + ((rng.next() as usize) % 4);
            scope.batch(|| {
                for _ in 0..writes {
                    let idx = (rng.next() as usize) % 6;
                    let val = i64::from(rng.next() % 21) - 10;
                    committed[idx] = val;
                    scope.set(atoms[idx], val);
                }
            });
            for i in 0..12 {
                if subs[i].is_some() {
                    assert!(sub_calls[i].get() - before[i] <= 1);
                }
            }
        } else if action <= 6 {
            let idx = (rng.next() as usize) % 12;
            if subs[idx].is_some() {
                subs[idx] = None;
            } else {
                let last_seen = Rc::new(Cell::new(scope.get(computeds[idx])));
                let ls_c = Rc::clone(&last_seen);
                let sc_c = Rc::clone(&sub_calls[idx]);
                let sub = scope.subscribe(computeds[idx], move |&v| {
                    ls_c.set(v);
                    sc_c.set(sc_c.get() + 1);
                });
                subs[idx] = Some(SubSlot {
                    _sub: sub,
                    last_seen,
                });
            }
        } else if action == 7 && layers.len() < 4 {
            let mut layer = OptimisticLayer::new(&scope);
            let mut intents = Vec::new();
            let n = 1 + ((rng.next() as usize) % 2);
            for _ in 0..n {
                let atom_idx = (rng.next() as usize) % 4;
                if (rng.next() & 1) == 0 {
                    let arg = i64::from(rng.next() % 7) - 3;
                    intents.push(OracleIntent {
                        atom_idx,
                        kind: IntentKind::Add(arg),
                    });
                    layer.update(atoms[atom_idx], move |v| v + arg);
                } else {
                    let arg = i64::from(rng.next() % 3) - 1;
                    intents.push(OracleIntent {
                        atom_idx,
                        kind: IntentKind::Mul(arg),
                    });
                    layer.update(atoms[atom_idx], move |v| v * arg);
                }
            }
            layers.push((layer, intents));
        } else if action == 8 && !layers.is_empty() {
            let pick = (rng.next() as usize) % layers.len();
            let (mut layer, _) = layers.remove(pick);
            layer.revert();
        } else if action == 9 && !layers.is_empty() {
            let pick = (rng.next() as usize) % layers.len();
            let (mut target, target_intents) = layers.remove(pick);
            let should_fail = rng.next().is_multiple_of(4);
            let mut updates = Vec::new();
            let mut seen = BTreeSet::new();
            for it in &target_intents {
                if seen.insert(it.atom_idx) {
                    updates.push((it.atom_idx, i64::from(rng.next() % 15) - 7));
                }
            }
            if should_fail {
                let res = target.try_settle(|| {
                    for &(idx, val) in &updates {
                        scope.set(atoms[idx], val);
                    }
                    Err::<(), ()>(())
                });
                assert!(res.is_err());
            } else {
                target.settle_with(|| {
                    for &(idx, val) in &updates {
                        committed[idx] = val;
                        scope.set(atoms[idx], val);
                    }
                });
            }
        } else {
            let base_mode = if (rng.next() & 1) == 0 {
                DraftBase::Committed
            } else {
                DraftBase::Effective
            };
            let read_idx = (rng.next() as usize) % 6;
            let write_idx = (rng.next() as usize) % 4;
            let next_val = i64::from(rng.next() % 21) - 10;
            let mut d = Draft::with_base(&scope, base_mode);
            let got = d.get(atoms[read_idx]).unwrap();
            let intents_view: Vec<Vec<OracleIntent>> = layers
                .iter()
                .map(|(_, ints)| {
                    ints.iter()
                        .map(|it| OracleIntent {
                            atom_idx: it.atom_idx,
                            kind: it.kind,
                        })
                        .collect()
                })
                .collect();
            let exp_read = match base_mode {
                DraftBase::Committed => committed[read_idx],
                DraftBase::Effective => oracle_eff(&committed, &intents_view, read_idx),
            };
            assert_eq!(got, exp_read);
            d.set(atoms[write_idx], next_val).unwrap();
            let conflict = rng.next().is_multiple_of(4);
            let zeroed = layers.iter().any(|(_, ints)| {
                ints.iter()
                    .any(|it| it.atom_idx == read_idx && matches!(it.kind, IntentKind::Mul(0)))
            });
            if conflict && !(base_mode == DraftBase::Effective && zeroed) {
                let nv = committed[read_idx] + 1;
                committed[read_idx] = nv;
                scope.set(atoms[read_idx], nv);
                assert!(matches!(
                    d.commit_verified(),
                    Err(DraftError::StmConflict { .. })
                ));
            } else if rng.next().is_multiple_of(8) {
                d.discard();
            } else {
                d.commit_verified().unwrap();
                committed[write_idx] = next_val;
            }
        }
        verify(step, &committed, &layers, &subs, &mut trace_hash);
    }

    while let Some((mut layer, _)) = layers.pop() {
        layer.revert();
    }
    verify(spec.steps, &committed, &layers, &subs, &mut trace_hash);
    for slot in &mut subs {
        *slot = None;
    }
    verify(spec.steps + 1, &committed, &layers, &subs, &mut trace_hash);

    let got_atoms: Vec<i64> = atoms.iter().map(|a| scope.get(*a)).collect();
    let got_computeds: Vec<i64> = computeds.iter().map(|c| scope.get(*c)).collect();
    let total_notif: usize = sub_calls.iter().map(|c| c.get()).sum();
    assert_eq!(got_atoms, spec.final_atoms);
    assert_eq!(got_computeds, spec.final_computeds);
    assert_eq!(committed.to_vec(), spec.final_committed);
    assert_eq!(total_notif, spec.total_notifications);
    assert_eq!(trace_hash, spec.trace_hash);
}

#[cfg(feature = "sync")]
struct SyncSubSlot {
    _sub: SyncSubscription,
    last_seen: std::sync::Arc<core::sync::atomic::AtomicI64>,
}

#[cfg(feature = "sync")]
#[test]
fn conformance_differential_fuzz_sync_scope() {
    use core::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use std::sync::Arc;

    let spec = load_fuzz_spec();
    let mut rng = XorShift32(spec.seed);
    let mut trace_hash = 0xcbf2_9ce4_8422_2325_u64;

    let scope = SyncScope::new();
    let mut committed = [1_i64, 2, 3, 4, 0, 1];
    let atoms = committed.map(|v| scope.atom(v));
    let mut layers: Vec<(SyncOptimisticLayer, Vec<OracleIntent>)> = Vec::new();

    let [a0, a1, a2, a3, a4, a5] = atoms;
    let c0 = scope.computed(move |cx| cx.get(a0) + cx.get(a1));
    let c1 = scope.computed(move |cx| cx.get(a1) * 2 - cx.get(a2));
    let c2 = scope.computed(move |cx| (cx.get(a2) + cx.get(a3)) & 3);
    let c3 = scope.computed(move |cx| {
        if cx.get(a4).rem_euclid(2) == 0 {
            cx.get(a0)
        } else {
            cx.get(a3)
        }
    });
    let c4 = scope.computed(move |cx| cx.get(c0) + cx.get(c1));
    let c5 = scope.computed(move |cx| {
        if cx.get(a5).rem_euclid(2) == 0 {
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
    let c7 = scope.computed(move |cx| (cx.get(c4) + cx.get(c5)).rem_euclid(7));
    let c8 = scope.computed(move |cx| cx.get(a0) * 3);
    let c9 = scope.computed(move |cx| cx.get(c8) + 7);
    let c10 = scope.computed(move |cx| {
        let sel = cx.get(a4);
        if sel.rem_euclid(3) == 0 {
            sel
        } else {
            sel + cx.get(a0) + cx.get(c9)
        }
    });
    let c11 = scope.computed(move |cx| {
        let v = cx.get(c9);
        if v.rem_euclid(2) == 0 {
            v
        } else {
            v + cx.get(c10)
        }
    });
    let computeds = [c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11];

    let mut subs: [Option<SyncSubSlot>; 12] = core::array::from_fn(|_| None);
    let sub_calls: [Arc<AtomicUsize>; 12] = core::array::from_fn(|_| Arc::new(AtomicUsize::new(0)));

    let verify = |step: usize,
                  committed: &[i64; 6],
                  layers: &[(SyncOptimisticLayer, Vec<OracleIntent>)],
                  subs: &[Option<SyncSubSlot>; 12],
                  trace_hash: &mut u64| {
        let intents_view: Vec<Vec<OracleIntent>> = layers
            .iter()
            .map(|(_, ints)| {
                ints.iter()
                    .map(|it| OracleIntent {
                        atom_idx: it.atom_idx,
                        kind: it.kind,
                    })
                    .collect()
            })
            .collect();
        let exp = oracle_computeds(committed, &intents_view);
        *trace_hash = mix_usize(*trace_hash, step);
        for (i, atom) in atoms.iter().enumerate() {
            let av = scope.get(*atom);
            assert_eq!(av, oracle_eff(committed, &intents_view, i));
            *trace_hash = mix_u64(*trace_hash, av);
        }
        for (i, comp) in computeds.iter().enumerate() {
            let cv = scope.get(*comp);
            assert_eq!(cv, exp[i]);
            if let Some(sub) = &subs[i] {
                assert_eq!(sub.last_seen.load(Ordering::SeqCst), exp[i]);
            }
            *trace_hash = mix_u64(*trace_hash, cv);
        }
        let mut cd = SyncDraft::with_base(&scope, DraftBase::Committed);
        for (i, atom) in atoms.iter().enumerate() {
            let comm_val = cd.get(*atom).unwrap();
            assert_eq!(comm_val, committed[i]);
            *trace_hash = mix_u64(*trace_hash, comm_val);
        }
        cd.discard();
        for c in &sub_calls {
            *trace_hash = mix_usize(*trace_hash, c.load(Ordering::SeqCst));
        }
    };

    for step in 0..spec.steps {
        let action = rng.next() % 12;
        if action <= 2 {
            let idx = (rng.next() as usize) % 6;
            let val = i64::from(rng.next() % 21) - 10;
            committed[idx] = val;
            scope.set(atoms[idx], val);
        } else if action <= 4 {
            let before: [usize; 12] = core::array::from_fn(|i| sub_calls[i].load(Ordering::SeqCst));
            let writes = 2 + ((rng.next() as usize) % 4);
            scope.batch(|| {
                for _ in 0..writes {
                    let idx = (rng.next() as usize) % 6;
                    let val = i64::from(rng.next() % 21) - 10;
                    committed[idx] = val;
                    scope.set(atoms[idx], val);
                }
            });
            for i in 0..12 {
                if subs[i].is_some() {
                    assert!(sub_calls[i].load(Ordering::SeqCst) - before[i] <= 1);
                }
            }
        } else if action <= 6 {
            let idx = (rng.next() as usize) % 12;
            if subs[idx].is_some() {
                subs[idx] = None;
            } else {
                let last_seen = Arc::new(AtomicI64::new(scope.get(computeds[idx])));
                let ls_c = Arc::clone(&last_seen);
                let sc_c = Arc::clone(&sub_calls[idx]);
                let sub = scope.subscribe(computeds[idx], move |v| {
                    ls_c.store(*v, Ordering::SeqCst);
                    sc_c.fetch_add(1, Ordering::SeqCst);
                });
                subs[idx] = Some(SyncSubSlot {
                    _sub: sub,
                    last_seen,
                });
            }
        } else if action == 7 && layers.len() < 4 {
            let mut layer = SyncOptimisticLayer::new(&scope);
            let mut intents = Vec::new();
            let n = 1 + ((rng.next() as usize) % 2);
            for _ in 0..n {
                let atom_idx = (rng.next() as usize) % 4;
                if (rng.next() & 1) == 0 {
                    let arg = i64::from(rng.next() % 7) - 3;
                    intents.push(OracleIntent {
                        atom_idx,
                        kind: IntentKind::Add(arg),
                    });
                    layer.update(atoms[atom_idx], move |v| v + arg);
                } else {
                    let arg = i64::from(rng.next() % 3) - 1;
                    intents.push(OracleIntent {
                        atom_idx,
                        kind: IntentKind::Mul(arg),
                    });
                    layer.update(atoms[atom_idx], move |v| v * arg);
                }
            }
            layers.push((layer, intents));
        } else if action == 8 && !layers.is_empty() {
            let pick = (rng.next() as usize) % layers.len();
            let (mut layer, _) = layers.remove(pick);
            layer.revert();
        } else if action == 9 && !layers.is_empty() {
            let pick = (rng.next() as usize) % layers.len();
            let (mut target, target_intents) = layers.remove(pick);
            let should_fail = rng.next().is_multiple_of(4);
            let mut updates = Vec::new();
            let mut seen = BTreeSet::new();
            for it in &target_intents {
                if seen.insert(it.atom_idx) {
                    updates.push((it.atom_idx, i64::from(rng.next() % 15) - 7));
                }
            }
            if should_fail {
                let res = target.settle_with(|staged| {
                    for &(idx, val) in &updates {
                        staged.set(atoms[idx], val)?;
                    }
                    Err(DraftError::Closed)
                });
                assert!(res.is_err());
            } else {
                target
                    .settle_with(|staged| {
                        for &(idx, val) in &updates {
                            staged.set(atoms[idx], val)?;
                        }
                        Ok(())
                    })
                    .unwrap();
                for &(idx, val) in &updates {
                    committed[idx] = val;
                }
            }
        } else {
            let base_mode = if (rng.next() & 1) == 0 {
                DraftBase::Committed
            } else {
                DraftBase::Effective
            };
            let read_idx = (rng.next() as usize) % 6;
            let write_idx = (rng.next() as usize) % 4;
            let next_val = i64::from(rng.next() % 21) - 10;
            let mut d = SyncDraft::with_base(&scope, base_mode);
            let got = d.get(atoms[read_idx]).unwrap();
            let intents_view: Vec<Vec<OracleIntent>> = layers
                .iter()
                .map(|(_, ints)| {
                    ints.iter()
                        .map(|it| OracleIntent {
                            atom_idx: it.atom_idx,
                            kind: it.kind,
                        })
                        .collect()
                })
                .collect();
            let exp_read = match base_mode {
                DraftBase::Committed => committed[read_idx],
                DraftBase::Effective => oracle_eff(&committed, &intents_view, read_idx),
            };
            assert_eq!(got, exp_read);
            d.set(atoms[write_idx], next_val).unwrap();
            let conflict = rng.next().is_multiple_of(4);
            let zeroed = layers.iter().any(|(_, ints)| {
                ints.iter()
                    .any(|it| it.atom_idx == read_idx && matches!(it.kind, IntentKind::Mul(0)))
            });
            if conflict && !(base_mode == DraftBase::Effective && zeroed) {
                let nv = committed[read_idx] + 1;
                committed[read_idx] = nv;
                scope.set(atoms[read_idx], nv);
                assert!(matches!(
                    d.commit_verified(),
                    Err(DraftError::StmConflict { .. })
                ));
            } else if rng.next().is_multiple_of(8) {
                d.discard();
            } else {
                d.commit_verified().unwrap();
                committed[write_idx] = next_val;
            }
        }
        verify(step, &committed, &layers, &subs, &mut trace_hash);
    }

    while let Some((mut layer, _)) = layers.pop() {
        layer.revert();
    }
    verify(spec.steps, &committed, &layers, &subs, &mut trace_hash);
    for slot in &mut subs {
        *slot = None;
    }
    verify(spec.steps + 1, &committed, &layers, &subs, &mut trace_hash);

    let got_atoms: Vec<i64> = atoms.iter().map(|a| scope.get(*a)).collect();
    let got_computeds: Vec<i64> = computeds.iter().map(|c| scope.get(*c)).collect();
    let total_notif: usize = sub_calls.iter().map(|c| c.load(Ordering::SeqCst)).sum();
    assert_eq!(got_atoms, spec.final_atoms);
    assert_eq!(got_computeds, spec.final_computeds);
    assert_eq!(committed.to_vec(), spec.final_committed);
    assert_eq!(total_notif, spec.total_notifications);
    assert_eq!(trace_hash, spec.trace_hash);
}
