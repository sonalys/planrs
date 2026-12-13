<script lang="ts">
  import type { EmojiDrawer } from '@/lib/app/core/emojiDrawer.svelte'

  interface Props {
    drawer: EmojiDrawer
    showRemove?: boolean
    onpick: (emoji: string) => void
  }

  let { drawer, showRemove = true, onpick }: Props = $props()
</script>

{#if drawer.open}
  {@const open = drawer.open}
  {#await import('@/lib/components/common/EmojiPicker.svelte') then { default: EmojiPicker }}
    <EmojiPicker
      anchor={open.anchor ?? null}
      x={open.x}
      y={open.y}
      {showRemove}
      onpick={onpick}
      onclose={() => drawer.close()}
    />
  {/await}
{/if}
