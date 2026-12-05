# @xwire/core

**Zero-global scoped reactive core** with **forward-only GC-safe unwatched computeds**, **rebaseable optimistic layers + STM read-verify**, **type-safe optics**, **incremental Top-K collections**, and **React 19 Compiler-safe adapters**.

Pure erasable TypeScript with zero runtime dependencies — publishes ES2023 ESM for Node.js 20+, Bun, and modern browsers (development and native `.ts` test execution are pinned to Node.js v26+ and Bun 1.3+ in [`mise.toml`](mise.toml)).

---

## Why `@xwire/core`?

Empirically designed and benchmarked head-to-head against `@tanstack/store@0.11.3` across **both V8 (`Node v26.14.0`) and JavaScriptCore (`Bun 1.3.11`)** ([full methodology & data](docs/BENCHMARKS.md)):

- **15/15 Correctness & GC Gates PASS** on both V8 and JSC (fixes `@tanstack/store`'s `set(undefined)` no-op, uncaught `flush()` queue poisoning, SSR global `batchDepth` leakage, unwatched `computed` GC retention leak, and nested `C1 -> a -> C2(a) -> a` duplicate links).
- **Zero-Global `ReactiveScope`:** Per-request SSR/Edge isolation + out-of-order `dehydrate()` / `hydrate()` (`~1.85–2.07 ms` for 500 isolated scopes).
- **GC-Safe Unwatched Computeds Without `O(V+E)` Cliffs:** Forward-only unwatched links promote lazily to bidirectional watched links on `subscribe()` and cascade `unwatch` upstream on teardown — `64/64` `WeakRef` GC collection with `~19–20 ns` unwatched reads under 50k unrelated writes.
- **Rebaseable Optimistic Layers + STM Drafts (`@xwire/core/transactions`):** Overlapping optimistic intents auto-rebase on concurrent server pushes (zero lost updates), support surgical single-layer `revert()`, zero-flicker atomic `settle()`, `AbortSignal` cleanup, and STM `commit({ verifyReads: true })` at `~0.36–0.43 µs/cycle` with zero hot-path overhead.
- **Fine-Grained State Decomposition (`@xwire/core/optics`, `@xwire/core/object`, `@xwire/core/compat`):**
  - `createAtomMap`: `O(1)` keyed atoms (`24–59 ns` rotating 1,000 keys, `1.6x–2.9x` faster than decomposed `@tanstack/store`).
  - `focus(root, ...path)`: Recursive `DeepPath<T>` / `DeepValue<T, P>` subscribable `ComputedNode` lens.
  - `createObjectStore`: Lazy key allocation, `O(1)` swap-remove pruning, and Lazy Copy-on-Write immutable snapshots for React `useSyncExternalStore` (`570x–1,040x` faster `setKey` than monolithic store).
- **Incremental Collections (`@xwire/core/collections`):** Generalized 2-level Chunked Sorted Block Index + `O(1)` Top-K boundary pruning delivering reactive `col.topK(k)` signals (`0.21–0.44 µs/update` on 50,000 rows — `4,580x–9,037x` faster than full filter+sort).
- **3.4x–4.3x Less Heap Memory:** `370 B` (V8) / `400 B` (JSC, 7 objects) per `atom + subscriber` pair vs `1,241–1,648 B` (23–30 objects) in `@tanstack/store`.

---

## Architecture Overview

Strict **2-Tier Star Topology** — `@xwire/core` has **0 bytes** of subpath code and **0 circular dependencies**; all extensions compose via 5 lazy zero-cost slots in `src/core/scope.ts`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/ADR-001-empirical-selection.md](docs/ADR-001-empirical-selection.md).

```text
src/
├── index.ts                 # `@xwire/core`             — Layer 0 core (Scope, Atom, Computed, subscribe, batch, hooks)
├── ssr/index.ts             # `@xwire/core/ssr`         — hydratable, dehydrate, hydrate (out-of-order buffer)
├── transactions/index.ts    # `@xwire/core/transactions`— createOptimisticLayer, runOptimistic, createDraft (STM)
├── optics/index.ts          # `@xwire/core/optics`      — createAtomMap, type-safe subscribable focus()
├── object/index.ts          # `@xwire/core/object`      — lazy AtomMap + CoW immutable createObjectStore
├── compat/index.ts          # `@xwire/core/compat`      — deep PathTrie Auto-Tracking Proxy (legacy migration)
├── protocol/index.ts        # `@xwire/core/protocol`    — fromExternalSource, createSyncBridge, attachInspector
├── collections/index.ts     # `@xwire/core/collections` — generic 2-level Chunked B-Tree + reactive topK(k)
└── react/index.ts           # `@xwire/core/react`       — React 19 Compiler-safe hooks + concurrent SelectorStabilizer
```

