<script>
  import { provideScope } from '@zwire/svelte';

  let { scope, mode, children } = $props();
  provideScope(() => scope, { mode });
</script>

{#key scope}
  {@render children?.()}
{/key}
