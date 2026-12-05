# `@zwire/svelte`

Svelte 5.7+ runes `createSubscriber` ref and store-contract adapter for [`@zwire/core`](https://www.npmjs.com/package/@zwire/core).

Plain TypeScript (no Svelte compiler step needed to consume), read-through to `signal.get()`, and never attaches listeners during server rendering.

## Install

```bash
npm install @zwire/core @zwire/svelte
```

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
