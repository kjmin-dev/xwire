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
| **B1** Single R/W (`ns/op` [p95]) | **42.03** [45.23] | 48.35 [51.54] | 50.61 [52.96] | **1.15x** / **1.20x** |
| **B2a** 1k-field `set()` rot (`µs/op`) | **82.39** | 171.04 | 168.99 | **2.08x** / **2.05x** *(1 vs 1k evals)* |
| **B2b** 1k-field `setKey()` rot (`ns/op`) | **305.8** | 167,993 | 203,875 | **549x** / **667x** |
| **B2b-16** `setKey()` + `get()` 16:1 (`ns/op`) | **387.7** | 167,343 | 178,446 | **432x** / **460x** |
| **B2b-1** `setKey()` + `get()` 1:1 (`ns/op`) | **1,745.8** | 169,676 | 170,013 | **97.2x** / **97.4x** |
| **B2c-map** 1k `AtomMap` rot (`ns/op`) | **58.84** | 88.75 | 102.72 | **1.51x** / **1.75x** |
| **B2c-arr** 1k Decomposed Array (`ns/op`) | **28.40** | 66.86 | 89.34 | **2.35x** / **3.15x** |
| **B3a** Diamond-50 Propagate (`µs/op`) | 5.16 | **4.36** | 4.50 | 0.84x / 0.87x |
| **B3b** Diamond-50 Cutoff (`ns/op`) | 1,786.8 | 1,594.1 | **1,557.7** | 0.89x / 0.87x |
| **B3c** Unwatched + 50k Unrel (`ns/op`) | **24.62** *(0 leaks)* | 28.99 *(leaks)* | 44.87 *(leaks)* | **1.18x** / **1.82x** |
| **B4** Dynamic Dep Flip (`ns/op`) | **137.52** | 139.03 | 186.02 | **1.01x** / **1.35x** |
| **B5** 10k Sub Churn (`ns/op` [p95]) | **43.13** [58.7] | 102.25 [179.3] | 123.90 [372.7] | **2.37x** / **2.87x** *(3.1x–6.4x p95)* |
| **B6** Batch 1k Writes (`µs/batch`) | **14.06** | 31.69 | 41.38 | **2.25x** / **2.94x** |
| **B7** Optimistic Rebase (`µs/cycle`) | **0.317** | N/A | N/A | Unique capability *(3.15M cycles/s)* |
| **B8** SSR 500 Scopes (`ms`) | **1.962** | N/A | N/A | Unique capability *(3.92 µs/scope)* |
| **B9a** 50k Col Initial Build (`ms` / `KB`) | 9.46 ms / 2,112 KB | **2.01 ms / 394 KB** | 2.01 ms / 395 KB | Upfront index build tradeoff |
| **B9b** 50k Rand Row Update (`µs/upd`) | **0.448** | 2,123.8 | 2,022.9 | **4,736x** / **4,511x** |
| **B10** Popped-Frame Heap (`B/pair`) | **369.5** | 1,242.8 | 1,578.8 | **3.36x** / **4.27x** less RAM |

### 2.2 Bun 1.3.11 (JavaScriptCore / Safari Engine)