---

## Quick Start

```bash
npm install @xwire/core
```

### Core Primitives (`@xwire/core`)

```ts
import { atom, computed, batch, createScope } from '@xwire/core';

const count = atom(1);
const doubled = computed(() => count.get() * 2);

const stop = doubled.subscribe((v) => console.log('doubled:', v));

batch(() => {
  count.set(2);
  count.set((n) => n + 1);
}); // logs once: doubled: 6

stop();
```

### Scoped SSR Hydration (`@xwire/core/ssr`)

```ts
import { createScope } from '@xwire/core';
import { hydratable, dehydrate, hydrate } from '@xwire/core/ssr';

// Server (per-request isolated scope; watchers are no-ops)
const ssr = createScope({ mode: 'ssr' });
const user = hydratable('user', { name: 'Ada' }, { scope: ssr });
const payload = dehydrate(ssr);

// Client (supports hydrate() before lazy routes register atoms)
const client = createScope();
hydrate(client, payload);
const clientUser = hydratable('user', { name: '' }, { scope: client });
clientUser.get(); // { name: 'Ada' }
```

### Rebaseable Optimistic UI & STM Drafts (`@xwire/core/transactions`)

```ts
import { atom } from '@xwire/core';
import { createOptimisticLayer, createDraft } from '@xwire/core/transactions';

const likes = atom(10);

const l1 = createOptimisticLayer();
l1.update(likes, (n) => n + 1); // UI: 11

const l2 = createOptimisticLayer();
l2.update(likes, (n) => n + 1); // UI: 12

// Concurrent WebSocket push updates committed base -> active intents auto-rebase!
likes.set(15); // UI: 17 (zero lost updates)

// First request fails -> surgical rollback preserves l2
l1.revert(); // UI: 16

// Second request succeeds -> atomic zero-flicker settle
l2.settle(() => likes.set(16)); // UI stays 16

// Detached speculative draft with STM read-set conflict verification
const draft = createDraft();
const cur = draft.get(likes);
draft.set(likes, cur + 5);
draft.commit({ verifyReads: true }); // throws StmConflictError if `likes` changed since read
```

### Type-Safe Optics & Incremental Collections (`@xwire/core/optics`, `@xwire/core/collections`)

```ts
import { atom, computed } from '@xwire/core';
import { createAtomMap, focus } from '@xwire/core/optics';
import { createCollection } from '@xwire/core/collections';

// O(1) keyed fields for large forms/tables
const fields = createAtomMap<string, string>(() => '');
fields.get('email').set('ada@example.com');

// Type-safe subscribable lens
const form = atom({ user: { profile: { name: 'Ada' } } });
const nameLens = focus(form, 'user', 'profile', 'name');
nameLens.subscribe((name) => console.log(name));
nameLens.set('Grace');

// 50,000-row reactive Top-K collection (O(log N) updates, O(1) boundary skip)
const leaderboard = createCollection({
  getId: (r: { id: number; score: number; active: boolean }) => r.id,
  filter: (r) => r.active && r.score >= 700,
  compare: (a, b) => b.score - a.score,
});
const top50 = leaderboard.topK(50);
const leader = computed(() => top50.get()[0]?.id);
```

### React 19 Compiler-Safe Adapter (`@xwire/core/react`)

```ts
import { ScopeProvider, useSignal, useDeferredSignal, useSelector } from '@xwire/core/react';

// Tearing-free urgent read (100% React Compiler pure)
const value = useSignal(count);

// Interruptible concurrent read with pending flag (zero tearing)
const { value: rows, isPending } = useDeferredSignal(top50);
```

---

## Verified Cross-Engine Benchmarks (15 Runs, Process-Isolated)

Measured on Apple M1 (`darwin/arm64`) against real `@tanstack/store@0.11.3` (`tanstack-atom` ceiling & `tanstack-store` idiomatic). Lower is better. Full report: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

