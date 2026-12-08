<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { CanvasBlockKind } from '@/lib/models/canvas/canvasBlock'
  import type { Tool } from './canvasGestures'
  import { ADD_PAGE_KEY, TOOLS } from './canvasKeyboard'
  import CanvasInsertMenu from './CanvasInsertMenu.svelte'

  interface Props {
    uid: string
    canWrite: boolean
    tool: Tool
    hasInsert: boolean
    onChooseTool: (tool: Tool) => void
    onAddFromPage: () => void
    onInsert: (kind: CanvasBlockKind) => void
    onFocusSurface: () => void
  }

  let {
    uid,
    canWrite,
    tool,
    hasInsert,
    onChooseTool,
    onAddFromPage,
    onInsert,
    onFocusSurface,
  }: Props = $props()

  let insertMenuRef = $state<CanvasInsertMenu | null>(null)

  export function openInsertMenu(fromKey: boolean): void {
    insertMenuRef?.openFromKeyboard(fromKey)
  }
</script>

<div class="canvas-toolbar" role="toolbar" aria-label="Canvas tools">
  {#each TOOLS as entry (entry.tool)}
    {#if canWrite || entry.tool === 'hand' || entry.tool === 'select'}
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
