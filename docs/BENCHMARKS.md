# `@zwire/core` Cross-Engine Precision Benchmark Report (V8 + JavaScriptCore)

* **Baseline:** Real `@tanstack/store@0.11.3` (`tanstack-atom` direct `createAtom`/`batch` ceiling & `tanstack-store` idiomatic `createStore`/`Store`)
* **Hardware:** Apple M1 (`darwin/arm64`)
* **Engines Tested:**
  * **V8:** Node.js `v26.14.0` (V8 `14.6.202.34-node.58`), `node --expose-gc` -> [ts/bench/results_v8.json](../ts/bench/results_v8.json)
  * **JavaScriptCore (JSC):** Bun `1.3.11`, `bun:jsc` `heapStats()` -> [ts/bench/results_jsc.json](../ts/bench/results_jsc.json)
* **Methodology:** 4-mode subprocess isolation per target (`--worker-correctness`, `--worker-memory`, `--worker-bench`, `--worker-bundles`), >=200ms JIT warmup, **15 measured runs** reporting `median`, `p95`, and `IQR`, popped-frame heap sampling (preventing V8 Ignition loop-register retention bias), and virtual `Rolldown` (`rolldown@1.4.0`, `treeshake: true, format: 'esm', minify: true, comments: false`) + `zlib.gzipSync(..., { level: 9 })`.

---

## 1. Correctness & GC Regression Gates (15 Checks, Identical on V8 & JSC)

| Gate | Description | `@zwire/core` | `tanstack-atom` | `tanstack-store` |
| :--- | :--- | :---: | :---: | :---: |
| G1 | Basic & Diamond Glitch-Free | **PASS** | PASS | PASS |
| G2 | Multi-level Early Cutoff | **PASS** | PASS | PASS |
| G3 | Dynamic Dependency Switching | **PASS** | PASS | PASS |
| G4 | `atom.set(undefined)` Safety | **PASS** | **FAIL** *(ignored)* | **FAIL** *(ignored)* |
| G5 | Flush Exception Queue Recovery | **PASS** | **FAIL** *(poisoned)* | **FAIL** *(poisoned)* |
| G6 | SSR Multi-Scope Isolation | **PASS** | **FAIL** *(global leak)* | **FAIL** *(global leak)* |
| G7 | ObjectStore 100-Field Fan-out | **PASS** *(1 eval)* | PASS *(100 evals)* | PASS *(100 evals)* |
| G8 | Optimistic Rebase + STM Verify | **PASS** | N/A | N/A |
| G9 | 5,000-Row Collection Accuracy | **PASS** | PASS | PASS |
| G10 | 3-Hop Computed Unsub GC (`WeakRef`) | **PASS** | PASS | PASS |
| G11 | Unwatched Computed GC (`WeakRef`) | **PASS** *(0 leaked subs)* | **FAIL** *(0/64, 65 leaks)* | **FAIL** *(0/64, 65 leaks)* |
| G12 | Nested `C1->a->C2(a)->a` Edge Dedup | **PASS** *(2 / 21 links)* | **FAIL** *(3 / 40 links)* | **FAIL** *(3 / 40 links)* |
| G13 | ObjectStore `setKey()`+`get()` Immutability | **PASS** | PASS | PASS |
| G14 | Optics `subscribe(focus(...))` | **PASS** | N/A | N/A |
| G15 | Sparse 5/1,000 Lazy Key Allocation | **PASS** *(<= 5 atoms)* | N/A | N/A |

---

## 2. Full Performance & Memory Matrix (15-Run Medians, Lower = Better)

### 2.1 Node.js v26.14.0 (V8)

