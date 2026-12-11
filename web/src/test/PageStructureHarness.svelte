<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import { onDestroy } from 'svelte'
  import { Awareness } from 'y-protocols/awareness'
  import * as Y from 'yjs'
  import { shownBlocksInside } from '@/lib/collab/blocksInside'
  import {
    addPageBlocks,
    type NewPageBlock,
    observePageBlocks,
    pageBlockRoots,
    REMOTE_ORIGIN,
    setPageBlocks,
    shownPageBlocks,
  } from '@/lib/collab/pageBlocks'
  import { pageSectionsFromClipboard } from '@/lib/editor/pageClipboard'
  import type { ChecklistItemState } from '@/lib/models/page/checklist'
  import { type DocumentId, newSectionId } from '@/lib/models/ids'
  import { EMPTY_TABLE_CONFIG, tableFromBlocks } from '@/lib/models/page/tableView'
  import type {
    CoreBlock,
    PageSectionEntry,
    TableSectionConfig,
    ViewBlockConfig,
    ViewTarget,
  } from '@/lib/models/types'
  import {
    queuedImageStatus,
    readQueuedImage,
    watchBlobQueue,
  } from '@/lib/api/blobQueue'
  import { blobUrl } from '@/lib/api/client'
  import { connectionState } from '@/lib/app/core/connection.svelte'
  import { imageWithLayout } from '@/lib/app/page/imageBlocks'
  import PageSectionsHarness from './PageSectionsHarness.svelte'
  import { labelItems } from './checklistLabels'

  /*
   * A page in miniature for browser tests that change the block list. Like
   * `App.svelte`, it holds a page document: the block list is its
   * `page_blocks`, the text its `page-body` fragment, and the page editor is
   * bound to it. So the editor removes and adds blocks itself, as steps of its
   * own history (DR-0026), and the tests run the code the app runs. What lives
   * in other documents (checklist entries) is held in memory here.
   */
  interface Props {
    sections: PageSectionEntry[]
    /**
     * Checklist entries by list: the list a checklist block names, or a
     * block id for a block without one.
     */
    lists: Record<string, ChecklistItemState[]>
    /** The tables views show, by view block id. */
    viewTables?: Record<string, TableSectionConfig>
    /** The tables of local table blocks, by section id. */
    tableConfigs?: Record<string, TableSectionConfig>
    /** The blocks of the pages views show, by page (DR-0037). */
    viewSources?: Record<string, PageSectionEntry[]>
    /** Told the block list each time the page document changes it. */
    onBlocks?: (sections: PageSectionEntry[]) => void
    editorCommands?: ComponentProps<
      typeof PageSectionsHarness
    >['editorCommands']
    onTextSectionCommand?: ComponentProps<
      typeof PageSectionsHarness
    >['onTextSectionCommand']
    onPasteImageFiles?: ComponentProps<
      typeof PageSectionsHarness
    >['onPasteImageFiles']
    /** How many images are uploading, read on every render. */
    imageUploads?: () => number
    /** Whether the member can write the page; true unless given. */
    pageCanWrite?: boolean
    /** Render canvas blocks as real CanvasBlock instances. */
    realCanvas?: ComponentProps<typeof PageSectionsHarness>['realCanvas']
    canvasObjects?: ComponentProps<typeof PageSectionsHarness>['canvasObjects']
    tableCellSnippet?: ComponentProps<
      typeof PageSectionsHarness
    >['tableCellSnippet']
    /** FR-LINK: what the app does for link blocks; nothing unless given. */
    linkPreviewPending?: ComponentProps<
      typeof PageSectionsHarness
    >['linkPreviewPending']
    onRequestLinkBlockPreview?: ComponentProps<
      typeof PageSectionsHarness
    >['onRequestLinkBlockPreview']
    onShowLinkBlockAsLink?: ComponentProps<
      typeof PageSectionsHarness
    >['onShowLinkBlockAsLink']
    onSetLinkBlockLayout?: ComponentProps<
      typeof PageSectionsHarness
    >['onSetLinkBlockLayout']
    onSetLinkBlockAlign?: ComponentProps<
      typeof PageSectionsHarness
    >['onSetLinkBlockAlign']
    onLinkBlockAdded?: ComponentProps<
      typeof PageSectionsHarness
    >['onLinkBlockAdded']
  }

  let {
    sections: initial,
    lists: initialLists,
    viewTables = {},
    tableConfigs = {},
    viewSources = {},
    onBlocks,
    editorCommands,
    onTextSectionCommand,
    onPasteImageFiles,
    imageUploads = () => 0,
    pageCanWrite = true,
    realCanvas = false,
    canvasObjects = [],
    tableCellSnippet,
    linkPreviewPending,
    onRequestLinkBlockPreview,
    onShowLinkBlockAsLink,
    onSetLinkBlockLayout,
    onSetLinkBlockAlign,
    onLinkBlockAdded,
  }: Props = $props()

  function viewBlock(view: ViewBlockConfig): PageSectionEntry | null {
    return viewSources[view.$ref]?.find((block) => block.id === view.block) ?? null
  }

  function resolveView(view: ViewBlockConfig): ViewTarget {
    const block = viewBlock(view)
    if (!block) {
      return { status: 'error', message: 'The block this view shows was removed.' }
    }
    const content =
      block.type === 'text'
        ? ({ kind: 'text', doc: block.value ?? '' } as const)
        : block.type === 'heading'
          ? ({
              kind: 'heading',
              level: block.level ?? 2,
              text: block.value ?? '',
            } as const)
          : null
    return { status: 'ready', block, content }
  }

  const doc = new Y.Doc()
  const awareness = new Awareness(doc)
  const blocks = pageBlockRoots(doc)
  const initialTableInside = (): NewPageBlock[] => {
    const made: NewPageBlock[] = []
    for (const [tableId, config] of Object.entries(tableConfigs)) {
      for (const column of config.columns) {
        made.push({
          parent: tableId,
          block: {
            id: column.id,
            type: 'column',
            name: column.name,
            columnType: column.type,
          },
        })
      }
      for (const row of config.rows) {
        made.push({
          parent: tableId,
          block: {
            id: row.id,
            type: 'row',
            ...row.cells,
          },
        })
      }
    }
    return made
  }
  // svelte-ignore state_referenced_locally
  doc.transact(() => {
    setPageBlocks(blocks, initial)
    const tableBlocks = initialTableInside()
    if (tableBlocks.length > 0) addPageBlocks(blocks, tableBlocks)
  }, REMOTE_ORIGIN)
  const readBlocks = (): PageSectionEntry[] =>
    shownPageBlocks(blocks) as unknown as PageSectionEntry[]
  // The app reads the block list back from the page document.
  let sections = $state.raw(readBlocks())
  let insideBlocks = $state.raw(shownBlocksInside(blocks))
  const showBlocks = (): void => {
    sections = readBlocks()
    insideBlocks = shownBlocksInside(blocks)
    onBlocks?.(sections)
  }
  const stopBlocks = observePageBlocks(blocks, showBlocks)
  onDestroy(() => {
    stopBlocks()
    awareness.destroy()
    doc.destroy()
  })
  // svelte-ignore state_referenced_locally
  let lists = $state.raw(initialLists)
  // DR-0068 5d-2: each entry's label lies in the page's `text:labels`, as
  // a page's does, so its row binds it.
  $effect.pre(() => {
    for (const items of Object.values(lists)) labelItems(doc, items)
  })

  const resolvedViewTables = $derived.by(() => {
    const map: Record<string, TableSectionConfig> = { ...viewTables }
    for (const section of sections) {
      if (section.type !== 'view' || !section.view || map[section.id]) continue
      const target = viewBlock(section.view)
      if (target?.type !== 'table') continue
      const config = tableConfigs[target.id] ?? viewTables[target.id]
      if (config) map[section.id] = config
    }
    return map
  })

  const viewTableStatuses = $derived(
    Object.fromEntries(
      Object.keys(resolvedViewTables).map((id) => [id, 'ready' as const]),
    ),
  )

  function listKey(section: PageSectionEntry): string {
    if (section.type === 'checklist' && section.checklist) {
      return section.checklist.$ref
    }
    const target =
      section.type === 'view' && section.view ? viewBlock(section.view) : null
    return target?.type === 'checklist' && target.checklist
      ? target.checklist.$ref
      : section.id
  }

  function itemsFor(sectionId: string): ChecklistItemState[] {
    const section = sections.find((entry) => entry.id === sectionId)
    return section ? (lists[listKey(section)] ?? []) : []
  }

  function tableConfigFor(sectionId: string): TableSectionConfig {
    const inside = insideBlocks.get(sectionId)
    if (inside && inside.length > 0) return tableFromBlocks(inside)
    return tableConfigs[sectionId] ?? EMPTY_TABLE_CONFIG
  }

  // The page editor removes the blocks itself; the app only says it may.
  const removeCoveredSections: ComponentProps<
    typeof PageSectionsHarness
  >['onRemoveCoveredSections'] = (_covered, options) =>
    options?.recorded === true ? true : undefined

  // A label a cut trims is written by its own editor (DR-0068 5d-1).
  function cutChecklist(removed: ChecklistItemState[]): void {
    const gone = new Set(removed.map((item) => item.key))
    lists = Object.fromEntries(
      Object.entries(lists).map(([key, items]) => [
        key,
        items.filter((item) => !gone.has(item.key)),
      ]),
    )
  }

  // As the app does: the parts of one cut join the undo that the next undo
  // shortcut on the page runs.
  let cutUndo: Array<() => void> | null = null
  function registerPageCutUndo(undo: () => void): void {
    cutUndo = [...(cutUndo ?? []), undo]
  }
  function undoPageCut(event: KeyboardEvent): void {
    if (!cutUndo || !event.ctrlKey || event.key.toLowerCase() !== 'z') return
    event.preventDefault()
    event.stopPropagation()
    const parts = cutUndo
    cutUndo = null
    for (const undo of parts) undo()
  }

  // As the app shows a pasted checklist: its entries are blocks inside its
  // block (DR-0060), keyed by the block.
  function pastedItems(
    blockId: string,
    entries: readonly CoreBlock[],
  ): ChecklistItemState[] {
    return entries.map((entry, index) => ({
      key: `block:${blockId}:${entry.id}`,
      index,
      indent: typeof entry.indent === 'number' ? entry.indent : 0,
      targetId: entry.id as DocumentId,
      mapping: { label: 'label', done: 'checked' },
      values: {},
      labelIsProperty: true,
      label: `<p>${typeof entry.label === 'string' ? entry.label : ''}</p>`,
      done: entry.checked === true,
      loaded: true,
      status: 'live',
      entryBlock: true,
    }))
  }

  // As the app does (`setImageLayout`): the page editor writes the image
  // block's new value as one step of its history (FR-IMAGE-044).
  const setImageLayout: ComponentProps<
    typeof PageSectionsHarness
  >['onSetImageLayout'] = (id, layout, editor) => {
    const block = sections.find((entry) => entry.id === id)
    if (block?.type !== 'image' || !block.image) return false
    return (
      editor()?.writePageBlock(id, {
        ...block,
        image: imageWithLayout(block.image, layout),
      }) ?? false
    )
  }

  const pastePageBlocks: ComponentProps<
    typeof PageSectionsHarness
  >['onPastePageBlocks'] = (_sectionId, pasted, replaceEmpty, insert) => {
    void pageSectionsFromClipboard(pasted, {
      newSectionId,
      checklists: true,
    }).then(({ sections: made, inside }) => {
      for (const section of made) {
        if (section.type !== 'checklist') continue
        const entries = inside
          .filter((entry) => entry.parent === section.id)
          .map(({ block }) => block as CoreBlock)
        lists = { ...lists, [section.id]: pastedItems(section.id, entries) }
      }
      // The page editor adds them, with their entries, as one step of its
      // history.
      insert(made, replaceEmpty, inside)
    })
  }
