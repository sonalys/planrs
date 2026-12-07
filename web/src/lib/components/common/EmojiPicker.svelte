<script lang="ts">
  import { onMount, tick } from 'svelte'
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
  let popover = $state<HTMLDivElement | null>(null)
  let removeButton = $state<HTMLButtonElement | null>(null)

  onMount(() => {
    if (!host) return
    let disposed = false
    const picker = new Picker({ dataSource: emojiDataUrl })
    picker.style.width = 'min(336px, calc(100vw - 16px))'
    picker.style.height = 'min(380px, calc(100vh - 56px))'
    const handleEmojiClick = (event: Event) => {
      const detail = (event as CustomEvent<{ unicode?: string }>).detail
      if (detail?.unicode) onpick(detail.unicode)
    }
    picker.addEventListener('emoji-click', handleEmojiClick)
    host.appendChild(picker)

    // FR-ASSISTIVE-017: move focus into the picker's shadow-DOM search input on
    // open so typing filters immediately (including when opened via `:` in title).
    const focusSearch = (): boolean => {
      if (disposed) return true
      const input = picker.shadowRoot?.querySelector<HTMLInputElement>('input')
      if (!input) return false
      input.focus()
      return true
    }
    let frame = 0
    void tick().then(() => {
      if (focusSearch()) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (focusSearch()) return
        if (!disposed) (removeButton ?? popover)?.focus()
      })
    })

    return () => {
      disposed = true
      if (frame !== 0) cancelAnimationFrame(frame)
      picker.removeEventListener('emoji-click', handleEmojiClick)
      picker.remove()
    }
  })

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    onclose()
  }
</script>

<button
  type="button"
  class="emoji-picker-backdrop"
  aria-label="Close emoji picker"
  onclick={onclose}
></button>
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="emoji-picker-popover"
  bind:this={popover}
  style={`left: ${x}px; top: ${y}px`}
  role="dialog"
  tabindex="-1"
  aria-label="Choose an icon"
  onkeydown={handleKeydown}
>
  <div class="emoji-picker-host" bind:this={host}></div>
  <div class="emoji-picker-footer">
    <button
      type="button"
      class="emoji-picker-remove"
      bind:this={removeButton}
      onclick={() => onpick('')}
    >
      Remove icon
    </button>
  </div>
</div>
