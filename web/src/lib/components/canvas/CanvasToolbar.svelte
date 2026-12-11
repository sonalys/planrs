<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    CANVAS_ARROW_STYLES,
    type CanvasArrowStyle,
  } from '@/lib/models/canvas/canvas'
  import type { CanvasBlockKind } from '@/lib/models/canvas/canvasBlock'
  import type { Tool } from './canvasGestures'
  import { ADD_PAGE_KEY, TOOLS } from './canvasKeyboard'
  import CanvasInsertMenu from './CanvasInsertMenu.svelte'

  interface Props {
    uid: string
    canWrite: boolean
    tool: Tool
    arrowStyle: CanvasArrowStyle
    arrowBendOpen: boolean
    hasInsert: boolean
    onChooseTool: (tool: Tool) => void
    onChooseArrowStyle: (style: CanvasArrowStyle) => void
    onCloseArrowBend: () => void
    onAddFromPage: () => void
    onInsert: (kind: CanvasBlockKind) => void
    onFocusSurface: () => void
  }

  let {
    uid,
    canWrite,
    tool,
    arrowStyle,
    arrowBendOpen,
    hasInsert,
    onChooseTool,
    onChooseArrowStyle,
    onCloseArrowBend,
    onAddFromPage,
    onInsert,
    onFocusSurface,
  }: Props = $props()

  const POPOVER =
    typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype
  const ANCHOR_POS =
    typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end')

  const arrowAnchorName = $derived(
    `--canvas-arrow-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
  )
  const activeArrowMeta = $derived(
    CANVAS_ARROW_STYLES.find((entry) => entry.value === arrowStyle) ??
      CANVAS_ARROW_STYLES[2],
  )

  let insertMenuRef = $state<CanvasInsertMenu | null>(null)
  let arrowBtnEl = $state<HTMLButtonElement | null>(null)
  let arrowMenuEl = $state<HTMLDivElement | null>(null)

  export function openInsertMenu(fromKey: boolean): void {
    insertMenuRef?.openFromKeyboard(fromKey)
  }

  function placeArrowMenu(): void {
    if (ANCHOR_POS || !arrowMenuEl || !arrowBtnEl) return
    const rect = arrowBtnEl.getBoundingClientRect()
    const width = arrowMenuEl.offsetWidth || 156
    const height = arrowMenuEl.offsetHeight || 112
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const below = rect.bottom + 6
    const top =
      below + height > window.innerHeight - 8
        ? Math.max(8, rect.top - 6 - height)
        : below
    arrowMenuEl.style.left = `${left}px`
    arrowMenuEl.style.top = `${top}px`
  }

  function arrowMenuItems(): HTMLButtonElement[] {
    if (!arrowMenuEl) return []
    return [...arrowMenuEl.querySelectorAll<HTMLButtonElement>('button')]
  }

  function handleArrowTriggerKeydown(event: KeyboardEvent): void {
    if (event.key !== 'ArrowDown') return
    if (!arrowBendOpen) return
    event.preventDefault()
    event.stopPropagation()
    const items = arrowMenuItems()
    const active = items.find((btn) => btn.getAttribute('aria-checked') === 'true')
    ;(active ?? items[0])?.focus({ preventScroll: true })
  }

  function handleArrowMenuKeydown(event: KeyboardEvent): void {
    const items = arrowMenuItems()
    if (items.length === 0) return
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      event.preventDefault()
      event.stopPropagation()
      const last = items.length - 1
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? last
            : current < 0
              ? 0
              : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) %
                items.length
      items[next]?.focus({ preventScroll: true })
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCloseArrowBend()
      arrowBtnEl?.focus({ preventScroll: true })
      return
    }
    if (event.key === 'Tab') {
      onCloseArrowBend()
    }
  }

  function handleArrowMenuFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null
    if (!next || arrowMenuEl?.contains(next) || arrowBtnEl?.contains(next)) {
      return
    }
    onCloseArrowBend()
  }

  // Sync top-layer popover visibility with `arrowBendOpen` so `.canvas-toolbar`'s
  // horizontal scroll clipping never cuts off the bend chooser (FR-CANVAS-228).
  $effect(() => {
    const node = arrowMenuEl
    if (!node) return
    if (POPOVER) {
      const el = node as HTMLDivElement & {
        showPopover?: () => void
        hidePopover?: () => void
      }
      try {
        if (arrowBendOpen) {
          el.showPopover?.()
          placeArrowMenu()
        } else {
          el.hidePopover?.()
        }
      } catch {
        // Already open/closed in this environment.
      }
    } else if (arrowBendOpen) {
      placeArrowMenu()
    }
  })

  $effect(() => {
    if (!arrowBendOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (arrowMenuEl?.contains(target) || arrowBtnEl?.contains(target)) return
      onCloseArrowBend()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  })
</script>

<div class="canvas-toolbar" role="toolbar" aria-label="Canvas tools">
  {#each TOOLS as entry (entry.tool)}
    {#if canWrite || entry.tool === 'hand' || entry.tool === 'select'}
      {#if entry.tool === 'arrow'}
        <button
          bind:this={arrowBtnEl}
          type="button"
          class="canvas-tool canvas-tool-arrow"
          class:active={tool === 'arrow'}
          aria-pressed={tool === 'arrow'}
          aria-haspopup="menu"
          aria-expanded={arrowBendOpen}
          aria-label="Arrow"
          title={`Arrow (${activeArrowMeta.shortLabel}) — A or 5 · Click again for bend style`}
          data-canvas-tool="arrow"
          style:anchor-name={arrowAnchorName}
          onkeydown={handleArrowTriggerKeydown}
          onclick={() => onChooseTool('arrow')}
        >
          <Icon name={activeArrowMeta.icon} />
          <!-- FR-CANVAS-169: the key that chooses it. -->
          <span class="canvas-tool-key" aria-hidden="true">
            {entry.digit ?? entry.key.toUpperCase()}
          </span>
        </button>
      {:else}
        <button
          type="button"
          class="canvas-tool"
          class:active={tool === entry.tool}
          aria-pressed={tool === entry.tool}
          aria-label={entry.label}
          title={`${entry.label} — ${entry.key.toUpperCase()}${entry.digit ? ` or ${entry.digit}` : ''}`}
          data-canvas-tool={entry.tool}
          onclick={() => onChooseTool(entry.tool)}
        >
          <Icon name={entry.tool === 'select' ? 'pointer' : entry.tool} />
          <!-- FR-CANVAS-169: the key that chooses it; the hand has no number. -->
          <span class="canvas-tool-key" aria-hidden="true">
            {entry.digit ?? entry.key.toUpperCase()}
          </span>
        </button>
      {/if}
    {/if}
  {/each}
  {#if canWrite}
    <span class="canvas-toolbar-divider" aria-hidden="true"></span>
    <button
      type="button"
      class="canvas-tool"
      aria-label="Add an object from a page"
      title={`Add an object from a page — ${ADD_PAGE_KEY}`}
      data-canvas-add-page
      onclick={onAddFromPage}
    >
      <Icon name="page" size={16} />
      <span class="canvas-tool-key" aria-hidden="true">{ADD_PAGE_KEY}</span>
    </button>
    {#if hasInsert}
      <CanvasInsertMenu
        bind:this={insertMenuRef}
        {uid}
        onChoose={onInsert}
        {onFocusSurface}
      />
    {/if}
  {/if}
</div>

{#if canWrite && arrowBendOpen}
  <!-- FR-CANVAS-228: bend style chooser opened by clicking Arrow twice or pressing A/5. -->
  <div
    bind:this={arrowMenuEl}
    class="canvas-arrow-bend-menu"
    role="menu"
    tabindex="-1"
    aria-label="Arrow bend"
    popover={POPOVER ? 'manual' : undefined}
    style:position-anchor={arrowAnchorName}
    onkeydown={handleArrowMenuKeydown}
    onfocusout={handleArrowMenuFocusOut}
  >
    {#each CANVAS_ARROW_STYLES as bend (bend.value)}
      <button
        type="button"
        role="menuitemradio"
        aria-checked={arrowStyle === bend.value}
        class:active={arrowStyle === bend.value}
        data-canvas-arrow-style={bend.value}
        onclick={() => onChooseArrowStyle(bend.value)}
      >
        <Icon name={bend.icon} size={16} />
        <span>{bend.shortLabel}</span>
        <kbd>{bend.key}</kbd>
      </button>
    {/each}
  </div>
{/if}
