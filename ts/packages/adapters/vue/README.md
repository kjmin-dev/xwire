# `@zwire/vue`

Vue 3.5+ read-through `customRef` and `v-model` adapter for [`@zwire/core`](https://www.npmjs.com/package/@zwire/core).

Values always read through to `signal.get()` (snapshots are never copied or deeply proxied), and subscriptions are released by Vue's effect scope, including after SSR.

## Install

```bash
npm install @zwire/core @zwire/vue
```

## Usage

```ts
import { ScopeProvider, useAtom, useSelector, useSignal } from '@zwire/vue';

const value = useSignal(count); // Readonly<Ref<number>>
const draft = useAtom(title); // Ref<string>, works with v-model
const name = useSelector(user, (u) => u.name); // ComputedRef<string> with early cutoff
```

See the [API reference](https://github.com/kjmin-dev/zwire/blob/main/docs/API.md#72-zwirevue) for full documentation.
