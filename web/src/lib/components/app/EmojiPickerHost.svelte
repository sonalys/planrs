<script lang="ts">
  import type { EmojiDrawer } from '@/lib/app/core/emojiDrawer.svelte'
  import { lazyEmojiPicker } from './lazyRoutes'

  interface Props {
    drawer: EmojiDrawer
    showRemove?: boolean
    onpick: (emoji: string) => void
  }

  let { drawer, showRemove = true, onpick }: Props = $props()

  const open = $derived(drawer.open)
  const EmojiPicker = $derived(open ? lazyEmojiPicker.get() : null)
</script>

{#if open && EmojiPicker}
  <EmojiPicker
    anchor={open?.anchor ?? null}
    x={open?.x ?? 0}
    y={open?.y ?? 0}
    {showRemove}
    onpick={onpick}
    onclose={() => drawer.close()}
  />
{/if}
