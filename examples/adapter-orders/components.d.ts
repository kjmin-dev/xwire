// The `.vue` and `.svelte` sources are compiled by build.mjs; these declarations let the
// TypeScript entry points import them.
declare module '*.vue' {
  import type { Component } from 'vue';
  const component: Component;
  export default component;
}

declare module '*.svelte' {
  import type { Component } from 'svelte';
  const component: Component<any>;
  export default component;
}
