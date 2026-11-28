<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'

  interface Props {
    label: string
    title: string
    onopen: (event: MouseEvent) => void
  }

  let { label, title, onopen }: Props = $props()
</script>

<button
  type="button"
  class="page-list-menu"
  {title}
  aria-label={label}
  onclick={(event) => {
    event.preventDefault()
    event.stopPropagation()
    onopen(event)
  }}
>
  <Icon name="more" />
</button>
