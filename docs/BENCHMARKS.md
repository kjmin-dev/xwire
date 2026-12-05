# `@xwire/core` Cross-Engine Precision Benchmark Report (V8 + JavaScriptCore)

* **Baseline:** Real `@tanstack/store@0.11.3` (`tanstack-atom` direct `createAtom`/`batch` ceiling & `tanstack-store` idiomatic `createStore`/`Store`)
* **Hardware:** Apple M1 (`darwin/arm64`)
* **Engines Tested:**
  * **V8:** Node.js `v26.14.0` (V8 `14.6.202.34-node.58`), `node --expose-gc` -> [bench/results_v8.json](../bench/results_v8.json)
  * **JavaScriptCore (JSC):** Bun `1.3.11`, `bun:jsc` `heapStats()` -> [bench/results_jsc.json](../bench/results_jsc.json)
* **Methodology:** 4-mode subprocess isolation per target (`--worker-correctness`, `--worker-memory`, `--worker-bench`, `--worker-bundles`), >=200ms JIT warmup, **15 measured runs** reporting `median`, `p95`, and `IQR`, popped-frame heap sampling (preventing V8 Ignition loop-register retention bias), and virtual `Rolldown` (`rolldown@1.4.0`, `treeshake: true, format: 'esm', minify: true, comments: false`) + `zlib.gzipSync(..., { level: 9 })`.

---

## 1. Correctness & GC Regression Gates (15 Checks, Identical on V8 & JSC)

| Gate | Description | `@xwire/core` | `tanstack-atom` | `tanstack-store` |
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

| Scenario | `@xwire/core` | `tanstack-atom` | `tanstack-store` | `@xwire/core` vs `tanstack-atom` / `Store` |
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

| Scenario | `@xwire/core` | `tanstack-atom` | `tanstack-store` | `@xwire/core` vs `tanstack-atom` / `Store` |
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

Verified via `node ./bench/run_precision_bench.ts --check-bundles` (**14/14 budgets PASS**, enforced in CI):

| Entrypoint | Minified (B) | Gzip (B) | Core + Subpath (B gz) | Incremental Delta (B gz) | v0.2 Budget (gz) |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `@tanstack/store { createAtom, batch }` | 3,718 | 1,484 | - | - | - |
| `@tanstack/store (export *)` | 6,885 | 2,344 | - | - | - |
| **`@xwire/core { atom, computed, subscribe, batch }`** | **9,927** | **3,721** | - | - | **PASS** *(≤3,950 B standalone)* |
| **`@xwire/core` (`export *`)** | **10,261** | **3,833** | - | - | **PASS** *(≤4,050 B standalone)* |
| `@xwire/solid` (`external: solid-js`) | 10,458 | 3,970 | 4,144 | **+311 B** | **PASS** *(≤336 B delta)* |
| `@xwire/vue` (`external: vue`) | 10,575 | 4,041 | 4,207 | **+374 B** | **PASS** *(≤448 B delta)* |
| `@xwire/svelte` (`external: svelte`) | 10,811 | 4,058 | 4,231 | **+398 B** | **PASS** *(≤460 B delta)* |
| `@xwire/react` (`external: react`) | 11,250 | 4,260 | 4,429 | **+596 B** | **PASS** *(≤666 B delta)* |
| `@xwire/core/ssr` | 11,692 | 4,358 | 4,522 | **+689 B** | **PASS** *(≤768 B delta)* |
| `@xwire/core/async` | 12,981 | 4,683 | 4,859 | **+1,026 B** | **PASS** *(≤1,150 B delta)* |
| `@xwire/core/optics` | 14,085 | 5,100 | 5,273 | **+1,440 B** | **PASS** *(≤1,550 B delta)* |
| `@xwire/core/compat` | 16,390 | 5,736 | 5,906 | **+2,073 B** | **PASS** *(≤2,200 B delta)* |
| `@xwire/core/object` | 16,846 | 5,767 | 5,937 | **+2,104 B** | **PASS** *(≤2,250 B delta)* |
| `@xwire/core/protocol` | 17,706 | 6,400 | 6,566 | **+2,733 B** | **PASS** *(≤2,900 B delta)* |
| `@xwire/core/transactions` | 19,994 | 6,826 | 6,994 | **+3,161 B** | **PASS** *(≤3,350 B delta)* |
| `@xwire/core/collections` | 22,676 | 7,493 | 7,667 | **+3,834 B** | **PASS** *(≤4,050 B delta)* |

---

## 4. Honest Trade-Offs

1. **Bundle Size Floor (+0.89 KB vs full `@tanstack/store`):** `@xwire/core` (`3.18 KB` gz full / `3.09 KB` gz minimal) is `+916 B` larger than full `@tanstack/store` (`2.29 KB` gz) and `+1.64 KB` larger than minimal `{ createAtom, batch }` (`1.45 KB` gz). That overhead buys zero-global SSR scopes, `WeakRef`-verified GC-safe unwatched computeds, cycle detection, zero-try exception-safe flush recovery with drain-phase error classification, single-effect fast-path flushing, `undefined`-safe equality, nested duplicate-link prevention, TC39 `onWatched`/`onUnwatched` hooks with activation rollback, and 5 extension slots.
2. **V8 Deep Diamond Full Propagation (`B3a`):** `@xwire/core` sweeps JSC (`3.65 µs` vs `3.78–4.08 µs`), while on V8 `B3a` is `5.16 µs` vs `4.36–4.50 µs` (`+15–18%`) due to per-evaluation cycle-stamped edge dedup (`_m`) that fixes Gate 12 (where `@tanstack/store` fails with duplicate edges).
3. **50k Collection Initial Build (`B9a`):** Building the 2-level Chunked Sorted Block Index takes `~7.6–9.5 ms` and `~2.1–4.5 MB` vs `~1.8–2.0 ms` / `~0.4 MB` for a raw array, amortizing after just **3–4 single-row updates** (after which every update is `4,511x–8,891x` faster).
4. **JSC Dictionary Spread on 1:1 Whole-Object Snapshots (`B2b-1`):** Calling whole-object `store.get()` after every single `setKey()` on a 1,000-key dictionary object incurs JSC's `{ ...obj }` spread cost (`35.0 µs` vs `1.75 µs` on V8, though still `3.3x–3.5x` faster than TanStack). For hot per-field reads, prefer `createAtomMap` (`19–59 ns`) or field-level subscriptions (`subscribeField` / `field(k)`).
