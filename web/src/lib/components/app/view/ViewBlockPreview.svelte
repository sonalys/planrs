<script lang="ts">
  import { untrack } from 'svelte'
  import {
    viewSourceBlocksInside,
    viewSourceSectionContent,
  } from '@/lib/app/page/viewSources.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { IconName } from '@/lib/components/common/icons'
  import { richTextToPlainText } from '@/lib/editor/richText'
  import { canvasPaint, pathSegments } from '@/lib/models/canvas/canvas'
  import {
    CANVAS_BLOCK_BAR_HEIGHT,
    CANVAS_BLOCK_LABELS,
  } from '@/lib/models/canvas/canvasBlock'
  import type { DocumentId } from '@/lib/models/ids'
  import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
  import {
    blockCountLabel,
    blockKindLabel,
    type CanvasPreview,
    type ChecklistPreview,
    loadCanvasPreview,
    loadEntryChecklistPreview,
    loadTablePreview,
    type PreviewLimits,
    type PreviewMark,
    type TablePreview,
    textPreviewLines,
  } from '@/lib/app/page/viewPreviews'

  /**
   * FR-SECTION-078: a block of a view's source page drawn small, with what it
   * is and how much it holds. Nothing in it can be focused or changed.
   */
  interface Props {
    pageId: DocumentId
    block: PageSectionEntry
    /**
     * FR-AUTO-098: the part of the block to mark. Changing it marks another
     * part of what is drawn, and reads nothing again.
     */
    mark?: PreviewMark
    /** How much of a checklist or a table it shows; a view's few lines unless said. */
    limits?: PreviewLimits
    /**
     * The blocks inside it (a checklist's entries or a table's columns and
     * rows) when the caller holds its page; read from the view's copy of the
     * page unless said.
     */
    inside?: readonly CoreBlock[]
  }

  let { pageId, block, mark, limits, inside }: Props = $props()

  type Loaded =
    | { kind: 'checklist'; value: ChecklistPreview }
    | { kind: 'table'; value: TablePreview }
    | { kind: 'canvas'; value: CanvasPreview }

  const ICONS: Partial<Record<PageSectionEntry['type'], IconName>> = {
    text: 'text',
    checklist: 'check',
    table: 'list',
    canvas: 'rectangle',
  }

  let status = $state<'idle' | 'loading' | 'ready' | 'error'>('idle')
  let loaded = $state.raw<Loaded | null>(null)
  /** The page and block the preview shows; not reactive. */
  let shownKey = ''

  function startLoad(
    page: DocumentId,
    current: PageSectionEntry,
    held: readonly CoreBlock[] | undefined,
    limit: PreviewLimits | undefined,
  ): Promise<Loaded> | null {
    // A view's preview is read with the loaders' own limits.
    const limited = limit ? ([limit] as const) : ([] as const)
    if (current.type === 'checklist') {
      // FR-SECTION-117: its entries are blocks of its page (DR-0060), read
      // live with the page; a change to them reads the preview again. A
      // list document it names is not read (FR-CHECK-090).
      return loadEntryChecklistPreview(
        held ?? viewSourceBlocksInside(page, current.id),
        ...limited,
      ).then((value) => ({ kind: 'checklist', value }))
    }
    if (current.type === 'table') {
      // FR-SECTION-133, FR-TABLE-106: read column and row blocks live from
      // `inside` with zero per-row reads; legacy `block.table` is unread.
      return loadTablePreview(
        held ?? viewSourceBlocksInside(page, current.id),
        ...limited,
      ).then((value) => ({
        kind: 'table',
        value,
      }))
    }
    if (current.type === 'canvas') {
      // FR-CANVAS-234: read object blocks live from `inside` (zero per-object
      // document reads); legacy `block.canvas` is unread.
      return loadCanvasPreview(
        held ?? viewSourceBlocksInside(page, current.id),
      ).then((value) => ({
        kind: 'canvas',
        value,
      }))
    }
    return null
  }

  $effect(() => {
    const load = startLoad(pageId, block, inside, limits)
    const key = `${pageId}|${block.id}`
    if (!load) {
      shownKey = ''
      loaded = null
      status = 'idle'
      return
    }
    // A load that finishes after the block, the page, or the picker has
    // gone is ignored.
    let stale = false
    // A new read of the block already shown (it changed on its page) keeps
    // what is shown until the read is back, so a tick there does not flash
    // the preview.
    if (key !== shownKey || untrack(() => status) !== 'ready') {
      status = 'loading'
    }
    load.then(
      (value) => {
        if (stale) return
        shownKey = key
        loaded = value
        status = 'ready'
      },
      () => {
        if (stale) return
        shownKey = ''
        loaded = null
        status = 'error'
      },
    )
    return () => {
      stale = true
    }
  })

  const content = $derived(
    block.type === 'text' || block.type === 'heading'
      ? viewSourceSectionContent(pageId, block.id)
      : null,
  )
  const textLines = $derived(
    block.type !== 'text'
      ? []
      : content?.kind === 'text'
        ? textPreviewLines(content.doc)
        : textPreviewLines(block.value ?? ''),
  )
  const heading = $derived(
    block.type !== 'heading'
      ? null
      : content?.kind === 'heading'
        ? { level: content.level, text: content.text }
        : {
            level: block.level ?? 2,
            text: richTextToPlainText(block.value ?? ''),
          },
  )
  const checklist = $derived(loaded?.kind === 'checklist' ? loaded.value : null)
  const table = $derived(loaded?.kind === 'table' ? loaded.value : null)
  const canvas = $derived(loaded?.kind === 'canvas' ? loaded.value : null)

  const kind = $derived(blockKindLabel(block))
  const count = $derived(
    heading
      ? `Level ${heading.level}`
      : blockCountLabel(
          block,
          checklist?.total ?? null,
          table
            ? {
                columns: table.totalColumns ?? table.columns.length,
                rows: table.totalRows ?? table.rows.length,
              }
            : null,
          canvas ? (canvas.total ?? canvas.shapes.length) : null,
        ),
  )
  const icon = $derived(ICONS[block.type])
  const moreEntries = $derived(
    checklist ? checklist.total - checklist.entries.length : 0,
  )
  const moreRows = $derived(
    table ? (table.totalRows ?? table.rows.length) - table.rows.length : 0,
  )
  /*
   * FR-AUTO-098: the marked part when it is drawn. An entry or a row past
   * what is drawn marks the line saying how many more there are; a cell in
   * a column past them marks its row.
   */
  const entryDrawn = $derived.by(() => {
    const wanted = mark?.entry
    return wanted !== undefined && !!checklist?.entries.some((entry) => entry.id === wanted)
  })
  const rowDrawn = $derived.by(() => {
    const wanted = mark?.row
    return wanted !== undefined && !!table?.rowIds?.includes(wanted)
  })
  const columnDrawn = $derived.by(() => {
    const wanted = mark?.column
    return wanted !== undefined && !!table?.columnIds?.includes(wanted)
  })

  /** What the preview shows, said in words for the option's name. */
  const summary = $derived.by(() => {
    if (heading) return heading.text
    if (block.type === 'text') return textLines.join(' ') || 'Empty'
    if (checklist) return checklist.entries.map((entry) => entry.label).join(', ')
    if (table) return table.columns.join(', ')
    return ''
  })

  /** The area the miniature shows, in canvas units, with a margin. */
  const canvasFrame = $derived.by(() => {
    const bounds = canvas?.bounds
    if (!bounds) return null
    const pad = Math.max(bounds.width, bounds.height, 1) * 0.06
    return {
      x: bounds.x - pad,
      y: bounds.y - pad,
      width: Math.max(bounds.width + pad * 2, 1),
      height: Math.max(bounds.height + pad * 2, 1),
    }
  })

  /** A length in canvas units, scaled to fit the miniature. */
  const at = (value: number) => `calc(${value} * var(--unit))`
