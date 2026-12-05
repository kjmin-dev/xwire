<script>
  import { provideScope } from '@zwire/svelte';

  let { scope, children } = $props();
  provideScope(() => scope);
</script>

{#key scope}
  {@render children?.()}
{/key}
