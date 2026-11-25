<script lang="ts">
  import { onMount } from 'svelte'
  import Picker from 'emoji-picker-element/picker'
  import emojiDataUrl from 'emoji-picker-element-data/en/emojibase/data.json?url'

  interface Props {
    x: number
    y: number
    onpick: (emoji: string) => void
    onclose: () => void
  }

  let { x, y, onpick, onclose }: Props = $props()
  let host = $state<HTMLDivElement | null>(null)

  onMount(() => {
    if (!host) return
    const picker = new Picker({ dataSource: emojiDataUrl })
    picker.style.width = 'min(336px, calc(100vw - 16px))'
    picker.style.height = 'min(420px, calc(100vh - 16px))'
    const handleEmojiClick = (event: Event) => {
      const detail = (event as CustomEvent<{ unicode?: string }>).detail
      if (detail?.unicode) onpick(detail.unicode)
    }
    picker.addEventListener('emoji-click', handleEmojiClick)
    host.appendChild(picker)
    return () => {
      picker.removeEventListener('emoji-click', handleEmojiClick)
      picker.remove()
    }
  })
</script>

<button
  type="button"
  class="emoji-picker-backdrop"
  aria-label="Close emoji picker"
  onclick={onclose}
></button>
<div
  class="emoji-picker-popover"
  style={`left: ${x}px; top: ${y}px`}
  role="dialog"
  aria-label="Choose an icon"
>
  <div class="emoji-picker-host" bind:this={host}></div>
</div>