</script>

<svelte:window onkeydowncapture={undoPageCut} />

<PageSectionsHarness
  {sections}
  flowRevision={0}
  collaborationFor={(section) => ({
    doc,
    section,
    awareness,
    user: { name: 'Writer', color: '#3366cc' },
  })}
  newSectionAfterKey={null}
  {pageCanWrite}
  checklistSupported={true}
  checklistItemsFor={itemsFor}
  {tableConfigFor}
  viewTableConfigs={resolvedViewTables}
  {viewTableStatuses}
  {resolveView}
  onRemoveCoveredSections={removeCoveredSections}
  onCutChecklistSelection={cutChecklist}
  onRegisterPageCutUndo={registerPageCutUndo}
  onPastePageBlocks={pastePageBlocks}
  {editorCommands}
  {onTextSectionCommand}
  {onPasteImageFiles}
  imageUploads={imageUploads()}
  {realCanvas}
  {canvasObjects}
  {tableCellSnippet}
  {linkPreviewPending}
  {onRequestLinkBlockPreview}
  {onShowLinkBlockAsLink}
  {onSetLinkBlockLayout}
  {onSetLinkBlockAlign}
  {onLinkBlockAdded}
  onSetImageLayout={setImageLayout}
  networkOnline={connectionState.networkOnline}
  {blobUrl}
  {readQueuedImage}
  {queuedImageStatus}
  {watchBlobQueue}
/>
