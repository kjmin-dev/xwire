import { Window } from 'happy-dom';

const REGISTRY_KEY = Symbol.for('zwire.tests.dom');
const registry = globalThis as { [REGISTRY_KEY]?: Window };

/**
 * Side-effect module: installs a happy-dom window on `globalThis`. Client adapter scripts are
 * started with this module preloaded, so UI frameworks that capture `document` while their own
 * modules evaluate always see this window regardless of the runtime's import ordering.
 */
export const window: Window = (registry[REGISTRY_KEY] ??= new Window());

const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'SVGElement',
  'MathMLElement',
  'DocumentFragment',
  'Text',
  'Comment',
  'Event',
  'CustomEvent',
  'MutationObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

for (const key of DOM_GLOBALS) {
  const value: unknown =
    key === 'window' ? window : (window as unknown as Record<string, unknown>)[key];
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

export async function closeDom(): Promise<void> {
  await window.happyDOM.close();
}