</script>

<span class="view-block-caption">
  {#if icon}
    <Icon name={icon} size={12} />
  {:else}
    <span class="view-block-glyph" aria-hidden="true">H</span>
  {/if}
  <span class="view-block-kind">{kind}</span>
  {#if count}
    <span class="view-block-count">{count}</span>
  {/if}
</span>
{#if summary}
  <span class="view-block-summary">{summary}</span>
{/if}
<div
  class={`view-block-body view-block-${block.type}`}
  aria-hidden="true"
  inert
>
  {#if heading}
    <span class={`view-block-heading level-${heading.level}`}>
      {heading.text || 'Untitled heading'}
    </span>
  {:else if block.type === 'text'}
    {#if textLines.length > 0}
      <span class="view-block-text">{textLines.join('\n')}</span>
    {:else}
      <span class="view-block-empty">Empty text</span>
    {/if}
  {:else if status === 'loading'}
    <span class="view-block-loading">
      <span class="skeleton"></span>
      <span class="skeleton"></span>
    </span>
  {:else if status === 'error'}
    <span class="view-block-empty">Preview unavailable</span>
  {:else if checklist}
    {#if checklist.entries.length === 0}
      <span class="view-block-empty">No entries</span>
    {:else}
      <div class="view-block-entries">
        {#each checklist.entries as entry (entry.id)}
          {@const marked = mark?.entry !== undefined && mark.entry === entry.id}
          <div
            class="view-block-entry"
            class:done={entry.done}
            data-marked={marked && !mark?.field ? '' : undefined}
          >
            <span
              class="view-block-check"
              data-marked={marked && mark?.field === 'checked' ? '' : undefined}
              >{entry.done ? '✓' : ''}</span
            >
            <span
              class="view-block-label"
              data-marked={marked && mark?.field === 'label' ? '' : undefined}
              >{entry.label || 'Untitled'}</span
            >
          </div>
        {/each}
      </div>
      {#if moreEntries > 0}
        <span
          class="view-block-more"
          data-marked={mark?.entry !== undefined && !entryDrawn ? '' : undefined}
          >+{moreEntries} more</span
        >
      {/if}
    {/if}
  {:else if table}
    {#if table.columns.length === 0}
      <span class="view-block-empty">No columns</span>
    {:else}
      <table class="view-block-grid">
        <thead>
          <tr>
            {#each table.columns as column, index (index)}
              <th>{column}</th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each table.rows as row, rowIndex (rowIndex)}
            {@const marked =
              mark?.row !== undefined && table.rowIds?.[rowIndex] === mark.row}
            <tr data-marked={marked && !columnDrawn ? '' : undefined}>
              {#each row as cell, cellIndex (cellIndex)}
                <td
                  data-marked={marked &&
                  columnDrawn &&
                  table.columnIds?.[cellIndex] === mark?.column
                    ? ''
                    : undefined}>{cell}</td
                >
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
      {#if moreRows > 0}
        <span
          class="view-block-more"
          data-marked={mark?.row !== undefined && !rowDrawn ? '' : undefined}
          >+{moreRows} more rows</span
        >
      {/if}
    {/if}
  {:else if canvas}
    {#if canvasFrame}
      {@const frame = canvasFrame}
      <!-- Drawn with boxes as the canvas itself is: raw SVG belongs to Icon. -->
      <div class="view-canvas-mini">
        <div
          class="view-canvas-mini-plane"
          style:--unit={`min(calc(100cqw / ${frame.width}), calc(100cqh / ${frame.height}))`}
          style:width={at(frame.width)}
          style:height={at(frame.height)}
        >
          {#each canvas.shapes as shape (shape.id)}
            {#if shape.block}
              <!-- FR-CANVAS-190: a block object is a frame with a top bar
                   naming its kind. -->
              <span
                class="view-canvas-mini-block"
                data-shape="block"
                data-block-kind={shape.block}
                style:left={at(shape.x - frame.x)}
                style:top={at(shape.y - frame.y)}
                style:width={at(shape.width)}
                style:height={at(shape.height)}
                style:--bar={at(CANVAS_BLOCK_BAR_HEIGHT)}
              >
                <span class="view-canvas-mini-block-bar">
                  {CANVAS_BLOCK_LABELS[shape.block]}
                </span>
              </span>
            {:else if shape.path}
              <span class="view-canvas-mini-arrow" data-shape="arrow">
                {#each pathSegments(shape.path) as segment, index (index)}
                  <span
                    class="view-canvas-mini-line"
                    style:left={at(segment.x - frame.x)}
                    style:top={at(segment.y - frame.y)}
                    style:width={at(segment.length)}
                    style:transform={`rotate(${segment.angle}deg)`}
                    style:background={canvasPaint(shape.stroke, 'stroke')}
                  ></span>
                {/each}
              </span>
            {:else}
              <span
                class="view-canvas-mini-shape"
                data-shape={shape.shape === 'ellipse' ||
                shape.shape === 'diamond' ||
                shape.shape === 'text'
                  ? shape.shape
                  : 'rectangle'}
                style:left={at(shape.x - frame.x)}
                style:top={at(shape.y - frame.y)}
                style:width={at(shape.width)}
                style:height={at(shape.height)}
                style:background={shape.shape === 'text'
                  ? undefined
                  : canvasPaint(shape.fill, 'fill')}
                style:border-color={shape.shape === 'text' ||
                shape.shape === 'diamond' ||
                !shape.outline
                  ? undefined
                  : canvasPaint(shape.stroke, 'stroke')}
              ></span>
            {/if}
          {/each}
        </div>
      </div>
    {:else}
      <span class="view-block-empty">Empty canvas</span>
    {/if}
  {/if}
</div>

<style>
  /* FR-CANVAS-190: a block object drawn small, as its frame on the canvas:
     a box with a top bar that names its kind. */
  .view-canvas-mini-block {
    position: absolute;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--border-strong);
    border-radius: 2px;
    background: var(--page);
  }

  .view-canvas-mini-block-bar {
    flex: none;
    box-sizing: border-box;
    height: var(--bar);
    min-height: 3px;
    padding-inline: calc(var(--unit) * 6);
    overflow: hidden;
    border-bottom: 1px solid var(--border);
    background: var(--hover);
    color: var(--muted);
    font-size: clamp(5px, calc(var(--unit) * 13), 11px);
    line-height: var(--bar);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
</style>
