<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
  import {
    pageSectionsFromClipboard,
    type PageClipboardBlock,
  } from '@/lib/editor/pageClipboard'
  import { isRichTextEmpty } from '@/lib/editor/richText'
  import type { SerializedFlowSection } from '@/lib/editor/virtualSections'
  import type { ChecklistItemState } from '@/lib/models/checklist'
  import {
    newDocumentId,
    newSectionId,
    type SectionId,
  } from '@/lib/models/ids'
  import type {
    PageSectionEntry,
    TableSectionConfig,
  } from '@/lib/models/types'
  import PageSectionsHarness from './PageSectionsHarness.svelte'

  /*
   * A page model in miniature for browser tests that change the block list:
   * it applies what `PageSections` asks of the app (remove the blocks a
   * deletion covered and restore them, remove cut checklist entries, rebuild
   * pasted blocks) to a block list held in memory, the way `App.svelte`
   * applies it to the page document.
   */
  interface Props {
    sections: PageSectionEntry[]
    /** Checklist entries by list: a block id, or the source of a view. */
    lists: Record<string, ChecklistItemState[]>
    viewTables?: Record<string, TableSectionConfig>
  }

  let { sections: initial, lists: initialLists, viewTables = {} }: Props =
    $props()

  // svelte-ignore state_referenced_locally
  let sections = $state.raw(initial)
  // svelte-ignore state_referenced_locally
  let lists = $state.raw(initialLists)
  let flowRevision = $state(0)
  // Lists made by a paste belong to the page (FR-CHECK-041).
  const owned = new Set<string>()

  const viewTableStatuses = $derived(
    Object.fromEntries(
      Object.keys(viewTables).map((id) => [id, 'ready' as const]),
    ),
  )

  function listKey(section: PageSectionEntry): string {
    return section.type === 'view' && section.view?.section === 'checklist'
      ? section.view.$ref
      : section.id
  }

  function itemsFor(sectionId: string): ChecklistItemState[] {
    const section = sections.find((entry) => entry.id === sectionId)
    return section ? (lists[listKey(section)] ?? []) : []
  }

  function saveText(id: string, html: string): void {
    sections = sections.map((section) =>
      section.id === id ? { ...section, value: html } : section,
    )
  }

  const removeCoveredSections: ComponentProps<
    typeof PageSectionsHarness
  >['onRemoveCoveredSections'] = (
    covered: SerializedFlowSection[],
    options?: { placeholder?: string },
  ) => {
    const removed = covered
      .flatMap((entry) => {
        const index = sections.findIndex((section) => section.id === entry.id)
        const section = sections[index]
        if (!section) return []
        const restored: PageSectionEntry =
          section.type === 'text' ? { ...section, value: entry.value } : section
        return [{ index, restored }]
      })
      .sort((left, right) => left.index - right.index)
    if (removed.length === 0) return undefined
    const ids = new Set(removed.map((entry) => entry.restored.id))
    // The whole page went: the editor put one empty text block in its place.
    const placeholder: PageSectionEntry | null = options?.placeholder
      ? { id: options.placeholder as SectionId, type: 'text', value: '' }
      : null
    sections = [
      ...(placeholder ? [placeholder] : []),
      ...sections.filter((section) => !ids.has(section.id)),
    ]
    return () => {
      // The block that stood in for the page goes again, unless the writer
      // has typed into it.
      const next = sections.filter(
        (section) =>
          section.id !== placeholder?.id ||
          !isRichTextEmpty(section.value ?? ''),
      )
      for (const { index, restored } of removed) {
        next.splice(Math.min(index, next.length), 0, restored)
      }
      sections = next
      flowRevision += 1
    }
  }

  function cutChecklist(
    removed: ChecklistItemState[],
    trimmed: Array<{ item: ChecklistItemState; html: string }>,
  ): void {
    const gone = new Set(removed.map((item) => item.key))
    const labels = new Map(trimmed.map(({ item, html }) => [item.key, html]))
    lists = Object.fromEntries(
      Object.entries(lists).map(([key, items]) => [
        key,
        items
          .filter((item) => !gone.has(item.key))
          .map((item) =>
            labels.has(item.key)
              ? { ...item, label: labels.get(item.key) ?? '' }
              : item,
          ),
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

  function pastedItems(
    listId: string,
    entries: ChecklistClipboardEntry[],
  ): ChecklistItemState[] {
    return entries.map((entry, index) => ({
      key: `block:${listId}:${index}`,
      index,
      indent: entry.indent ?? 0,
      targetId: newDocumentId(),
      mapping: { label: 'title', done: 'done' },
      values: {},
      labelIsProperty: false,
      label: `<p>${entry.html}</p>`,
      done: entry.done === true,
      loaded: true,
      status: 'live',
    }))
  }

  function pastePageBlocks(
    sectionId: string,
    blocks: PageClipboardBlock[],
    replaceEmpty: boolean,
  ): void {
    void pageSectionsFromClipboard(blocks, {
      newSectionId,
      cloneTable: async (table) => table,
      createChecklist: async (entries) => {
        const id = newDocumentId()
        owned.add(id)
        lists = { ...lists, [id]: pastedItems(id, entries) }
        return id
      },
    }).then((pasted) => {
      const at = sections.findIndex((section) => section.id === sectionId)
      const next = [...sections]
      next.splice(at < 0 ? next.length : at + 1, 0, ...pasted)
      sections =
        replaceEmpty && at >= 0
          ? next.filter((section) => section.id !== sectionId)
          : next
      flowRevision += 1
    })
  }
</script>

<svelte:window onkeydowncapture={undoPageCut} />

<PageSectionsHarness
  {sections}
  {flowRevision}
  newSectionAfterKey={null}
  pageCanWrite={true}
  checklistSupported={true}
  checklistItemsFor={itemsFor}
  viewTableConfigs={viewTables}
  {viewTableStatuses}
  ownsChecklistView={(section) =>
    section.type === 'view' && owned.has(section.view?.$ref ?? '')}
  onRemoveCoveredSections={removeCoveredSections}
  onCutChecklistSelection={cutChecklist}
  onRegisterPageCutUndo={registerPageCutUndo}
  onPastePageBlocks={pastePageBlocks}
  onScheduleSectionSave={saveText}
/>
