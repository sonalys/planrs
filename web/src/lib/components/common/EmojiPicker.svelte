<script lang="ts">
  import { tick } from 'svelte'
  import Picker from 'emoji-picker-element/picker'
  import emojiDataUrl from 'emoji-picker-element-data/en/emojibase/data.json?url'
  import FloatingMenu from './FloatingMenu.svelte'

  interface Props {
    x: number
    y: number
    anchor?: HTMLElement | null
    showRemove?: boolean
    ariaLabel?: string
    onpick: (emoji: string) => void
    onclose: () => void
  }

  let {
    x,
    y,
    anchor = null,
    showRemove = true,
    ariaLabel = 'Choose an emoji',
    onpick,
    onclose,
  }: Props = $props()
  let portalEl = $state<HTMLDivElement | null>(null)
  let portaled = $state(false)
  let host = $state<HTMLDivElement | null>(null)
  let popover = $state<HTMLDivElement | null>(null)
  let removeButton = $state<HTMLButtonElement | null>(null)
  let disposed = false
  let focusFrame = 0

  function cancelPendingFocus(): void {
    disposed = true
    if (focusFrame !== 0) {
      cancelAnimationFrame(focusFrame)
      focusFrame = 0
    }
  }

  // FR-ASSISTIVE-025: Portal the host wrapper into document.body BEFORE
  // mounting <FloatingMenu> so showPopover() runs on an already-portaled node
  // (moving an open [popover] ancestor immediately hides it per the HTML spec).
  $effect.pre(() => {
    const node = portalEl
    if (!node || typeof document === 'undefined' || !document.body) return
    if (node.parentElement !== document.body) {
      document.body.appendChild(node)
    }
    portaled = true
    return () => {
      portaled = false
      node.remove()
    }
  })

  function isDarkThemeActive(): boolean {
    if (typeof document !== 'undefined') {
      const meta = document.head?.querySelector<HTMLMetaElement>(
        'meta[name="color-scheme"]',
      )
      const content = meta?.getAttribute('content')?.trim().toLowerCase()
      if (content === 'dark') return true
      if (content === 'light') return false
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function'
    ) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches
    }
    return false
  }

  $effect(() => {
    const container = host
    if (!container) return
    disposed = false
    const picker = new Picker({ dataSource: emojiDataUrl })
    picker.style.width = 'min(336px, calc(100vw - 16px))'
    picker.style.height = 'min(380px, calc(100vh - 56px))'
    // Keep the outer picker body transparent so `.floating-menu`'s frosted glass
    // shows through, while giving the floating shadow-DOM `.skintone-list` menu
    // a solid popover backing so swatches never bleed over the emoji grid.
    if (picker.shadowRoot && typeof document !== 'undefined') {
      const skinStyle = document.createElement('style')
      skinStyle.textContent =
        '.skintone-list { background: var(--popover-bg-opaque, var(--page)); border: 1px solid var(--popover-border, var(--border)); box-shadow: var(--popover-shadow, var(--shadow-md)); }'
      picker.shadowRoot.appendChild(skinStyle)
    }
    const syncTheme = (): void => {
      const dark = isDarkThemeActive()
      picker.classList.toggle('dark', dark)
      picker.classList.toggle('light', !dark)
    }
    syncTheme()
    const media =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    media?.addEventListener?.('change', syncTheme)
    const observer =
      typeof MutationObserver !== 'undefined' &&
      typeof document !== 'undefined' &&
      document.head
        ? new MutationObserver(syncTheme)
        : null
    observer?.observe(document.head, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['content', 'name'],
    })
    const handleEmojiClick = (event: Event) => {
      const detail = (event as CustomEvent<{ unicode?: string }>).detail
      if (detail?.unicode) {
        cancelPendingFocus()
        onpick(detail.unicode)
      }
    }
    picker.addEventListener('emoji-click', handleEmojiClick)
    container.appendChild(picker)

    // FR-ASSISTIVE-017: move focus into the picker's shadow-DOM search input on
    // open so typing filters immediately (including when opened via `:` in title).
    const focusSearch = (): boolean => {
      if (disposed) return true
      const input = picker.shadowRoot?.querySelector<HTMLInputElement>('input')
      if (!input) return false
      input.focus()
      return true
    }
    void tick().then(() => {
      if (focusSearch()) return
      focusFrame = requestAnimationFrame(() => {
        focusFrame = 0
        if (focusSearch()) return
        if (!disposed) (removeButton ?? popover)?.focus()
      })
    })

    return () => {
      cancelPendingFocus()
      media?.removeEventListener?.('change', syncTheme)
      observer?.disconnect()
      picker.removeEventListener('emoji-click', handleEmojiClick)
      picker.remove()
    }
  })
</script>

<div class="emoji-picker-portal" bind:this={portalEl}>
  {#if portaled}
    <FloatingMenu
      bind:element={popover}
      class="emoji-picker-popover"
      {anchor}
      point={anchor ? null : { x, y }}
      placement="bottom-start"
      gap={anchor ? 6 : 0}
      mode="dialog"
      initialFocus="none"
      restoreFocus="none"
      {ariaLabel}
      onclose={() => {
        cancelPendingFocus()
        onclose()
      }}
    >
      <div class="emoji-picker-host" bind:this={host}></div>
      {#if showRemove}
        <div class="emoji-picker-footer">
          <button
            type="button"
            class="emoji-picker-remove"
            bind:this={removeButton}
            onclick={() => {
              cancelPendingFocus()
              onpick('')
            }}
          >
            Remove emoji
          </button>
        </div>
      {/if}
    </FloatingMenu>
  {/if}
</div>
