# `@xwire/svelte`

Svelte 5.7+ runes `createSubscriber` ref and store-contract adapter for [`@xwire/core`](https://www.npmjs.com/package/@xwire/core).

Plain TypeScript with zero Svelte compiler requirement to consume.

## Install

```bash
npm install @xwire/core @xwire/svelte
```

## Usage

```svelte
<script>
  import { provideScope, toWritable, useAtom, useSelector, useSignal } from '@xwire/svelte';

  const value = useSignal(count); // { readonly current }
  const draft = useAtom(title); // { current }, works with bind:value
  const name = useSelector(user, (u) => u.name);
  const store = toWritable(count); // Svelte store contract ($store)
</script>

<input bind:value={draft.current} /> {value.current} {name.current} {$store}
```

See the [API reference](https://github.com/kjmin-dev/xwire/blob/main/docs/API.md#93-xwiresvelte) for full documentation.
