<script lang="ts" module>
  import type { IconName } from '@/lib/components/common/icons'
  import type { CanvasBlockKind } from '@/lib/models/canvas/canvasBlock'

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
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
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

  let insertTrigger = $state<HTMLButtonElement | null>(null)
  let insertMenuEl = $state<HTMLDivElement | null>(null)
  let insertOpen = $state(false)
  let insertEnter = $state(false)
  let insertFromKey = $state(false)

  /** Open the menu from the keyboard: its first item takes the focus. */
  export function openFromKeyboard(fromKey: boolean): void {
    insertEnter = true
    insertFromKey = fromKey
    if (!insertOpen) {
      insertOpen = true
      onOpen?.()
    } else {
      insertMenuEl
        ?.querySelector<HTMLButtonElement>('[data-canvas-insert-kind]')
        ?.focus({ preventScroll: true })
    }
  }

  function toggleMenu(fromKeyboard: boolean): void {
    if (insertOpen) {
      insertOpen = false
      return
    }
    insertEnter = fromKeyboard
    insertFromKey = false
    insertOpen = true
    onOpen?.()
  }

  function chooseInsert(kind: CanvasBlockKind): void {
    insertOpen = false
    onFocusSurface()
    // FR-CANVAS-173: centred in the middle of the view. Called while the
    // click is handled, so an image can still open the file picker.
    onChoose(kind)
  }

  function handleTriggerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' || event.key === ' ') {
      insertEnter = true
      insertFromKey = false
      return
    }
    if (event.key !== 'ArrowDown') return
    event.preventDefault()
    event.stopPropagation()
    if (insertOpen) {
      insertMenuEl
        ?.querySelector<HTMLButtonElement>('[data-canvas-insert-kind]')
        ?.focus({ preventScroll: true })
      return
    }
    toggleMenu(true)
  }
</script>

<!-- FR-CANVAS-173, FR-ASSISTIVE-023: Insert, and the kinds of block object. -->
<button
  bind:this={insertTrigger}
  id={insertTriggerId}
  type="button"
  class="canvas-tool"
  class:active={insertOpen}
  aria-label="Insert"
  aria-keyshortcuts={INSERT_KEY}
  aria-haspopup="menu"
  aria-expanded={insertOpen}
  aria-controls={insertOpen ? insertMenuId : undefined}
  title="Insert"
  data-canvas-insert
  onpointerdown={() => {
    insertEnter = false
    insertFromKey = false
  }}
  onkeydown={handleTriggerKeydown}
  onclick={(event) => toggleMenu(event.detail === 0)}
>
  <Icon name="insert" size={16} />
  <span class="canvas-tool-key" aria-hidden="true">{INSERT_KEY}</span>
</button>
{#if insertOpen}
  <FloatingMenu
    bind:element={insertMenuEl}
    id={insertMenuId}
    class="canvas-insert-menu"
    anchor={insertTrigger}
    placement="bottom-start"
    gap={6}
    mode="menu"
    initialFocus={insertEnter ? 'first' : 'none'}
    restoreFocus={insertFromKey ? 'none' : 'escape'}
    ariaLabelledBy={insertTriggerId}
    onclose={(reason) => {
      insertOpen = false
      if (reason === 'escape' && insertFromKey) {
        onFocusSurface()
      }
    }}
  >
    <div class="canvas-insert-items">
      {#each CANVAS_BLOCK_KINDS as kind (kind)}
        <button
          type="button"
          role="menuitem"
          data-canvas-insert-kind={kind}
          onclick={() => chooseInsert(kind)}
        >
          <Icon name={BLOCK_ICONS[kind]} size={16} />
          <span>{CANVAS_BLOCK_LABELS[kind]}</span>
        </button>
      {/each}
    </div>
  </FloatingMenu>
{/if}
