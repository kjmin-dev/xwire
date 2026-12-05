# `@xwire/core` Cross-Engine Precision Benchmark Report (V8 + JavaScriptCore)

* **Baseline:** Real `@tanstack/store@0.11.3` (`tanstack-atom` direct `createAtom`/`batch` ceiling & `tanstack-store` idiomatic `createStore`/`Store`)
* **Hardware:** Apple M1 (`darwin/arm64`)
* **Engines Tested:**
  * **V8:** Node.js `v26.14.0` (V8 `14.6.202.34-node.58`), `node --expose-gc` -> [bench/results_v8.json](../bench/results_v8.json)
  * **JavaScriptCore (JSC):** Bun `1.3.11`, `bun:jsc` `heapStats()` -> [bench/results_jsc.json](../bench/results_jsc.json)
* **Methodology:** 4-mode subprocess isolation per target (`--worker-correctness`, `--worker-memory`, `--worker-bench`, `--worker-bundles`), >=200ms JIT warmup, **15 measured runs** reporting `median`, `p95`, and `IQR`, popped-frame heap sampling (preventing V8 Ignition loop-register retention bias), and virtual `esbuild` (`bundle: true, minify: true, treeShaking: true, format: 'esm'`) + `zlib.gzipSync(..., { level: 9 })`.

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
| **B1** Single R/W (`ns/op` [p95]) | **45.98** [47.64] | 48.38 [50.60] | 48.24 [76.77] | **1.05x** / **1.05x** |
| **B2a** 1k-field `set()` rot (`µs/op`) | 271.36 | **166.51** | 187.78 | 0.61x / 0.69x *(1 vs 1k evals)* |
| **B2b** 1k-field `setKey()` rot (`ns/op`) | **387.2** | 189,214 | 174,603 | **489x** / **451x** |
| **B2b-16** `setKey()` + `get()` 16:1 (`ns/op`) | **519.5** | 171,124 | 175,866 | **329x** / **339x** |
| **B2b-1** `setKey()` + `get()` 1:1 (`ns/op`) | **1,685.8** | 166,836 | 174,442 | **99.0x** / **103x** |
| **B2c-map** 1k `AtomMap` rot (`ns/op`) | **58.37** | 95.42 | 113.23 | **1.63x** / **1.94x** |
| **B2c-arr** 1k Decomposed Array (`ns/op`) | **24.59** | 75.11 | 90.93 | **3.05x** / **3.70x** |
| **B3a** Diamond-50 Propagate (`µs/op`) | 5.16 | **4.38** | 4.94 | 0.85x / 0.96x |
| **B3b** Diamond-50 Cutoff (`ns/op`) | 1,734.5 | 1,713.3 | **1,655.3** | 0.99x / 0.95x |
| **B3c** Unwatched + 50k Unrel (`ns/op`) | **30.46** *(0 leaks)* | 36.37 *(leaks)* | 45.24 *(leaks)* | **1.19x** / **1.49x** |
| **B4** Dynamic Dep Flip (`ns/op`) | **134.74** | 151.60 | 196.56 | **1.13x** / **1.46x** |
| **B5** 10k Sub Churn (`ns/op` [p95]) | **43.83** [59.3] | 112.32 [270.2] | 134.80 [443.4] | **2.56x** / **3.08x** *(4.6x–7.5x p95)* |
| **B6** Batch 1k Writes (`µs/batch`) | **13.80** | 36.79 | 41.44 | **2.67x** / **3.00x** |
| **B7** Optimistic Rebase (`µs/cycle`) | **0.577** | N/A | N/A | Unique capability |
| **B8** SSR 500 Scopes (`ms`) | **2.026** | N/A | N/A | Unique capability |
| **B9a** 50k Col Initial Build (`ms` / `KB`) | 10.20 ms / 2,115 KB | 2.08 ms / 394 KB | **1.99 ms / 395 KB** | Upfront index build tradeoff |
| **B9b** 50k Rand Row Update (`µs/upd`) | **0.509** | 2,403.9 | 2,137.8 | **4,722x** / **4,199x** |
| **B10** Popped-Frame Heap (`B/pair`) | **368.9** | 1,241.5 | 1,579.1 | **3.37x** / **4.28x** less RAM |

### 2.2 Bun 1.3.11 (JavaScriptCore / Safari Engine)

