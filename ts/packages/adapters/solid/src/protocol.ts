import {
  createComponent,
  createEffect,
  untrack,
  type Accessor,
  type Element as SolidElement,
} from 'solid-js';
import type { ReactiveScope } from '@zwire/core';
import { hydrate, type HydratedState } from '@zwire/core/protocol';
import { useScope, type HookOptions } from './index.ts';

export interface HydrationBoundaryProps {
  state: HydratedState | undefined;
  children?: SolidElement;
}

const APPLIED = /* @__PURE__ */ new WeakMap<ReactiveScope, WeakSet<HydratedState>>();

/** Applies `state` to `scope` unless that exact object was applied to it before. */
function hydrateOnce(scope: ReactiveScope, state: HydratedState | undefined): void {
  if (state === undefined) return;
  let seen = APPLIED.get(scope);
  if (seen === undefined) APPLIED.set(scope, (seen = new WeakSet()));
  if (seen.has(state)) return;
  seen.add(state);
  hydrate(scope, state);
}

/**
 * Hydrates the active scope from a dehydrated snapshot, synchronously and before descendants
 * read. Pass an accessor to apply later snapshots as they arrive.
 */
export function useHydrate(
  state: HydratedState | undefined | Accessor<HydratedState | undefined>,
  options?: HookOptions,
): void {
  const scope = options?.scope ?? useScope();
  if (typeof state !== 'function') {
    hydrateOnce(scope, state);
    return;
  }
  hydrateOnce(scope, untrack(state));
  createEffect(state, (next) => {
    hydrateOnce(scope, next);
  });
}

function Children(props: { children?: SolidElement }): SolidElement {
  return props.children;
}

/** Hydrates the scope provided by the enclosing `ScopeProvider` before rendering its children. */
export function HydrationBoundary(props: HydrationBoundaryProps): SolidElement {
  useHydrate(() => props.state);
  return createComponent(Children, {
    get children(): SolidElement {
      return props.children;
    },
  });
}
