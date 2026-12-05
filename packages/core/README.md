# `@xwire/core`

Zero-global scoped reactive core with forward-only GC-safe unwatched computeds, rebaseable optimistic layers, STM read-verify drafts, type-safe optics, incremental Top-K collections, and open delta/sync protocols.

Framework-agnostic with zero runtime or peer dependencies (`Node.js >= 20`, Bun, and modern browsers).

## Install

```bash
npm install @xwire/core
```

For UI framework bindings, install the matching companion package alongside `@xwire/core`:

- React 18 / 19: `npm install @xwire/react`
- Vue 3.5+: `npm install @xwire/vue`
- Solid 2+: `npm install @xwire/solid`
- Svelte 5.7+: `npm install @xwire/svelte`

## Subpaths

- `@xwire/core` — `atom`, `computed`, `batch`, `subscribe`, `createScope`, `defaultScope`, `untracked`, `onWatched`, `onUnwatched`
- `@xwire/core/ssr` — `hydratable`, `dehydrate`, `hydrate`
- `@xwire/core/transactions` — `createOptimisticLayer`, `runOptimistic`, `createDraft`, `StmConflictError`
- `@xwire/core/optics` — `createAtomMap`, `focus`
- `@xwire/core/object` — `createObjectStore`
- `@xwire/core/compat` — `createDeepStore`
- `@xwire/core/protocol` — `fromExternalSource`, `createSyncBridge`, `attachInspector`
- `@xwire/core/collections` — `createCollection`

See the [repository README](https://github.com/kjmin-dev/xwire#readme) and [API reference](https://github.com/kjmin-dev/xwire/blob/main/docs/API.md) for full documentation.