| Scenario | `@zwire/core` | `tanstack-atom` | `tanstack-store` | `@zwire/core` vs `tanstack-atom` / `Store` |
| :--- | ---: | ---: | ---: | :--- |
| **B1** Single R/W (`ns/op` [p95]) | **28.72** [28.85] | 54.03 [59.08] | 67.19 [85.17] | **1.88x** / **2.34x** |
| **B2a** 1k-field `set()` rot (`µs/op`) | **69.98** | 118.48 | 123.00 | **1.69x** / **1.76x** *(1 vs 1k evals)* |
| **B2b** 1k-field `setKey()` rot (`ns/op`) | **113.9** | 155,636 | 120,205 | **1,367x** / **1,056x** |
| **B2b-16** `setKey()` + `get()` 16:1 (`ns/op`) | **2,481.5** | 122,201 | 122,917 | **49.2x** / **49.5x** |
| **B2b-1** `setKey()` + `get()` 1:1 (`ns/op`) | **34,954** | 115,696 | 120,915 | **3.31x** / **3.46x** |
| **B2c-map** 1k `AtomMap` rot (`ns/op`) | **36.62** | 72.90 | 96.50 | **1.99x** / **2.64x** |
| **B2c-arr** 1k Decomposed Array (`ns/op`) | **18.88** | 58.47 | 77.20 | **3.10x** / **4.09x** |
| **B3a** Diamond-50 Propagate (`µs/op`) | **3.65** | 3.78 | 4.08 | **1.03x** / **1.12x** |
| **B3b** Diamond-50 Cutoff (`ns/op`) | **1,291.0** | 1,519.1 | 1,565.9 | **1.18x** / **1.21x** |
| **B3c** Unwatched + 50k Unrel (`ns/op`) | **17.66** *(0 leaks)* | 43.97 *(leaks)* | 65.81 *(leaks)* | **2.49x** / **3.73x** |
| **B4** Dynamic Dep Flip (`ns/op`) | **95.27** | 156.25 | 219.90 | **1.64x** / **2.31x** |
| **B5** 10k Sub Churn (`ns/op` [p95]) | **31.82** [113.6] | 111.08 [315.5] | 251.47 [623.3] | **3.49x** / **7.90x** *(2.8x–5.5x p95)* |
| **B6** Batch 1k Writes (`µs/batch`) | **10.86** | 21.63 | 40.57 | **1.99x** / **3.74x** |
| **B7** Optimistic Rebase (`µs/cycle`) | **0.248** | N/A | N/A | Unique capability *(4.03M cycles/s)* |
| **B8** SSR 500 Scopes (`ms`) | **2.249** | N/A | N/A | Unique capability *(4.50 µs/scope)* |
| **B9a** 50k Col Initial Build (`ms` / `KB`) | 7.61 ms / 4,467 KB | 1.82 ms / 394 KB | **1.81 ms / 395 KB** | Upfront index build tradeoff |
| **B9b** 50k Rand Row Update (`µs/upd`) | **0.214** | 1,831.7 | 1,899.2 | **8,576x** / **8,891x** |
| **B10** Popped-Frame Heap (`B/pair`) | **400** *(7 obj)* | 1,120 *(23 obj)* | 1,648 *(30 obj)* | **2.80x** / **4.12x** less RAM |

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
| `@zwire/core/store { createObjectStore }` | 16,253 | 5,695 | 5,920 | +1,947 | 2,099 delta |
| `@zwire/core/store { createDeepStore }` | 16,287 | 5,720 | 5,946 | +1,973 | 2,150 delta |
| `@zwire/core/optics` | 13,714 | 4,992 | 5,225 | +1,252 | 1,382 delta |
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

1. **Bundle Size Floor vs `@tanstack/store`:** `@zwire/core` (`3.80 KB` gz full / `3.69 KB` gz minimal) is larger than full `@tanstack/store` (`2.34 KB` gz) and minimal `{ createAtom, batch }` (`1.48 KB` gz). That overhead buys zero-global SSR scopes with `dispose()`, auto-tracking `effect()`, `WeakRef`-verified GC-safe unwatched computeds, cycle detection, zero-try exception-safe flush recovery, single-effect fast-path flushing, `undefined`-safe equality, nested duplicate-link prevention, TC39 `onWatched`/`onUnwatched` hooks with activation rollback, and 5 extension slots.
2. **V8 Deep Diamond Full Propagation (`B3a`):** `@zwire/core` sweeps JSC (`3.65 µs` vs `3.78–4.08 µs`), while on V8 `B3a` is `5.16 µs` vs `4.36–4.50 µs` (`+15–18%`) due to per-evaluation cycle-stamped edge dedup (`_m`) that fixes Gate 12 (where `@tanstack/store` fails with duplicate edges).
3. **50k Collection Initial Build (`B9a`):** Building the 2-level Chunked Sorted Block Index takes `~7.6–9.5 ms` and `~2.1–4.5 MB` vs `~1.8–2.0 ms` / `~0.4 MB` for a raw array, amortizing after just **3–4 single-row updates** (after which every update is `4,511x–8,891x` faster).
4. **JSC Dictionary Spread on 1:1 Whole-Object Snapshots (`B2b-1`):** Calling whole-object `store.get()` after every single `setKey()` on a 1,000-key dictionary object incurs JSC's `{ ...obj }` spread cost (`35.0 µs` vs `1.75 µs` on V8, though still `3.3x–3.5x` faster than TanStack). For hot per-field reads, prefer `createAtomMap` (`19–59 ns`) or field-level subscriptions (`subscribeField` / `field(k)`).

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
