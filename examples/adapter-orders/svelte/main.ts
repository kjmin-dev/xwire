import { mount as mountComponent, unmount } from 'svelte';
import type { MountOptions } from '../shared/model.ts';
import Root from './Root.svelte';

export function mount(container: Element, { board, state }: MountOptions): () => void {
  const instance = mountComponent(Root, { target: container, props: { board, state } });
  return () => void unmount(instance);
}

export { createServer, defineBoard } from '../shared/model.ts';
