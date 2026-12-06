<script>
  import { provideScope } from '@zwire/svelte';
  import { useHydrate } from '@zwire/svelte/protocol';
  import App from './App.svelte';

  let { board, state } = $props();

  // provideScope() creates a scope for this subtree, disposes it with the component, and
  // returns it so the same component can hydrate it before any child reads.
  useHydrate(state, { scope: provideScope() });
</script>

<App {board} />
