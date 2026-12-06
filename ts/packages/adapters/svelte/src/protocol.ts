import type { ReactiveScope } from '@zwire/core';
import { hydrate, type HydratedState } from '@zwire/core/protocol';
import { useScope, type HookOptions } from './index.ts';

const APPLIED = /* @__PURE__ */ new WeakMap<ReactiveScope, WeakSet<HydratedState>>();

/**
 * Hydrates the active scope from a dehydrated snapshot, synchronously and before descendants
 * read. The same snapshot object is applied to a scope at most once. In the component that also
 * provides the scope, pass it explicitly: `useHydrate(state, { scope: provideScope() })`.
 */
export function useHydrate(state: HydratedState | undefined, options?: HookOptions): void {
  if (state === undefined) return;
  const scope = options?.scope ?? useScope();
  let seen = APPLIED.get(scope);
  if (seen === undefined) APPLIED.set(scope, (seen = new WeakSet()));
  if (seen.has(state)) return;
  seen.add(state);
  hydrate(scope, state);
}
