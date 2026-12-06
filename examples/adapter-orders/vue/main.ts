import { createApp, h } from 'vue';
import { ScopeProvider } from '@zwire/vue';
import { HydrationBoundary } from '@zwire/vue/protocol';
import type { MountOptions } from '../shared/model.ts';
import App from './App.vue';

export function mount(container: Element, { board, state }: MountOptions): () => void {
  // Without a `scope` prop the provider creates a scope and disposes it on unmount.
  const app = createApp({
    render: () =>
      h(ScopeProvider, null, () => h(HydrationBoundary, { state }, () => h(App, { board }))),
  });
  app.mount(container);
  return () => app.unmount();
}

export { createServer, defineBoard } from '../shared/model.ts';
