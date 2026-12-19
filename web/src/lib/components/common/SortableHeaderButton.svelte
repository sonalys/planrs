<script lang="ts">
  import SortIndicator from "./SortIndicator.svelte";

  interface Props {
    label: string;
    class?: string;
    size?: number;
    onclick: () => void;
  }

  let { label, class: className = "", size = 13, onclick }: Props = $props();

  const sortButtonAttrs: Record<string, string> = {
    "aria-description": "Sortable",
  };
</script>

<button
  type="button"
  class={`sortable-header ${className}`.trim()}
  {...sortButtonAttrs}
  {onclick}
>
  <SortIndicator {size} />
  <span>{label}</span>
</button>
