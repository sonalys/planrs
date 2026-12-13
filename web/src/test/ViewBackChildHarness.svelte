<script lang="ts">
  import { getViewBackHost } from '@/lib/components/navigation/viewChrome.svelte'

  interface Props {
    active?: boolean
    title: string
    onback: () => void
  }

  let { active = true, title, onback }: Props = $props()

  const host = getViewBackHost()
  const backId = Symbol('harness:child-back')

  $effect(() => {
    if (!host || !active) return
    return host.register(backId, { title, action: onback })
  })
</script>

<div data-testid="nested-subview">Nested sub-view</div>
