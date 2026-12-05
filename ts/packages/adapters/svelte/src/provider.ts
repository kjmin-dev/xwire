import type { ReactiveScope } from '@zwire/core';
import type { Component, Snippet } from 'svelte';
import Provider from './ScopeProvider.svelte';

export interface ScopeProviderProps {
  scope: ReactiveScope;
  children?: Snippet;
}

const ScopeProvider: Component<ScopeProviderProps> = Provider;
export default ScopeProvider;
