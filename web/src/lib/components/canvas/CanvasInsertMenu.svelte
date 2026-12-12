<script lang="ts" module>
  import type { IconName } from '@/lib/components/common/icons'
  import type { CanvasBlockKind } from '@/lib/models/canvas/canvasBlock'

  // FR-CANVAS-173: the Insert menu is a popover where the browser has them,
  // opened by an invoker command where it has those, and moved through with
  // a focus group where it has one; otherwise script does each.
  const POPOVER =
    typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype
  const INVOKERS =
    typeof HTMLButtonElement !== 'undefined' &&
    'command' in HTMLButtonElement.prototype
  const FOCUSGROUP =
    typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype

  export const BLOCK_ICONS: Record<CanvasBlockKind, IconName> = {
    image: 'image',
    link: 'link',
    table: 'table',
    checklist: 'checklist',
    view: 'block-view',
    list: 'list',
    dict: 'dict',
  }
</script>

<script lang="ts">
  import { flushSync } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    CANVAS_BLOCK_KINDS,
    CANVAS_BLOCK_LABELS,
  } from '@/lib/models/canvas/canvasBlock'
  import { INSERT_KEY } from './canvasKeyboard'

  interface Props {
    uid: string
    onChoose: (kind: CanvasBlockKind) => void
    onFocusSurface: () => void
    onOpen?: () => void
  }

  let { uid, onChoose, onFocusSurface, onOpen }: Props = $props()

  const insertTriggerId = $derived(`${uid}-insert`)
  const insertMenuId = $derived(`${uid}-insert-menu`)
  // The trigger opens the menu with the browser's own command where it can.
  const insertTriggerAttributes = $derived<Record<string, string>>(
    INVOKERS
      ? { commandfor: insertMenuId, command: 'toggle-popover' }
      : POPOVER
        ? { popovertarget: insertMenuId }
        : {},
  )
  const FOCUSGROUP_ATTRIBUTES: Record<string, string> = {
    focusgroup: 'menu nomemory',
  }

  let insertMenu = $state<HTMLDivElement | null>(null)
  let insertTrigger = $state<HTMLButtonElement | null>(null)
  let insertOpen = $state(false)
  let insertEnter = false
  let insertFromKey = false

  // FR-CANVAS-173: the menu's state follows the popover's, and a keyboard
  // open moves the focus to its first item.
  $effect(() => {
    const node = insertMenu
    if (!node) return
    const toggled = (event: Event) => {
      const open = (event as Event & { newState?: string }).newState === 'open'
      insertOpen = open
      if (!open) return
      onOpen?.()
      placeInsertMenu()
      if (insertEnter) insertItems()[0]?.focus({ preventScroll: true })
      insertEnter = false
    }
    node.addEventListener('toggle', toggled)
    return () => node.removeEventListener('toggle', toggled)
  })

  // Without popovers, a press outside the open menu closes it.
  $effect(() => {
    if (POPOVER || !insertOpen) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (insertMenu?.contains(target) || insertTrigger?.contains(target)) return
      insertOpen = false
    }
    window.addEventListener('pointerdown', outside, true)
    return () => window.removeEventListener('pointerdown', outside, true)
  })

  function insertItems(): HTMLButtonElement[] {
    return [
      ...(insertMenu?.querySelectorAll<HTMLButtonElement>(
        '[data-canvas-insert-kind]',
      ) ?? []),
    ]
  }

  /** Below its button, where the browser cannot anchor it there itself. */
  function placeInsertMenu(): void {
    const node = insertMenu
    const trigger = insertTrigger
    if (!node || !trigger || !POPOVER) return
    if (typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end')) {
      return
    }
    const at = trigger.getBoundingClientRect()
    const left = Math.max(
      8,
      Math.min(at.left, window.innerWidth - node.offsetWidth - 8),
    )
    const below = at.bottom + 6
    const top =
      below + node.offsetHeight > window.innerHeight - 8
        ? Math.max(8, at.top - 6 - node.offsetHeight)
        : below
    node.style.left = `${left}px`
    node.style.top = `${top}px`
  }

  function setInsertOpen(open: boolean): void {
    if (!POPOVER) {
      insertOpen = open
      if (open) onOpen?.()
      if (open && insertEnter) {
        insertEnter = false
        // Shown first, so its first item can take the focus.
        flushSync()
        insertItems()[0]?.focus({ preventScroll: true })
      }
      return
    }
    const node = insertMenu as
      | (HTMLDivElement & { showPopover(options?: unknown): void })
      | null
    try {
      if (open) node?.showPopover({ source: insertTrigger })
      else node?.hidePopover()
    } catch {
      // Already open or already closed.
    }
  }

  /** Open the menu from the keyboard: its first item takes the focus. */
  export function openFromKeyboard(fromKey: boolean): void {
    insertEnter = true
    insertFromKey = fromKey
    setInsertOpen(true)
  }

  function closeInsertMenu(refocus: 'surface' | 'trigger' | null): void {
    setInsertOpen(false)
    if (refocus === 'surface') onFocusSurface()
    else if (refocus === 'trigger') insertTrigger?.focus({ preventScroll: true })
  }

  function chooseInsert(kind: CanvasBlockKind): void {
    closeInsertMenu('surface')
    // FR-CANVAS-173: centred in the middle of the view. Called while the
    // click is handled, so an image can still open the file picker.
    onChoose(kind)
  }

  function handleInsertTriggerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ' ') {
      // The browser opens it with a click; the click enters it.
      insertEnter = true
      insertFromKey = false
      return
    }
    if (event.key !== 'ArrowDown') return
    event.preventDefault()
    event.stopPropagation()
    if (insertOpen) {
      insertItems()[0]?.focus({ preventScroll: true })
      return
    }
    insertEnter = true
    insertFromKey = false
    if (POPOVER) insertTrigger?.click()
    else setInsertOpen(true)
  }

  function handleInsertTriggerClick(): void {
    // The browser toggles the popover itself where it has them.
    if (POPOVER) return
    if (!insertOpen) insertFromKey = false
    setInsertOpen(!insertOpen)
  }

  function handleInsertKeydown(event: KeyboardEvent): void {
    const items = insertItems()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const roving =
      event.key === 'Home' ||
      event.key === 'End' ||
      (!FOCUSGROUP && (event.key === 'ArrowDown' || event.key === 'ArrowUp'))
    if (roving && current >= 0) {
      event.preventDefault()
      event.stopPropagation()
      const last = items.length - 1
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? last
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) %
              items.length
      items[next]?.focus({ preventScroll: true })
      return
    }
    if (event.key === 'Escape') {
      event.stopPropagation()
      // A popover closes itself on Escape and gives the focus back.
      if (POPOVER) return
      event.preventDefault()
      closeInsertMenu(insertFromKey ? 'surface' : 'trigger')
      return
    }
    if (event.key === 'Tab' && !POPOVER) setInsertOpen(false)
  }

  /** Tabbing out of the menu closes it, as every menu does. */
  function handleInsertFocusout(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null
    if (!next || insertMenu?.contains(next) || insertTrigger?.contains(next)) {
      return
    }
    setInsertOpen(false)
  }

  /** Hover and focus are one item. */
  function hoverInsertItem(event: PointerEvent): void {
    const item = event.currentTarget as HTMLButtonElement
    if (event.pointerType === 'mouse' && document.activeElement !== item) {
      item.focus({ preventScroll: true })
    }
  }