| Scenario | `@xwire/core` | `tanstack-atom` | `tanstack-store` | `@xwire/core` vs `tanstack-atom` / `Store` |
| :--- | ---: | ---: | ---: | :--- |
| **B1** Single R/W (`ns/op` [p95]) | **33.15** [33.22] | 51.61 [53.55] | 69.70 [71.61] | **1.56x** / **2.10x** |
| **B2a** 1k-field `set()` rot (`µs/op`) | **101.74** | 120.31 | 121.25 | **1.18x** / **1.19x** |
| **B2b** 1k-field `setKey()` rot (`ns/op`) | **126.7** | 118,233 | 121,730 | **933x** / **961x** |
| **B2b-16** `setKey()` + `get()` 16:1 (`ns/op`) | **2,451.5** | 121,059 | 115,906 | **49.4x** / **47.3x** |
| **B2b-1** `setKey()` + `get()` 1:1 (`ns/op`) | **35,914** | 120,674 | 121,314 | **3.36x** / **3.38x** |
| **B2c-map** 1k `AtomMap` rot (`ns/op`) | **39.23** | 72.25 | 92.21 | **1.84x** / **2.35x** |
| **B2c-arr** 1k Decomposed Array (`ns/op`) | **22.98** | 54.99 | 73.50 | **2.39x** / **3.20x** |
| **B3a** Diamond-50 Propagate (`µs/op`) | **3.82** | 3.95 | 3.99 | **1.03x** / **1.04x** |
| **B3b** Diamond-50 Cutoff (`ns/op`) | **1,373.7** | 1,523.4 | 1,510.6 | **1.11x** / **1.10x** |
| **B3c** Unwatched + 50k Unrel (`ns/op`) | **18.72** *(0 leaks)* | 45.95 *(leaks)* | 64.47 *(leaks)* | **2.45x** / **3.44x** |
| **B4** Dynamic Dep Flip (`ns/op`) | **105.64** | 158.58 | 196.53 | **1.50x** / **1.86x** |
| **B5** 10k Sub Churn (`ns/op` [p95]) | **31.65** [164.3] | 75.38 [290.4] | 270.35 [459.4] | **2.38x** / **8.54x** |
| **B6** Batch 1k Writes (`µs/batch`) | **11.56** | 21.83 | 37.86 | **1.89x** / **3.28x** |
| **B7** Optimistic Rebase (`µs/cycle`) | **0.540** | N/A | N/A | Unique capability |
| **B8** SSR 500 Scopes (`ms`) | **1.915** | N/A | N/A | Unique capability |
| **B9a** 50k Col Initial Build (`ms` / `KB`) | 9.12 ms / 4,467 KB | **1.81 ms / 394 KB** | 1.83 ms / 395 KB | Upfront index build tradeoff |
| **B9b** 50k Rand Row Update (`µs/upd`) | **0.208** | 1,842.2 | 1,818.1 | **8,848x** / **8,733x** |
| **B10** Popped-Frame Heap (`B/pair`) | **400** *(7 obj)* | 1,120 *(23 obj)* | 1,648 *(30 obj)* | **2.80x** / **4.12x** less RAM |

---

## 3. Tree-Shaken Bundle Matrix (`esbuild --minify` + `gzip` Level 9)

| Entrypoint | Minified (B) | Gzip (B) | Core + Subpath (B gz) | Incremental Delta (B gz) |
| :--- | ---: | ---: | ---: | ---: |
| `@tanstack/store { createAtom, batch }` | 3,716 | 1,528 | - | - |
| `@tanstack/store (export *)` | 6,907 | 2,402 | - | - |
| **`@xwire/core { atom, computed, subscribe, batch }`** | **7,803** | **2,997** | - | - |
| **`@xwire/core` (`export *`)** | **8,077** | **3,079** | - | - |
| `@xwire/core/ssr` | 8,843 | 3,423 | 3,568 | **+489 B** |
| `@xwire/core/react` (`external: react`) | 9,086 | 3,538 | 3,679 | **+600 B** |
| `@xwire/core/optics` | 11,109 | 4,141 | 4,289 | **+1,210 B** |
| `@xwire/core/object` | 12,249 | 4,417 | 4,554 | **+1,475 B** |
| `@xwire/core/protocol` | 12,396 | 4,562 | 4,707 | **+1,628 B** |
| `@xwire/core/compat` | 13,241 | 4,771 | 4,911 | **+1,832 B** |
| `@xwire/core/collections` | 14,858 | 5,225 | 5,369 | **+2,290 B** |
| `@xwire/core/transactions` | 15,208 | 5,432 | 5,575 | **+2,496 B** |

---

## 4. Honest Trade-Offs

1. **Bundle Size Floor (+0.66 KB vs full `@tanstack/store`):** `@xwire/core` (`3.01 KB` gz full / `2.93 KB` gz minimal) is `+677 B` larger than full `@tanstack/store` (`2.35 KB` gz) and `+1.43 KB` larger than minimal `{ createAtom, batch }` (`1.49 KB` gz). That overhead buys zero-global SSR scopes, `WeakRef`-verified GC-safe unwatched computeds, cycle detection, zero-try exception-safe flush recovery with drain-phase error classification, `undefined`-safe equality, nested duplicate-link prevention, TC39 `onWatched`/`onUnwatched` hooks, and 5 extension slots.
2. **V8 Deep Diamond Full Propagation (`B3a`):** `@xwire/core` sweeps JSC (`3.82 µs` vs `3.95–3.99 µs`), while on V8 `B3a` is `5.16 µs` vs `4.38–4.94 µs` (`+4–18%`) due to per-evaluation cycle-stamped edge dedup (`_m`) that fixes Gate 12 (where `@tanstack/store` fails with duplicate edges).
3. **50k Collection Initial Build (`B9a`):** Building the 2-level Chunked Sorted Block Index takes `~9.1–10.2 ms` and `~2.1–4.5 MB` vs `~1.8–2.1 ms` / `~0.4 MB` for a raw array, amortizing after just **4–5 single-row updates** (after which every update is `4,199x–8,848x` faster).
4. **Full-Object Replacement (`B2a`) & JSC Dictionary Spread (`B2b-1`):**
   - On V8, wholesale 1,000-field `ObjectStore.set()` replacement (`B2a`, `271.36 µs`, evaluating only 1 selector vs 1,000 in TanStack) reflects per-key `Object.hasOwn()` key-presence diffing for `in` / `getOwnPropertyDescriptor` trap correctness. For hot 1,000-field updates, prefer `setKey()` (`127–387 ns`, `451x–961x` faster) or `createAtomMap` (`23–58 ns`).
   - Calling whole-object `store.get()` after every single `setKey()` on a 1,000-key dictionary object incurs JSC's `{ ...obj }` spread cost (`35.9 µs` vs `1.69 µs` on V8). Prefer `createAtomMap` or field-level subscriptions (`subscribeField` / `field(k)`).