| Scenario | `@zwire/core` | `tanstack-atom` | `tanstack-store` | `@zwire/core` vs `tanstack-atom` / `Store` |
| :--- | ---: | ---: | ---: | :--- |
| **B1** Single R/W (`ns/op` [p95]) | 48.76 [50.88] | **48.18** [51.59] | 50.24 [50.47] | 0.99x / **1.03x** |
| **B2a** 1k-field `set()` rot (`µs/op`) | **88.23** | 175.17 | 187.13 | **1.99x** / **2.12x** *(1 vs 1k evals)* |
| **B2b** 1k-field `setKey()` rot (`ns/op`) | **597.3** | 172,078 | 170,544 | **288x** / **286x** |
| **B2b-16** `setKey()` + `get()` 16:1 (`ns/op`) | **709.1** | 172,517 | 167,305 | **243x** / **236x** |
| **B2b-1** `setKey()` + `get()` 1:1 (`ns/op`) | **2,082.9** | 164,992 | 181,104 | **79.2x** / **86.9x** |
| **B2c-map** 1k `AtomMap` rot (`ns/op`) | **60.82** | 89.39 | 105.93 | **1.47x** / **1.74x** |
| **B2c-arr** 1k Decomposed Array (`ns/op`) | **30.35** | 76.30 | 80.99 | **2.51x** / **2.67x** |
| **B3a** Diamond-50 Propagate (`µs/op`) | 5.02 | **4.41** | 4.89 | 0.88x / 0.97x |
| **B3b** Diamond-50 Cutoff (`ns/op`) | 1,799.4 | **1,596.4** | 1,620.3 | 0.89x / 0.90x |
| **B3c** Unwatched + 50k Unrel (`ns/op`) | **22.81** *(0 leaks)* | 33.65 *(leaks)* | 42.14 *(leaks)* | **1.48x** / **1.85x** |
| **B4** Dynamic Dep Flip (`ns/op`) | **143.57** | 151.52 | 187.15 | **1.06x** / **1.30x** |
| **B5** 10k Sub Churn (`ns/op` [p95]) | **49.60** [61.6] | 102.50 [274.6] | 139.64 [647.0] | **2.07x** / **2.82x** *(4.5x–10.5x p95)* |
| **B6** Batch 1k Writes (`µs/batch`) | **14.93** | 31.56 | 41.69 | **2.11x** / **2.79x** |
| **B7** Optimistic Rebase (`µs/cycle`) | **0.391** | N/A | N/A | Unique capability *(2.56M cycles/s)* |
| **B8** SSR 500 Scopes (`ms`) | **1.974** | N/A | N/A | Unique capability *(3.95 µs/scope)* |
| **B9a** 50k Col Initial Build (`ms` / `KB`) | 10.81 ms / 2,117 KB | **3.23 ms / 394 KB** | 3.32 ms / 395 KB | Upfront index build tradeoff |
| **B9b** 50k Rand Row Update (`µs/upd`) | **0.499** | 2,110.9 | 2,502.9 | **4,230x** / **5,016x** |
| **B10** Popped-Frame Heap (`B/pair`) | **384.7** | 1,242.0 | 1,578.3 | **3.23x** / **4.10x** less RAM |

### 2.2 Bun 1.3.11 (JavaScriptCore / Safari Engine)

