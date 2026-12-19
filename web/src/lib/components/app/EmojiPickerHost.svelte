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
</script>

{#if open}
  {@const EmojiPicker = lazyEmojiPicker.get()}
  {#if EmojiPicker}
    <EmojiPicker
      anchor={open.anchor ?? null}
      x={open.x}
      y={open.y}
      {showRemove}
      onpick={onpick}
      onclose={() => drawer.close()}
    />
  {/if}
{/if}
