# `@zwire/react`

React 18 / 19 Compiler-safe hooks and concurrent selector adapter for [`@zwire/core`](https://www.npmjs.com/package/@zwire/core).

## Install

```bash
npm install @zwire/core @zwire/react
```

## Usage

```tsx
import { atom, createScope } from '@zwire/core';
import { ScopeProvider, useDeferredSignal, useSelector, useSignal } from '@zwire/react';

const scope = createScope();
const count = atom(0, { scope });

function Counter() {
  const value = useSignal(count);
  const { value: deferred, isPending } = useDeferredSignal(count);
  const parity = useSelector(count, (n) => n % 2);
  return <span>{value}:{deferred}:{parity}:{String(isPending)}</span>;
}

export function App() {
  return (
    <ScopeProvider scope={scope}>
      <Counter />
    </ScopeProvider>
  );
}
```

See the [API reference](https://github.com/kjmin-dev/zwire/blob/main/docs/API.md#71-zwirereact) for full documentation.