| Scenario | `@zwire/core` | `tanstack-atom` | `tanstack-store` | `@zwire/core` vs `tanstack-atom` / `Store` |
| :--- | ---: | ---: | ---: | :--- |
| **B1** Single R/W (`ns/op` [p95]) | **27.04** [28.40] | 48.24 [51.53] | 65.38 [78.21] | **1.78x** / **2.42x** |
| **B2a** 1k-field `set()` rot (`µs/op`) | **72.12** | 125.66 | 122.55 | **1.74x** / **1.70x** *(1 vs 1k evals)* |
| **B2b** 1k-field `setKey()` rot (`ns/op`) | **156.7** | 115,720 | 122,014 | **738x** / **779x** |
| **B2b-16** `setKey()` + `get()` 16:1 (`ns/op`) | **2,437.7** | 120,332 | 129,732 | **49.4x** / **53.2x** |
| **B2b-1** `setKey()` + `get()` 1:1 (`ns/op`) | **35,872** | 115,303 | 122,285 | **3.21x** / **3.41x** |
| **B2c-map** 1k `AtomMap` rot (`ns/op`) | **37.68** | 75.07 | 96.08 | **1.99x** / **2.55x** |
| **B2c-arr** 1k Decomposed Array (`ns/op`) | **20.12** | 53.61 | 75.76 | **2.66x** / **3.77x** |
| **B3a** Diamond-50 Propagate (`µs/op`) | **3.68** | 3.77 | 4.33 | **1.03x** / **1.18x** |
| **B3b** Diamond-50 Cutoff (`ns/op`) | **1,324.6** | 1,583.6 | 1,586.0 | **1.20x** / **1.20x** |
| **B3c** Unwatched + 50k Unrel (`ns/op`) | **18.78** *(0 leaks)* | 45.04 *(leaks)* | 68.50 *(leaks)* | **2.40x** / **3.65x** |
| **B4** Dynamic Dep Flip (`ns/op`) | **97.32** | 159.05 | 216.23 | **1.63x** / **2.22x** |
| **B5** 10k Sub Churn (`ns/op` [p95]) | **41.69** [94.4] | 87.01 [492.5] | 312.19 [522.5] | **2.09x** / **7.49x** *(5.2x–5.5x p95)* |
| **B6** Batch 1k Writes (`µs/batch`) | **10.75** | 23.10 | 39.09 | **2.15x** / **3.64x** |
| **B7** Optimistic Rebase (`µs/cycle`) | **0.320** | N/A | N/A | Unique capability *(3.13M cycles/s)* |
| **B8** SSR 500 Scopes (`ms`) | **2.001** | N/A | N/A | Unique capability *(4.00 µs/scope)* |
| **B9a** 50k Col Initial Build (`ms` / `KB`) | 8.34 ms / 4,471 KB | 1.95 ms / 394 KB | **1.82 ms / 395 KB** | Upfront index build tradeoff |
| **B9b** 50k Rand Row Update (`µs/upd`) | **0.298** | 1,852.2 | 1,882.4 | **6,215x** / **6,317x** |
| **B10** Popped-Frame Heap (`B/pair`) | **416** *(7 obj)* | 1,120 *(23 obj)* | 1,648 *(30 obj)* | **2.69x** / **3.96x** less RAM |

---

## 3. Tree-Shaken Bundle Matrix (`Rolldown --minify` + `gzip` Level 9)

Run `node ./bench/run_precision_bench.ts --check-bundles` or the same command with Bun from `ts/`. Both runtimes enforce the following gzip budgets. The named collection probe covers the original factory. The full collection probe includes range queries and transactional edits.

| Entrypoint | Minified (B) | Gzip (B) | Core + subpath (B gz) | Delta (B gz) | Budget (B gz) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `@tanstack/store { createAtom, batch }` | 3,718 | 1,484 | — | — | — |
| `@tanstack/store { createStore, createAtom, batch }` | 4,270 | 1,631 | — | — | — |
| `@tanstack/store (export *)` | 6,885 | 2,344 | — | — | — |
| `@zwire/core { atom, computed, subscribe, batch }` | 10,152 | 3,807 | — | — | 3,950 standalone |
| `@zwire/core (export *)` | 10,646 | 3,973 | — | — | 4,050 standalone |
| `@zwire/core/tx` | 19,570 | 6,865 | 7,095 | +3,122 | 3,123 delta |
| `@zwire/core/collections { createCollection }` | 17,509 | 6,248 | 6,480 | +2,507 | 2,509 delta |
| `@zwire/core/collections (export *)` | 19,436 | 6,817 | 7,048 | +3,075 | 3,200 delta |
| `@zwire/core/protocol { hydratable, dehydrate, hydrate }` | 11,941 | 4,450 | 4,680 | +707 | 768 delta |
| `@zwire/core/protocol (export *)` | 17,190 | 6,385 | 6,589 | +2,616 | 2,662 delta |
| `@zwire/core/store { createObjectStore }` | 16,466 | 5,873 | 6,100 | +2,127 | 2,140 delta |
| `@zwire/core/store { createDeepStore }` | 16,765 | 5,832 | 6,060 | +2,087 | 2,150 delta |
| `@zwire/core/optics` | 14,025 | 5,116 | 5,347 | +1,374 | 1,382 delta |
| `@zwire/react` | 11,654 | 4,403 | 4,635 | +662 | 666 delta |
| `@zwire/vue` | 10,902 | 4,176 | 4,414 | +441 | 448 delta |
| `@zwire/solid` | 10,665 | 4,049 | 4,279 | +306 | 336 delta |
| `@zwire/svelte` | 11,169 | 4,194 | 4,421 | +448 | 460 delta |
| `@zwire/react/hooks` | 10,675 | 4,073 | 4,300 | +327 | 355 delta |
| `@zwire/vue/hooks` | 10,836 | 4,138 | 4,366 | +393 | 425 delta |
| `@zwire/solid/hooks` | 10,706 | 4,058 | 4,288 | +315 | 345 delta |
| `@zwire/svelte/hooks` | 10,806 | 4,105 | 4,331 | +358 | 395 delta |

