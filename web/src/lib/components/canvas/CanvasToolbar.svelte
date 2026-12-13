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
    nextPanelOpen: boolean
    hasInsert: boolean
    onChooseTool: (tool: Tool) => void
    onAddFromPage: () => void
    onInsert: (kind: CanvasBlockKind) => void
    onOpenInsertMenu?: () => void
    onFocusSurface: () => void
  }

  let {
    uid,
    canWrite,
    tool,
    arrowStyle,
    nextPanelOpen,
    hasInsert,
    onChooseTool,
    onAddFromPage,
    onInsert,
    onOpenInsertMenu,
    onFocusSurface,
  }: Props = $props()

  const anchorPrefix = $derived(
    `--canvas-tool-${uid.replace(/[^a-zA-Z0-9_-]/g, '')}`,
  )
  const activeArrowMeta = $derived(
    CANVAS_ARROW_STYLES.find((entry) => entry.value === arrowStyle) ??
      CANVAS_ARROW_STYLES[2],
  )

  let insertMenuRef = $state<CanvasInsertMenu | null>(null)

  export function openInsertMenu(fromKey: boolean): void {
    insertMenuRef?.openFromKeyboard(fromKey)
  }

  function hasPresetPopup(candidate: Tool): boolean {
    return (
      candidate === 'rectangle' ||
      candidate === 'ellipse' ||
      candidate === 'diamond' ||
      candidate === 'arrow' ||
      candidate === 'text'
    )
  }

  // FR-CANVAS-255: visible corner keycaps already show the shortcut on each
  // tool button, so keep hover tooltips focused on the tool name (and preset hint).
  function toolTitle(entry: (typeof TOOLS)[number]): string {
    const base =
      entry.tool === 'arrow'
        ? `Arrow (${activeArrowMeta.shortLabel})`
        : entry.label
    if (!hasPresetPopup(entry.tool) || tool !== entry.tool) return base
    return `${base} · Click again ${nextPanelOpen ? 'to close style' : 'for style'}`
  }

  function toolKeyShortcuts(entry: (typeof TOOLS)[number]): string {
    return entry.digit ? `${entry.key} ${entry.digit}` : entry.key
  }
</script>

<div class="canvas-toolbar" role="toolbar" aria-label="Canvas tools">
  {#each TOOLS as entry (entry.tool)}
    {#if canWrite || entry.tool === 'hand' || entry.tool === 'select'}
      {@const supportsPreset = hasPresetPopup(entry.tool)}
      {@const isActive = tool === entry.tool}
      <button
        type="button"
        class="canvas-tool"
        class:canvas-tool-arrow={entry.tool === 'arrow'}
        class:active={isActive}
        aria-pressed={isActive}
        aria-expanded={supportsPreset && isActive ? nextPanelOpen : undefined}
        aria-label={entry.label}
        aria-keyshortcuts={toolKeyShortcuts(entry)}
        title={toolTitle(entry)}
        data-canvas-tool={entry.tool}
        style:anchor-name={supportsPreset
          ? `${anchorPrefix}-${entry.tool}`
          : undefined}
        onclick={() => onChooseTool(entry.tool)}
      >
        <Icon
          name={entry.tool === 'select'
            ? 'pointer'
            : entry.tool === 'arrow'
              ? activeArrowMeta.icon
              : entry.tool}
        />
        <!-- FR-CANVAS-169: the key that chooses it; the hand has no number. -->
        <span class="canvas-tool-key" aria-hidden="true">
          {entry.digit ?? entry.key.toUpperCase()}
        </span>
      </button>
    {/if}
  {/each}
  {#if canWrite}
    <span class="canvas-toolbar-divider" aria-hidden="true"></span>
    <button
      type="button"
      class="canvas-tool"
      aria-label="Add an object from a page"
      aria-keyshortcuts={ADD_PAGE_KEY}
      title="Add an object from a page"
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
        onOpen={onOpenInsertMenu}
        {onFocusSurface}
      />
    {/if}
  {/if}
</div>
