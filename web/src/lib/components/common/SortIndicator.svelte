<script lang="ts">
  import Icon from "./Icon.svelte";

  interface Props {
    size?: number;
  }

  let { size = 13 }: Props = $props();
</script>

<span class="sort-indicator" aria-hidden="true">
  <span class="sort-icon sort-icon-idle">
    <Icon name="arrow-up-down" {size} />
  </span>
  <span class="sort-icon sort-icon-asc">
    <Icon name="arrow-up" {size} />
  </span>
  <span class="sort-icon sort-icon-desc">
    <Icon name="arrow-down" {size} />
  </span>
</span>
