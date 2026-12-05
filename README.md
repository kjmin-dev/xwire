# @xwire/core

**Zero-global scoped reactive core** with **forward-only GC-safe unwatched computeds**, **rebaseable optimistic layers + STM read-verify**, **type-safe optics**, **incremental Top-K collections**, and first-party **React 19, Vue 3, Solid 2, and Svelte 5 adapters**.

Pure erasable TypeScript with zero runtime dependencies — publishes ES2023 ESM for Node.js 20+, Bun, and modern browsers (development and native `.ts` test execution are pinned to Node.js v26+ and Bun 1.3+ in [`mise.toml`](mise.toml)).

---

## Why `@xwire/core`?

Empirically designed and benchmarked head-to-head against `@tanstack/store@0.11.3` across **both V8 (`Node v26.14.0`) and JavaScriptCore (`Bun 1.3.11`)** ([full methodology & data](docs/BENCHMARKS.md)):

- **15/15 Correctness & GC Gates PASS** on both V8 and JSC (fixes `@tanstack/store`'s `set(undefined)` no-op, uncaught `flush()` queue poisoning, SSR global `batchDepth` leakage, unwatched `computed` GC retention leak, and nested `C1 -> a -> C2(a) -> a` duplicate links).
- **Zero-Global `ReactiveScope`:** Per-request SSR/Edge isolation + out-of-order `dehydrate()` / `hydrate()` (`~1.96–2.25 ms` for 500 isolated scopes).
- **GC-Safe Unwatched Computeds Without `O(V+E)` Cliffs:** Forward-only unwatched links promote lazily to bidirectional watched links on `subscribe()` and cascade `unwatch` upstream on teardown — `64/64` `WeakRef` GC collection with `~18–25 ns` unwatched reads under 50k unrelated writes.
- **Rebaseable Optimistic Layers + STM Drafts (`@xwire/core/transactions`):** Overlapping optimistic intents auto-rebase on concurrent server pushes (zero lost updates), support surgical single-layer `revert()`, zero-flicker atomic `settle()`, `AbortSignal` cleanup, and STM `commit({ verifyReads: true })` at `~0.25–0.32 µs/cycle` (`3.15M–4.03M cycles/s`) with zero hot-path overhead.
- **Fine-Grained State Decomposition (`@xwire/core/optics`, `@xwire/core/object`, `@xwire/core/compat`):**
  - `createAtomMap`: `O(1)` keyed atoms (`19–59 ns` rotating 1,000 keys, `1.5x–4.1x` faster than decomposed `@tanstack/store`).
  - `focus(root, ...path)`: Recursive `DeepPath<T>` / `DeepValue<T, P>` subscribable `ComputedNode` lens.
  - `createObjectStore`: Lazy key allocation, `O(1)` swap-remove pruning, and Lazy Copy-on-Write immutable snapshots for React `useSyncExternalStore` (`549x–1,367x` faster `setKey` and `1.7x–2.1x` faster wholesale `set()` than monolithic store).
- **Incremental Collections (`@xwire/core/collections`):** Generalized 2-level Chunked Sorted Block Index + `O(1)` Top-K boundary pruning delivering reactive `col.topK(k)` signals (`0.21–0.45 µs/update` on 50,000 rows — `4,511x–8,891x` faster than full filter+sort).
- **3.4x–4.3x Less Heap Memory:** `370 B` (V8) / `400 B` (JSC, 7 objects) per `atom + subscriber` pair vs `1,120–1,648 B` (23–30 objects) in `@tanstack/store`.

---

## Architecture Overview

Strict **2-Tier Star Topology** — `@xwire/core` has **0 bytes** of subpath code, **0 UI framework peer dependencies**, and **0 circular dependencies**; core subpaths compose via 5 lazy zero-cost slots in `packages/core/src/core/scope.ts`, while UI framework adapters ship as separate companion packages (`@xwire/{react,vue,solid,svelte}`) depending only on `@xwire/core`'s public API. See [docs/API.md](docs/API.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and [docs/ADR-001-empirical-selection.md](docs/ADR-001-empirical-selection.md).

```text
packages/
├── core/src/
│   ├── index.ts             # `@xwire/core`             — Layer 0 core (Scope, Atom, Computed, subscribe, batch, hooks)
│   ├── ssr/index.ts         # `@xwire/core/ssr`         — hydratable, dehydrate, hydrate (out-of-order buffer)
│   ├── transactions/index.ts# `@xwire/core/transactions`— createOptimisticLayer, runOptimistic, createDraft (STM)
│   ├── optics/index.ts      # `@xwire/core/optics`      — createAtomMap, type-safe subscribable focus()
│   ├── object/index.ts      # `@xwire/core/object`      — lazy AtomMap + CoW immutable createObjectStore
│   ├── compat/index.ts      # `@xwire/core/compat`      — deep PathTrie Auto-Tracking Proxy (legacy migration)
│   ├── protocol/index.ts    # `@xwire/core/protocol`    — fromExternalSource, createSyncBridge, attachInspector
│   └── collections/index.ts # `@xwire/core/collections` — generic 2-level Chunked B-Tree + reactive topK(k)
├── react/src/index.ts       # `@xwire/react`            — React 18/19 Compiler-safe hooks + concurrent SelectorStabilizer
├── vue/src/index.ts         # `@xwire/vue`              — Vue 3.5+ read-through refs (`customRef`) + `v-model` atoms
├── solid/src/index.ts       # `@xwire/solid`            — Solid 2 accessors + owner-scoped subscriptions
└── svelte/src/index.ts      # `@xwire/svelte`           — Svelte 5.7+ `createSubscriber` refs + store contract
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

### React 19 Compiler-Safe Adapter (`@xwire/react`)

```bash
npm install @xwire/core @xwire/react
```

```ts
import { ScopeProvider, useSignal, useDeferredSignal, useSelector } from '@xwire/react';

// Tearing-free urgent read (100% React Compiler pure)
const value = useSignal(count);

// Interruptible concurrent read with pending flag (zero tearing)
const { value: rows, isPending } = useDeferredSignal(top50);
```

### Vue 3, Solid 2 & Svelte 5 Adapters (`@xwire/vue`, `@xwire/solid`, `@xwire/svelte`)

Each UI adapter ships as its own package (`peerDependencies` on `@xwire/core` and the host framework) depending only on `@xwire/core`'s public API. All adapters share the `useSignal` / `useSelector` / `useStoreScope` vocabulary, read through to `signal.get()` (snapshots are never copied or deeply proxied), and release their subscriptions with the owning component — including after server rendering. Pass a getter instead of a signal to switch sources reactively (`useSignal(() => props.atom)`).

```ts
// npm install @xwire/core @xwire/vue  (Vue 3.5+ — `<script setup>`)
import { ScopeProvider, useAtom, useSelector, useSignal } from '@xwire/vue';

const value = useSignal(count); //            Readonly<Ref<number>>
const draft = useAtom(title); //              Ref<string>, works with v-model
const name = useSelector(user, (u) => u.name); // ComputedRef<string> with early cutoff
```

```tsx
// npm install @xwire/core @xwire/solid  (Solid 2.0+)
import { ScopeProvider, useSelector, useSignal } from '@xwire/solid';

const value = useSignal(count); //            Accessor<number>
const name = useSelector(user, (u) => u.name); // memo with custom `equals`
return <ScopeProvider scope={scope}>{value()}</ScopeProvider>;
```

```svelte
<!-- npm install @xwire/core @xwire/svelte  (Svelte 5.7+ runes) -->
<script>
  import { toWritable, useAtom, useSelector, useSignal } from '@xwire/svelte';

  const value = useSignal(count); //            { readonly current }
  const draft = useAtom(title); //              { current }, works with bind:value
  const name = useSelector(user, (u) => u.name);
  const store = toWritable(count); //           Svelte store contract ($store)
</script>

<input bind:value={draft.current} /> {value.current} {name.current} {$store}
```

Signals read inside a framework's own `computed` / `createMemo` / `$derived` are tracked only through these adapters; a bare `atom.get()` is an untracked read there. `@xwire/solid` targets `solid-js` 2 and declares `engines.node >= 22.12.0`.

---

## Verified Cross-Engine Benchmarks (15 Runs, Process-Isolated)

Measured on Apple M1 (`darwin/arm64`) against real `@tanstack/store@0.11.3` (`tanstack-atom` ceiling & `tanstack-store` idiomatic). Lower is better. Full report: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

| Benchmark | `@xwire/core` (V8 / JSC) | `tanstack-atom` (V8 / JSC) | `tanstack-store` (V8 / JSC) | Speedup (`@xwire/core` vs TanStack) |
| :--- | :---: | :---: | :---: | :--- |
| **Correctness & GC Gates** | **15/15 PASS** | 7/12 (5 FAIL) | 7/12 (5 FAIL) | Fixes 5 correctness/GC bugs |
| **B1** Single R/W (`ns/op`) | **42.03** / **28.72** | 48.35 / 54.03 | 50.61 / 67.19 | **1.15x–1.20x** (V8) · **1.88x–2.34x** (JSC) |
| **B2a** 1k-field `set()` rot (`µs`) | **82.39** / **69.98** | 171.04 / 118.48 | 168.99 / 123.00 | **2.05x–2.08x** (V8) · **1.69x–1.76x** (JSC) |
| **B2b** 1k-field `setKey()` rot (`ns`) | **305.8** / **113.9** | 167,993 / 155,636 | 203,875 / 120,205 | **549x–667x** (V8) · **1,056x–1,367x** (JSC) |
| **B2c** 1k `AtomMap` / Array (`ns`) | **58.8 / 28.4** · **36.6 / 18.9** | 88.8 / 66.9 · 72.9 / 58.5 | 102.7 / 89.3 · 96.5 / 77.2 | **1.51x–3.15x** (V8) · **1.99x–4.09x** (JSC) |
| **B3a** Diamond-50 Prop (`µs`) | 5.16 / **3.65** | **4.36** / 3.78 | 4.50 / 4.08 | 0.84x–0.87x (V8) · **1.03x–1.12x** (JSC) |
| **B3b** Diamond-50 Cutoff (`ns`) | 1,787 / **1,291** | 1,594 / 1,519 | **1,558** / 1,566 | 0.87x–0.89x (V8) · **1.18x–1.21x** (JSC) |
| **B3c** Unwatched + 50k Unrel (`ns`) | **24.62** / **17.66** *(0 leaks)* | 28.99 / 43.97 *(leaks 65)* | 44.87 / 65.81 *(leaks 65)* | **1.18x–1.82x** (V8) · **2.49x–3.73x** (JSC) |
| **B4** Dynamic Dep Flip (`ns`) | **137.52** / **95.27** | 139.03 / 156.25 | 186.02 / 219.90 | **1.01x–1.35x** (V8) · **1.64x–2.31x** (JSC) |
| **B5** 10k Sub Churn (`ns` [p95]) | **43.1** [59] / **31.8** [114] | 102.3 [179] / 111.1 [316] | 123.9 [373] / 251.5 [623] | **2.4x–2.9x** (V8) · **3.5x–7.9x** (JSC) |
| **B6** Batch 1k Writes (`µs`) | **14.06** / **10.86** | 31.69 / 21.63 | 41.38 / 40.57 | **2.25x–2.94x** (V8) · **1.99x–3.74x** (JSC) |
| **B7** Optimistic Rebase (`µs/cyc`) | **0.317** / **0.248** | N/A | N/A | 3.15M–4.03M cycles/s |
| **B8** SSR 500 Scopes (`ms`) | **1.96** / **2.25** | N/A (FAIL) | N/A (FAIL) | 3.9–4.5 µs/scope |
| **B9b** 50k Rand Row Update (`µs`) | **0.448** / **0.214** | 2,124 / 1,832 | 2,023 / 1,899 | **4,511x–4,736x** (V8) · **8,576x–8,891x** (JSC) |
| **B10** 10k+10k Heap (`B/pair`) | **369.5** / **400** *(7 obj)* | 1,243 / 1,120 *(23 obj)* | 1,579 / 1,648 *(30 obj)* | **3.36x–4.27x** less RAM (V8) · **2.8x–4.1x** (JSC) |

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

# Run 24-suite test, WeakRef GC, framework adapter & cross-language conformance suite on Node.js v26 (V8) and Bun 1.3 (JSC)
npm test
npm run test:bun

# Run 15-run process-isolated precision benchmarks (requires bench/ dependencies)
cd bench && npm install && cd ..
npm run bench
npm run bench:bun
```

## License

[MIT](LICENSE)
