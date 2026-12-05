# `@zwire/solid`

Solid 2 read-through accessor and owner-scoped subscription adapter for [`@zwire/core`](https://www.npmjs.com/package/@zwire/core).

Values always read through to `signal.get()`, and subscriptions are owned by Solid's current reactive owner (`onCleanup`), including after server rendering.

The adapter uses Solid 2 callable contexts and owned writes. Solid 1.x applications require a separate integration.

## Install

```bash
npm install @zwire/core @zwire/solid
```

## Usage

```tsx
import { ScopeProvider, useSelector, useSignal } from '@zwire/solid';

const value = useSignal(count); // Accessor<number>
const name = useSelector(user, (u) => u.name); // createMemo slice with custom equals
return <ScopeProvider scope={scope}>{value()}</ScopeProvider>;
```

See the [API reference](https://github.com/kjmin-dev/zwire/blob/main/docs/API.md#73-zwiresolid) for full documentation.
