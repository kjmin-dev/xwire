# `@xwire/react`

React 18 / 19 Compiler-safe hooks and concurrent selector adapter for [`@xwire/core`](https://www.npmjs.com/package/@xwire/core).

## Install

```bash
npm install @xwire/core @xwire/react
```

## Usage

```tsx
import { atom, createScope } from '@xwire/core';
import { ScopeProvider, useDeferredSignal, useSelector, useSignal } from '@xwire/react';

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

See the [API reference](https://github.com/kjmin-dev/xwire/blob/main/docs/API.md#9-xwirereact) for full documentation.