</script>

<!-- FR-CANVAS-173: Insert, and the kinds of block object. -->
<button
  bind:this={insertTrigger}
  id={insertTriggerId}
  type="button"
  class="canvas-tool"
  class:active={insertOpen}
  aria-label="Insert"
  aria-haspopup="menu"
  aria-expanded={insertOpen}
  title={`Insert — ${INSERT_KEY}`}
  data-canvas-insert
  {...insertTriggerAttributes}
  onpointerdown={() => {
    insertEnter = false
    insertFromKey = false
  }}
  onkeydown={handleInsertTriggerKeydown}
  onclick={handleInsertTriggerClick}
>
  <Icon name="insert" size={16} />
  <span class="canvas-tool-key" aria-hidden="true">{INSERT_KEY}</span>
</button>
<div
  bind:this={insertMenu}
  id={insertMenuId}
  class="canvas-insert-menu"
  popover={POPOVER ? 'auto' : undefined}
  hidden={!POPOVER && !insertOpen}
>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="canvas-insert-items"
    {...FOCUSGROUP_ATTRIBUTES}
    role={FOCUSGROUP ? undefined : 'menu'}
    aria-labelledby={insertTriggerId}
    onkeydown={handleInsertKeydown}
    onfocusout={handleInsertFocusout}
  >
    {#each CANVAS_BLOCK_KINDS as kind (kind)}
      <button
        type="button"
        role={FOCUSGROUP ? undefined : 'menuitem'}
        data-canvas-insert-kind={kind}
        onpointermove={hoverInsertItem}
        onclick={() => chooseInsert(kind)}
      >
        <Icon name={BLOCK_ICONS[kind]} size={16} />
        <span>{CANVAS_BLOCK_LABELS[kind]}</span>
      </button>
    {/each}
  </div>
</div>
