<script lang="ts">
  import SidebarMenuButton from '../lib/components/navigation/SidebarMenuButton.svelte'

  interface Props {
    onopen: (event: MouseEvent) => void
    onrowclick: () => void
  }

  let { onopen, onrowclick }: Props = $props()
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="page-row"
  role="group"
  onclick={onrowclick}
  onkeydown={(event) => {
    if (event.key === 'Enter') onrowclick()
  }}
>
  <SidebarMenuButton
    label="Page menu for Roadmap"
    title="Page menu"
    {onopen}
  />
</div>