| Benchmark | `@xwire/core` (V8 / JSC) | `tanstack-atom` (V8 / JSC) | `tanstack-store` (V8 / JSC) | Speedup (`@xwire/core` vs TanStack) |
| :--- | :---: | :---: | :---: | :--- |
| **Correctness & GC Gates** | **15/15 PASS** | 7/12 (5 FAIL) | 7/12 (5 FAIL) | Fixes 5 correctness/GC bugs |
| **B1** Single R/W (`ns/op`) | **42.98** / **32.99** | 47.29 / 47.62 | 47.22 / 63.24 | **1.10x** (V8) · **1.44x–1.92x** (JSC) |
| **B2a** 1k-field `set()` rot (`µs`) | **80.92** / **73.43** | 166.19 / 117.30 | 183.40 / 122.86 | **2.05x–2.27x** (V8) · **1.60x–1.67x** (JSC) |
| **B2b** 1k-field `setKey()` rot (`ns`) | **303.1** / **114.4** | 173,114 / 119,253 | 175,355 / 116,125 | **571x–579x** (V8) · **1,015x–1,042x** (JSC) |
| **B2c** 1k `AtomMap` / Array (`ns`) | **58.9 / 27.3** · **39.6 / 23.8** | 91.9 / 76.7 · 69.9 / 53.2 | 106.3 / 78.3 · 92.2 / 74.1 | **1.56x–2.87x** (V8) · **1.77x–3.12x** (JSC) |
| **B3a** Diamond-50 Prop (`µs`) | 5.27 / **3.64** | **4.34** / 3.82 | 4.48 / 3.99 | -18% (V8) · **1.05x–1.10x** (JSC) |
| **B3b** Diamond-50 Cutoff (`ns`) | 1,838 / **1,357** | 1,880 / 1,499 | **1,565** / 1,521 | +2% vs atom (V8) · **1.10x–1.12x** (JSC) |
| **B3c** Unwatched + 50k Unrel (`ns`) | **19.77** / **18.91** *(0 leaks)* | 29.05 / 43.66 *(leaks 65)* | 48.20 / 64.58 *(leaks 65)* | **1.47x–2.44x** (V8) · **2.31x–3.42x** (JSC) |
| **B4** Dynamic Dep Flip (`ns`) | **138.98** / **102.40** | 142.01 / 156.99 | 185.00 / 200.27 | **1.02x–1.33x** (V8) · **1.53x–1.96x** (JSC) |
| **B5** 10k Sub Churn (`ns` [p95]) | **42.1** [62] / **31.8** [101] | 101.9 [280] / 102.2 [279] | 166.3 [564] / 310.1 [458] | **2.4x–4.0x** (V8) · **3.2x–9.7x** (JSC) |
| **B6** Batch 1k Writes (`µs`) | **14.64** / **10.81** | 35.02 / 21.74 | 42.96 / 36.96 | **2.39x–2.93x** (V8) · **2.01x–3.42x** (JSC) |
| **B7** Optimistic Rebase (`µs/cyc`) | **0.433** / **0.361** | N/A | N/A | 2.31M–2.77M cycles/s |
| **B8** SSR 500 Scopes (`ms`) | **2.07** / **1.85** | N/A (FAIL) | N/A (FAIL) | 3.7–4.1 µs/scope |
| **B9b** 50k Rand Row Update (`µs`) | **0.439** / **0.209** | 2,019 / 1,889 | 2,011 / 1,855 | **4,581x–4,600x** (V8) · **8,874x–9,037x** (JSC) |
| **B10** 10k+10k Heap (`B/pair`) | **369.8** / **400** *(7 obj)* | 1,241 / 1,120 *(23 obj)* | 1,579 / 1,648 *(30 obj)* | **3.36x–4.27x** less RAM (V8) · **2.8x–4.1x** (JSC) |

---

## Development & Scripts

Runtime versions (`node 26.14.0`, `bun 1.3.11`) are pinned in [`mise.toml`](mise.toml), and the TypeScript toolchain is powered by [Oxc](https://oxc.rs) (`tsrs`, `oxlint` with `tsrs` type-aware linting, and `oxfmt`). Running `npm install` automatically configures Git hooks in [`.githooks/`](.githooks) (`pre-commit`: format + lint, `pre-push`: full check + build + tests).

```bash
# Install pinned Node & Bun runtimes and dev dependencies
mise install
npm install

# Run format check (Oxfmt), type-aware lint (Oxlint + tsrs), and strict typecheck (tsrs)
npm run check
npm run fmt
npm run lint
npm run typecheck

# Build publishable ESM + isolated .d.ts declarations into dist/ and verify package exports
npm run build
npm run verify:dist
npm run verify:dist:bun

# Run 16-gate test & WeakRef GC suite on Node.js v26 (V8) and Bun 1.3 (JSC)
npm test
npm run test:bun

# Run 15-run process-isolated precision benchmarks (requires bench/ dependencies)
cd bench && npm install && cd ..
npm run bench
npm run bench:bun
```

## License

[MIT](LICENSE)
