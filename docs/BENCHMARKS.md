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
| **B1** Single R/W (`ns/op` [p95]) | **42.98** [43.69] | 47.29 [48.92] | 47.22 [47.75] | **1.10x** / **1.10x** |
| **B2a** 1k-field `set()` rot (`µs/op`) | **80.92** | 166.19 | 183.40 | **2.05x** / **2.27x** |
| **B2b** 1k-field `setKey()` rot (`ns/op`) | **303.1** | 173,114 | 175,355 | **571x** / **579x** |
| **B2b-16** `setKey()` + `get()` 16:1 (`ns/op`) | **378.3** | 182,000 | 174,878 | **481x** / **462x** |
| **B2b-1** `setKey()` + `get()` 1:1 (`ns/op`) | **1,646.8** | 184,742 | 181,221 | **112x** / **110x** |
| **B2c-map** 1k `AtomMap` rot (`ns/op`) | **58.89** | 91.89 | 106.25 | **1.56x** / **1.80x** |
| **B2c-arr** 1k Decomposed Array (`ns/op`) | **27.27** | 76.67 | 78.30 | **2.81x** / **2.87x** |
| **B3a** Diamond-50 Propagate (`µs/op`) | 5.27 | **4.34** | 4.48 | 0.82x / 0.85x |
| **B3b** Diamond-50 Cutoff (`ns/op`) | 1,838.4 | 1,879.6 | **1,565.0** | **1.02x** / 0.85x |
| **B3c** Unwatched + 50k Unrel (`ns/op`) | **19.77** *(0 leaks)* | 29.05 *(leaks)* | 48.20 *(leaks)* | **1.47x** / **2.44x** |
| **B4** Dynamic Dep Flip (`ns/op`) | **138.98** | 142.01 | 185.00 | **1.02x** / **1.33x** |
| **B5** 10k Sub Churn (`ns/op` [p95]) | **42.10** [62.1] | 101.93 [280.2] | 166.32 [563.7] | **2.42x** / **3.95x** *(4.5x–9.1x p95)* |
| **B6** Batch 1k Writes (`µs/batch`) | **14.64** | 35.02 | 42.96 | **2.39x** / **2.93x** |
| **B7** Optimistic Rebase (`µs/cycle`) | **0.433** | N/A | N/A | Unique capability |
| **B8** SSR 500 Scopes (`ms`) | **2.072** | N/A | N/A | Unique capability |
| **B9a** 50k Col Initial Build (`ms` / `KB`) | 9.55 ms / 2,115 KB | **2.08 ms / 396 KB** | **2.09 ms / 395 KB** | Upfront index build tradeoff |
| **B9b** 50k Rand Row Update (`µs/upd`) | **0.439** | 2,019.4 | 2,011.1 | **4,600x** / **4,581x** |
| **B10** Popped-Frame Heap (`B/pair`) | **369.8** | 1,241.1 | 1,578.6 | **3.36x** / **4.27x** less RAM |

### 2.2 Bun 1.3.11 (JavaScriptCore / Safari Engine)

| Scenario | `@xwire/core` | `tanstack-atom` | `tanstack-store` | `@xwire/core` vs `tanstack-atom` / `Store` |
| :--- | ---: | ---: | ---: | :--- |
| **B1** Single R/W (`ns/op` [p95]) | **32.99** [33.23] | 47.62 [61.66] | 63.24 [63.94] | **1.44x** / **1.92x** |
| **B2a** 1k-field `set()` rot (`µs/op`) | **73.43** | 117.30 | 122.86 | **1.60x** / **1.67x** |
| **B2b** 1k-field `setKey()` rot (`ns/op`) | **114.4** | 119,253 | 116,125 | **1,042x** / **1,015x** |
| **B2b-16** `setKey()` + `get()` 16:1 (`ns/op`) | **2,385** | 121,415 | 124,039 | **50.9x** / **52.0x** |
| **B2b-1** `setKey()` + `get()` 1:1 (`ns/op`) | **35,324** | 116,470 | 119,848 | **3.30x** / **3.39x** |
| **B2c-map** 1k `AtomMap` rot (`ns/op`) | **39.55** | 69.90 | 92.22 | **1.77x** / **2.33x** |
| **B2c-arr** 1k Decomposed Array (`ns/op`) | **23.75** | 53.19 | 74.11 | **2.24x** / **3.12x** |
| **B3a** Diamond-50 Propagate (`µs/op`) | **3.64** | 3.82 | 3.99 | **1.05x** / **1.10x** |
| **B3b** Diamond-50 Cutoff (`ns/op`) | **1,357.3** | 1,499.3 | 1,521.3 | **1.10x** / **1.12x** |
| **B3c** Unwatched + 50k Unrel (`ns/op`) | **18.91** *(0 leaks)* | 43.66 *(leaks)* | 64.58 *(leaks)* | **2.31x** / **3.42x** |
| **B4** Dynamic Dep Flip (`ns/op`) | **102.40** | 156.99 | 200.27 | **1.53x** / **1.96x** |
| **B5** 10k Sub Churn (`ns/op` [p95]) | **31.83** [101.1] | 102.23 [279.4] | 310.14 [458.3] | **3.21x** / **9.74x** |
| **B6** Batch 1k Writes (`µs/batch`) | **10.81** | 21.74 | 36.96 | **2.01x** / **3.42x** |
| **B7** Optimistic Rebase (`µs/cycle`) | **0.361** | N/A | N/A | Unique capability |
| **B8** SSR 500 Scopes (`ms`) | **1.852** | N/A | N/A | Unique capability |
| **B9a** 50k Col Initial Build (`ms` / `KB`) | 8.11 ms / 4,471 KB | **1.82 ms / 394 KB** | **1.79 ms / 395 KB** | Upfront index build tradeoff |
| **B9b** 50k Rand Row Update (`µs/upd`) | **0.209** | 1,888.7 | 1,854.6 | **9,037x** / **8,874x** |
| **B10** Popped-Frame Heap (`B/pair`) | **400** *(7 obj)* | 1,120 *(23 obj)* | 1,648 *(30 obj)* | **2.80x** / **4.12x** less RAM |

