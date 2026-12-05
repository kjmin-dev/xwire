# `@xwire/vue`

Vue 3.5+ read-through `customRef` and `v-model` adapter for [`@xwire/core`](https://www.npmjs.com/package/@xwire/core).

Values always read through to `signal.get()` (snapshots are never copied or deeply proxied), and subscriptions are released by Vue's effect scope, including after SSR.

## Install

```bash
npm install @xwire/core @xwire/vue
```

## Usage

```ts
import { ScopeProvider, useAtom, useSelector, useSignal } from '@xwire/vue';

const value = useSignal(count); // Readonly<Ref<number>>
const draft = useAtom(title); // Ref<string>, works with v-model
const name = useSelector(user, (u) => u.name); // ComputedRef<string> with early cutoff
```

See the [API reference](https://github.com/kjmin-dev/xwire/blob/main/docs/API.md#91-xwirevue) for full documentation.
