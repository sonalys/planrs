<script lang="ts">
  import type { EmojiDrawer } from '@/lib/components/common/emojiDrawer.svelte'

  interface Props {
    drawer: EmojiDrawer
    onpick: (emoji: string) => void
  }

  let { drawer, onpick }: Props = $props()
</script>

{#if drawer.open}
  {@const open = drawer.open}
  {#await import('@/lib/components/common/EmojiPicker.svelte') then { default: EmojiPicker }}
    <EmojiPicker
      x={open.x}
      y={open.y}
      onpick={onpick}
      onclose={() => drawer.close()}
    />
  {/await}
{/if}