---

## 3. Tree-Shaken Bundle Matrix (`esbuild --minify` + `gzip` Level 9)

| Entrypoint | Minified (B) | Gzip (B) | Core + Subpath (B gz) | Incremental Delta (B gz) |
| :--- | ---: | ---: | ---: | ---: |
| `@tanstack/store { createAtom, batch }` | 3,716 | 1,528 | - | - |
| `@tanstack/store (export *)` | 6,907 | 2,402 | - | - |
| **`@xwire/core { atom, computed, subscribe, batch }`** | **7,674** | **2,940** | - | - |
| **`@xwire/core` (`export *`)** | **7,948** | **3,021** | - | - |
| `@xwire/core/ssr` | 8,707 | 3,361 | 3,508 | **+487 B** |
| `@xwire/core/react` (`external: react`) | 8,956 | 3,485 | 3,623 | **+602 B** |
| `@xwire/core/optics` | 11,028 | 4,101 | 4,251 | **+1,230 B** |
| `@xwire/core/object` | 11,947 | 4,307 | 4,448 | **+1,427 B** |
| `@xwire/core/protocol` | 11,920 | 4,405 | 4,550 | **+1,529 B** |
| `@xwire/core/compat` | 13,111 | 4,716 | 4,856 | **+1,835 B** |
| `@xwire/core/transactions` | 14,151 | 5,110 | 5,260 | **+2,239 B** |
| `@xwire/core/collections` | 14,717 | 5,186 | 5,330 | **+2,309 B** |

---

## 4. Honest Trade-Offs

1. **Bundle Size Floor (+0.6 KB vs full `@tanstack/store`):** `@xwire/core` (`2.95 KB` gz full / `2.87 KB` gz minimal) is `+619 B` larger than full `@tanstack/store` (`2.35 KB` gz) and `+1.41 KB` larger than minimal `{ createAtom, batch }` (`1.49 KB` gz). That overhead buys zero-global SSR scopes, `WeakRef`-verified GC-safe unwatched computeds, cycle detection, zero-try exception-safe flush recovery, `undefined`-safe equality, nested duplicate-link prevention, TC39 `onWatched`/`onUnwatched` hooks, and 5 extension slots.
2. **V8 Deep Diamond Full Propagation (`B3a`):** `@xwire/core` sweeps JSC (`3.64 µs` vs `3.82–3.99 µs`), while on V8 `B3a` is `5.27 µs` vs `4.34–4.48 µs` (`+18–21%`) due to per-evaluation cycle-stamped edge dedup (`_m`) that fixes Gate 12 (where `@tanstack/store` fails with duplicate edges).
3. **50k Collection Initial Build (`B9a`):** Building the 2-level Chunked Sorted Block Index takes `~8.1–9.6 ms` and `~2.1–4.5 MB` vs `~1.8–2.1 ms` / `~0.4 MB` for a raw array, amortizing after just **4 single-row updates** (after which every update is `4,580x–9,037x` faster).
4. **JSC Dictionary Spread (`B2b-1`):** Calling whole-object `store.get()` after every single `setKey()` on a 1,000-key dictionary object incurs JSC's `{ ...obj }` spread cost (`35.3 µs` vs `1.6 µs` on V8). For hot 1,000-field forms, prefer `createAtomMap` (`24–59 ns`) or field-level subscriptions (`114–303 ns`).
