# `@xwire/solid`

Solid 2 read-through accessor and owner-scoped subscription adapter for [`@xwire/core`](https://www.npmjs.com/package/@xwire/core).

Targets `solid-js >= 2.0.0` (`Node.js >= 22.12` on the server).

## Install

```bash
npm install @xwire/core @xwire/solid
```

## Usage

```tsx
import { ScopeProvider, useSelector, useSignal } from '@xwire/solid';

const value = useSignal(count); // Accessor<number>
const name = useSelector(user, (u) => u.name); // memo with custom equals

export function App() {
  return <ScopeProvider scope={scope}>{value()} — {name()}</ScopeProvider>;
}
```

See the [API reference](https://github.com/kjmin-dev/xwire/blob/main/docs/API.md#92-xwiresolid) for full documentation.
