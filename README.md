# @xwire/core

**Zero-global scoped reactive core** with **forward-only GC-safe unwatched computeds**, **rebaseable optimistic layers + STM read-verify**, **type-safe optics**, **incremental Top-K collections**, and **React 19 Compiler-safe adapters**.

Pure erasable TypeScript with zero runtime dependencies — publishes ES2023 ESM for Node.js 20+, Bun, and modern browsers (development and native `.ts` test execution are pinned to Node.js v26+ and Bun 1.3+ in [`mise.toml`](mise.toml)).

---

## Why `@xwire/core`?

Empirically designed and benchmarked head-to-head against `@tanstack/store@0.11.3` across **both V8 (`Node v26.14.0`) and JavaScriptCore (`Bun 1.3.11`)** ([full methodology & data](docs/BENCHMARKS.md)):

- **15/15 Correctness & GC Gates PASS** on both V8 and JSC (fixes `@tanstack/store`'s `set(undefined)` no-op, uncaught `flush()` queue poisoning, SSR global `batchDepth` leakage, unwatched `computed` GC retention leak, and nested `C1 -> a -> C2(a) -> a` duplicate links).
- **Zero-Global `ReactiveScope`:** Per-request SSR/Edge isolation + out-of-order `dehydrate()` / `hydrate()` (`~1.91–2.03 ms` for 500 isolated scopes).
- **GC-Safe Unwatched Computeds Without `O(V+E)` Cliffs:** Forward-only unwatched links promote lazily to bidirectional watched links on `subscribe()` and cascade `unwatch` upstream on teardown — `64/64` `WeakRef` GC collection with `~19–30 ns` unwatched reads under 50k unrelated writes.
- **Rebaseable Optimistic Layers + STM Drafts (`@xwire/core/transactions`):** Overlapping optimistic intents auto-rebase on concurrent server pushes (zero lost updates), support surgical single-layer `revert()`, zero-flicker atomic `settle()`, `AbortSignal` cleanup, and STM `commit({ verifyReads: true })` at `~0.54–0.58 µs/cycle` with zero hot-path overhead.
- **Fine-Grained State Decomposition (`@xwire/core/optics`, `@xwire/core/object`, `@xwire/core/compat`):**
  - `createAtomMap`: `O(1)` keyed atoms (`23–58 ns` rotating 1,000 keys, `1.6x–3.7x` faster than decomposed `@tanstack/store`).
  - `focus(root, ...path)`: Recursive `DeepPath<T>` / `DeepValue<T, P>` subscribable `ComputedNode` lens.
  - `createObjectStore`: Lazy key allocation, `O(1)` swap-remove pruning, and Lazy Copy-on-Write immutable snapshots for React `useSyncExternalStore` (`451x–961x` faster `setKey` than monolithic store).
- **Incremental Collections (`@xwire/core/collections`):** Generalized 2-level Chunked Sorted Block Index + `O(1)` Top-K boundary pruning delivering reactive `col.topK(k)` signals (`0.21–0.51 µs/update` on 50,000 rows — `4,199x–8,848x` faster than full filter+sort).
- **3.4x–4.3x Less Heap Memory:** `369 B` (V8) / `400 B` (JSC, 7 objects) per `atom + subscriber` pair vs `1,120–1,648 B` (23–30 objects) in `@tanstack/store`.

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
import { createOptimisticLayer, runOptimistic, createDraft } from '@xwire/core/transactions';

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

// Async helper with AbortSignal cleanup & automatic revert on rejection
const controller = new AbortController();
await runOptimistic(
  async (tx) => {
    tx.update(likes, (n) => n + 1);
    const res = await fetch('/api/like', { method: 'POST', signal: tx.signal });
    const { total } = (await res.json()) as { total: number };
    return total;
  },
  {
    signal: controller.signal,
    settle: (total) => likes.set(total),
  },
);

// Detached speculative draft with STM read-set conflict verification
const draft = createDraft();
const cur = draft.get(likes);
draft.set(likes, cur + 5);
draft.commit({ verifyReads: true }); // throws StmConflictError if `likes` changed since read
```

### Fine-Grained Object & Legacy Deep Stores (`@xwire/core/object`, `@xwire/core/compat`)

```ts
import { createObjectStore } from '@xwire/core/object';
import { createDeepStore } from '@xwire/core/compat';
import { createOptimisticLayer } from '@xwire/core/transactions';

// Lazy key atoms + Copy-on-Write immutable snapshots (ideal for flat forms & React)
const form = createObjectStore({ name: 'Ada', email: 'ada@example.com', count: 0 });
const stopName = form.subscribeField(
  (s) => s.name,
  (name) => console.log('name:', name),
);
form.setKey('email', 'grace@example.com'); // does NOT re-run name selector
form.setKey('name', 'Grace'); // logs: name: Grace

// Pin an individual field as a first-class Atom (composable with OptimisticLayer / Draft)
const countField = form.field('count');
const layer = createOptimisticLayer();
layer.update(countField, (n) => n + 1);
stopName();

// Opt-in PathTrie proxy store for migrating deeply nested legacy state trees
const legacy = createDeepStore({ user: { profile: { theme: 'dark' } }, flags: { beta: false } });
const theme = legacy.select((s) => s.user.profile.theme);
const stopTheme = legacy.subscribeField(
  (s) => s.user.profile.theme,
  (t) => console.log('theme:', t),
);
legacy.setKey('flags', { beta: true }); // untouched path -> zero notifications
stopTheme();
```

### External Sources, Sync Bridges & DevTools Inspector (`@xwire/core/protocol`)

```ts
import { computed, createScope } from '@xwire/core';
import { hydratable } from '@xwire/core/ssr';
import { attachInspector, createSyncBridge, fromExternalSource } from '@xwire/core/protocol';

const scope = createScope();

// Bridge any push/pull external store (e.g. WebSocket, Yjs, media query) into computed()
const online = fromExternalSource(
  {
    getSnapshot: () => navigator.onLine,
    subscribe: (notify) => {
      const handler = () => notify(navigator.onLine);
      window.addEventListener('online', handler);
      window.addEventListener('offline', handler);
      return () => {
        window.removeEventListener('online', handler);
        window.removeEventListener('offline', handler);
      };
    },
  },
  { scope },
);
const status = computed(() => (online.get() ? 'connected' : 'offline'), { scope });

// Coalesced batch sync bridge (suppresses remote echo loops & rebases active optimistic layers)
const user = hydratable('user', 'Ada', { scope });
const bridge = createSyncBridge(scope, mySyncAdapter, {
  filter: (key) => !key.startsWith('local.'),
});

// Zero-cost instrumentation when detached (no performance.now() overhead in production)
const stopInspector = attachInspector(scope, {
  onWrite: (ev) => console.debug('write', ev.key, ev.prevValue, '->', ev.nextValue),
  onError: (err, source) => console.error(`reactive error in ${source}:`, err),
});
user.set('Grace');
bridge.dispose();
stopInspector();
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
| **B1** Single R/W (`ns/op`) | **45.98** / **33.15** | 48.38 / 51.61 | 48.24 / 69.70 | **1.05x** (V8) · **1.56x–2.10x** (JSC) |
| **B2a** 1k-field `set()` rot (`µs`) | 271.36 / **101.74** | **166.51** / 120.31 | 187.78 / 121.25 | 0.61x–0.69x (V8) · **1.18x–1.19x** (JSC) |
| **B2b** 1k-field `setKey()` rot (`ns`) | **387.2** / **126.7** | 189,214 / 118,233 | 174,603 / 121,730 | **451x–489x** (V8) · **933x–961x** (JSC) |
| **B2c** 1k `AtomMap` / Array (`ns`) | **58.4 / 24.6** · **39.2 / 23.0** | 95.4 / 75.1 · 72.3 / 55.0 | 113.2 / 90.9 · 92.2 / 73.5 | **1.63x–3.70x** (V8) · **1.84x–3.20x** (JSC) |
| **B3a** Diamond-50 Prop (`µs`) | 5.16 / **3.82** | **4.38** / 3.95 | 4.94 / 3.99 | 0.85x–0.96x (V8) · **1.03x–1.04x** (JSC) |
| **B3b** Diamond-50 Cutoff (`ns`) | 1,735 / **1,374** | 1,713 / 1,523 | **1,655** / 1,511 | 0.95x–0.99x (V8) · **1.10x–1.11x** (JSC) |
| **B3c** Unwatched + 50k Unrel (`ns`) | **30.46** / **18.72** *(0 leaks)* | 36.37 / 45.95 *(leaks 65)* | 45.24 / 64.47 *(leaks 65)* | **1.19x–1.49x** (V8) · **2.45x–3.44x** (JSC) |
| **B4** Dynamic Dep Flip (`ns`) | **134.74** / **105.64** | 151.60 / 158.58 | 196.56 / 196.53 | **1.13x–1.46x** (V8) · **1.50x–1.86x** (JSC) |
| **B5** 10k Sub Churn (`ns` [p95]) | **43.8** [59] / **31.7** [164] | 112.3 [270] / 75.4 [290] | 134.8 [443] / 270.4 [459] | **2.6x–3.1x** (V8) · **2.4x–8.5x** (JSC) |
| **B6** Batch 1k Writes (`µs`) | **13.80** / **11.56** | 36.79 / 21.83 | 41.44 / 37.86 | **2.67x–3.00x** (V8) · **1.89x–3.28x** (JSC) |
| **B7** Optimistic Rebase (`µs/cyc`) | **0.577** / **0.540** | N/A | N/A | 1.73M–1.85M cycles/s |
| **B8** SSR 500 Scopes (`ms`) | **2.03** / **1.91** | N/A (FAIL) | N/A (FAIL) | 3.8–4.1 µs/scope |
| **B9b** 50k Rand Row Update (`µs`) | **0.509** / **0.208** | 2,404 / 1,842 | 2,138 / 1,818 | **4,199x–4,722x** (V8) · **8,733x–8,848x** (JSC) |
| **B10** 10k+10k Heap (`B/pair`) | **368.9** / **400** *(7 obj)* | 1,242 / 1,120 *(23 obj)* | 1,579 / 1,648 *(30 obj)* | **3.37x–4.28x** less RAM (V8) · **2.8x–4.1x** (JSC) |

---

## Native Rust Workspace (`crosswire`)

This monorepo also includes a **zero-dependency, `#![forbid(unsafe_code)]`, `#![no_std]` (`alloc`), Rust 1.100 (Edition 2024)** pure-Rust workspace under [`crates/`](crates/crosswire/README.md), sharing cross-language conformance vectors in [`spec/conformance.json`](spec/conformance.json) and wire-format parity with `@xwire/core/protocol` & `@xwire/core/ssr`:

```text
crates/
├── crosswire/              # Umbrella facade crate + ReactiveCollection (feature-gated)
├── crosswire-core/         # Zero-global generational arena Scope + Copy handles + deadlock-free SyncScope
├── crosswire-tx/           # Rebaseable OptimisticLayer + RAII OptimisticGuard + atomic try_settle + STM Draft
├── crosswire-collections/  # Standalone exact 2-level Chunked B-Tree + O(1) Top-K boundary pruning
└── crosswire-protocol/     # Zero-dep JSON WireValue, out-of-order hydrate/dehydrate, ExternalSource, SyncBridge, Inspector
```

```bash
cd crates
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo clippy --workspace --no-default-features -- -D warnings
cargo test --workspace --all-targets --all-features
cargo test --workspace --doc
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps
cargo run -p crosswire --example orderbook_optimistic
```

See [docs/RUST-1.100-GUIDELINES.md](docs/RUST-1.100-GUIDELINES.md) for the Rust 1.100 pattern reference, Clippy/rustc lint baseline, and architectural rules not enforceable by static lints.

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

# Run 20-suite test, WeakRef GC & cross-language conformance suite on Node.js v26 (V8) and Bun 1.3 (JSC)
npm test
npm run test:bun

# Run 15-run process-isolated precision benchmarks (requires bench/ dependencies)
cd bench && npm install && cd ..
npm run bench
npm run bench:bun
```

## License

[MIT](LICENSE)