---

## 4. Honest Trade-Offs

1. **Bundle Size Floor vs `@tanstack/store`:** `@zwire/core` (`3.88 KB` gz full / `3.72 KB` gz minimal) is larger than full `@tanstack/store` (`2.29 KB` gz) and minimal `{ createAtom, batch }` (`1.45 KB` gz). That overhead buys zero-global SSR scopes with `dispose()`, auto-tracking `effect()`, `WeakRef`-verified GC-safe unwatched computeds, cycle detection, zero-try exception-safe flush recovery, single-effect fast-path flushing, `undefined`-safe equality, nested duplicate-link prevention, TC39 `onWatched`/`onUnwatched` hooks with activation rollback, and 5 extension slots.
2. **V8 Deep Diamond Full Propagation (`B3a`):** `@zwire/core` sweeps JSC (`3.68 µs` vs `3.77–4.33 µs`), while on V8 `B3a` is `5.02 µs` vs `4.41–4.89 µs` (`+3–14%`) due to per-evaluation cycle-stamped edge dedup (`_m`) that fixes Gate 12 (where `@tanstack/store` fails with duplicate edges).
3. **50k Collection Initial Build (`B9a`):** Building the 2-level Chunked Sorted Block Index takes `~8.3–10.8 ms` and `~2.1–4.5 MB` vs `~1.8–3.3 ms` / `~0.4 MB` for a raw array, amortizing after **4 single-row updates** (after which every update is `4,230x–6,317x` faster).
4. **JSC Dictionary Spread on 1:1 Whole-Object Snapshots (`B2b-1`):** Calling whole-object `store.get()` after every single `setKey()` on a 1,000-key dictionary object incurs JSC's `{ ...obj }` spread cost (`35.9 µs` vs `2.08 µs` on V8, though still `3.2x–3.4x` faster than TanStack). For hot per-field reads, prefer `createAtomMap` (`20–61 ns`) or field-level subscriptions (`subscribeField` / `field(k)`).

### Repricing large collections

Run `cargo bench -p zwire-collections --bench collection_churn` from `rust/`.
The benchmark loads 100,000 and 1,000,000 unique rows, applies 200,000 deterministic rank
changes per sample, and verifies that both indexes produce the same eight leaders. It excludes
initial construction and reports five timings in milliseconds. On an Apple Silicon development
machine, median chunk-index times were 94 ms and 295 ms. A `BTreeMap<Id, Rank>` paired with a
`BTreeSet<(Rank, Id)>` took 61 ms and 163 ms. The ordered tuple projection is a candidate for
large Rust workloads with an immutable `Ord` rank key. The public collection retains its block
index for runtime comparators, non-cloneable payloads, window scans and watched Top-K pruning.
The benchmark measures rank changes with no watched queries.
