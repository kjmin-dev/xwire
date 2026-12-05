# `@zwire/svelte`

Svelte 5.7+ runes `createSubscriber` ref and store-contract adapter for [`@zwire/core`](https://www.npmjs.com/package/@zwire/core).

The hooks are plain TypeScript and read through to `signal.get()`. The native `ScopeProvider` ships as Svelte source so the application compiler can render it on the client and server.

## Install

```bash
npm install @zwire/core @zwire/svelte
```

Import `ScopeProvider` from `@zwire/svelte/ScopeProvider.svelte` to provide a scope to a subtree. Svelte-aware bundlers also support the named `ScopeProvider` export.

## Usage

```svelte
<script>
  import { provideScope, toWritable, useAtom, useSelector, useSignal } from '@zwire/svelte';

  const value = useSignal(count); // { readonly current }
  const draft = useAtom(title); // { current }, works with bind:value
  const name = useSelector(user, (u) => u.name);
  const store = toWritable(count); // Svelte store contract ($store)
</script>

<input bind:value={draft.current} /> {value.current} {name.current} {$store}
```

See the [API reference](https://github.com/kjmin-dev/zwire/blob/main/docs/API.md#74-zwiresvelte) for full documentation.
