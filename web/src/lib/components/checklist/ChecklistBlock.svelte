<script lang="ts">
  import {
    mount,
    unmount,
    untrack,
    type ComponentProps,
  } from 'svelte'
  import type { AwarenessBlockSelection } from '@/lib/collab/awareness'
  import { richTextToPlainText } from '@/lib/editor/richText'
  import type {
    ChecklistDraft,
    ChecklistItemState,
  } from '@/lib/models/page/checklist'
  import {
    CHECKLIST_CLIPBOARD_MIME,
    type ChecklistClipboardEntry,
    PAGE_COVERS_EVENT,
    PAGE_CUT_EVENT,
    type PageCoversDetail,
    serializeChecklistClipboard,
  } from '@/lib/editor/checklistClipboard'
  import {
    type ClipboardData,
    registerClipboardOwner,
  } from '@/lib/editor/clipboardCommands'
  import {
    PAGE_COPY_EVENT,
    type PageCopyDetail,
  } from '@/lib/editor/pageClipboard'
  import {
    PLACE_CARET_EVENT,
    type RichTextSelectionHandle,
  } from '@/lib/editor/richTextSelection'
  import { PLANRS_CLIPBOARD_MIME } from '@/lib/editor/richTextClipboard'
  import { checklistListHTML } from '@/lib/editor/checklistList'
  import { MAX_CHECKLIST_INDENT } from '@/lib/models/page/checklistIndent'
  import type RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
  import BlockPlaceholder, { reportBlockError } from '@/lib/components/page/BlockPlaceholder.svelte'
  import ChecklistDraftContent from './ChecklistDraftContent.svelte'
  import ChecklistRowContent from './ChecklistRowContent.svelte'
  import { reconcileChildren } from '@/lib/utils/reconcileChildren'
  import {
    createChecklistRowState,
    type ChecklistRowConfig,
    type ChecklistRowState,
  } from './checklistRowState.svelte'
  import { caretRangeAtPoint } from '@/lib/editor/caretColumn'

  type RichTextEditorProps = ComponentProps<typeof RichTextEditor>

  interface Props {
    items: ChecklistItemState[]
    draft: ChecklistDraft | null
    supported: boolean
    labelName: string
    dragKey: string | null
    drop: { index: number } | null
    dropActive: boolean
    /** A view mirrors its source; it owns no reorder slots or grips. */
    reorderable?: boolean
    canWriteSource: () => boolean
    itemCanWrite: (item: ChecklistItemState) => boolean
    collaborationFor: (key: string) => RichTextEditorProps['collaboration']
    remoteSelections: Record<string, AwarenessBlockSelection[]>
    linkOptions: RichTextEditorProps['referenceOptions']
    currentUser: RichTextEditorProps['currentUser']
    users: RichTextEditorProps['users']
    referenceValues: RichTextEditorProps['referenceValues']
    resolveReferenceValue: NonNullable<
      RichTextEditorProps['referenceValueResolver']
    >
    resolveReferencePropertyValue: NonNullable<
      RichTextEditorProps['referencePropertyValueResolver']
    >
    openDocumentReference: NonNullable<RichTextEditorProps['onOpenReference']>
    openUser: NonNullable<RichTextEditorProps['onOpenUser']>
    loadReferenceTarget: NonNullable<
      RichTextEditorProps['loadReferenceTarget']
    >
    onError?: RichTextEditorProps['onError']
    onToggle: (item: ChecklistItemState) => void
    onIndent: (item: ChecklistItemState, direction: -1 | 1) => void
    onRemove: (item: ChecklistItemState) => void
    /**
     * A cut removed whole entries and trimmed other labels. The page applies
     * both as one step so one undo restores the cut.
     */
    onCutSelection?: (
      removed: ChecklistItemState[],
      trimmed: Array<{ item: ChecklistItemState; html: string }>,
    ) => void
    onEnterItem: (item: ChecklistItemState) => 'keep' | undefined
    onDraftEnter: (html: string) => 'clear' | undefined
    onDraftLabel: (html: string, key: string) => void
    onDraftBlur: (html: string, key: string) => void
    onDraftNavigate: (direction: -1 | 1) => void
    /** Backspace in an entry that holds no text. */
    onBackspaceEmptyItem?: (item: ChecklistItemState) => void
    /** Backspace in the new-entry row while it holds no text. */
    onDraftBackspace?: () => void
    onDraftIndent: (direction: -1 | 1) => void
    onReferencesChange: (
      item: ChecklistItemState,
      references: Parameters<
        NonNullable<RichTextEditorProps['onreferenceschange']>
      >[0],
    ) => void
    onPasteEntries: (
      item: ChecklistItemState,
      entries: ChecklistClipboardEntry[],
    ) => void
    onFocusAdjacent: (item: ChecklistItemState, direction: -1 | 1) => void
    onDragStart: (event: DragEvent, key: string) => void
    onDragEnd: () => void
    onSlotDragOver: (event: DragEvent, index: number) => void
    onSlotDrop: (event: DragEvent, index: number) => void
    onReorderKeydown: (event: KeyboardEvent, key: string) => void
  }

  let {
    items,
    draft,
    supported,
    labelName,
    dragKey,
    drop,
    dropActive,
    reorderable = true,
    canWriteSource,
    itemCanWrite,
    collaborationFor,
    remoteSelections,
    linkOptions,
    currentUser,
    users,
    referenceValues,
    resolveReferenceValue,
    resolveReferencePropertyValue,
    openDocumentReference,
    openUser,
    loadReferenceTarget,
    onError,
    onToggle,
    onIndent,
    onRemove,
    onCutSelection,
    onEnterItem,
    onDraftEnter,
    onDraftLabel,
    onDraftBlur,
    onDraftNavigate,
    onBackspaceEmptyItem,
    onDraftBackspace,
    onDraftIndent,
    onReferencesChange,
    onPasteEntries,
    onFocusAdjacent,
    onDragStart,
    onDragEnd,
    onSlotDragOver,
    onSlotDrop,
    onReorderKeydown,
  }: Props = $props()

  let checklistElement = $state<HTMLDivElement | null>(null)
  let listRoot = $state<HTMLDivElement | null>(null)
  let selectionBridgeActive = $state(false)
  let selectionBridgeAvailable = $derived(
    canWriteSource() && items.some((item) => itemCanWrite(item)),
  )
  let selectionBridge = $derived(
    selectionBridgeActive && selectionBridgeAvailable,
  )
  const selectionHandles = new Map<string, RichTextSelectionHandle>()
  const rowStates = new Map<string, ChecklistRowState>()
  const rowInstances = new Map<string, unknown>()
  const rowElements = new Map<string, HTMLLIElement>()
  // Optimistic indents for rapid Tab / Shift+Tab presses arriving before
  // `items` refreshes from the store; cleared whenever `items` updates.
  const pendingIndents = new Map<string, number>()
  let slots: Array<{ element: HTMLLIElement; index: number }> = []
  let renderedKeys = ''
  let draftElement = $state.raw<HTMLLIElement | null>(null)
  let draftInput: HTMLInputElement | null = null
  let draftInstance: unknown = null
  let draftKey: string | null = null

  // Rows are mounted by hand, so pass one reactive config object instead of
  // frozen props; a later user directory or collaboration factory then reaches
  // every editor without remounting it.
  const rowConfig = $state<ChecklistRowConfig>({
    labelName: '',
    collaborationFor: () => null,
    linkOptions: [],
    currentUser: null,
    users: [],
    resolveReferenceValue: async () => '',
    resolveReferencePropertyValue: async () => '',
    openDocumentReference: async () => {},
    openUser: () => {},
    loadReferenceTarget: async () => ({ properties: [], sections: [] }),
    onError: undefined,
  })
  let bridgeAnchor: { node: Node; offset: number; editor: Element } | null =
    null

  interface LatestRows {
    items: ChecklistItemState[]
    canWriteSource: boolean
    itemCanWrite: (item: ChecklistItemState) => boolean
    remoteSelections: Record<string, AwarenessBlockSelection[]>
    referenceValues: Record<string, string>
    dragKey: string | null
    drop: { index: number } | null
    dropActive: boolean
    reorderable: boolean
  }

  let latest: LatestRows = {
    items: [],
    canWriteSource: false,
    itemCanWrite: () => false,
    remoteSelections: {},
    referenceValues: {},
    dragKey: null,
    drop: null,
    dropActive: false,
    reorderable: true,
  }

  function refreshLatest(): void {
    latest = {
      items,
      canWriteSource: canWriteSource(),
      itemCanWrite,
      remoteSelections,
      referenceValues: referenceValues ?? {},
      dragKey,
      drop,
      dropActive,
      reorderable,
    }
  }

  function itemForKey(key: string): ChecklistItemState | null {
    return latest.items.find((entry) => entry.key === key) ?? null
  }

  function itemEditable(item: ChecklistItemState): boolean {
    return canWriteSource() && itemCanWrite(item)
  }

  function rowProps(item: ChecklistItemState) {
    return {
      row: rowStates.get(item.key) as ChecklistRowState,
      onRemove,
      onEnterItem,
      onBackspaceEmptyItem,
      onReferencesChange,
      onPasteEntries,
      onFocusAdjacent,
      onRegisterSelectionHandle: registerSelectionHandle,
    }
  }

  function createSlot(index: number): HTMLLIElement {
    const slot = document.createElement('li')
    slot.className = 'check-slot'
    slot.setAttribute('role', 'presentation')
    slot.setAttribute('aria-hidden', 'true')
    slot.dataset.dropProxy = ''
    slot.addEventListener('dragover', (event) => onSlotDragOver(event, index))
    slot.addEventListener('drop', (event) => onSlotDrop(event, index))
    slots.push({ element: slot, index })
    return slot
  }

  // FR-CHECK-098: defer off-screen layout/paint only for rows strictly below
  // the initial fold (41st entry onward; entries 1–40 stay uncontained).
  const DEFERRED_ROW_START_INDEX = 40

  function configureRow(
    li: HTMLLIElement,
    item: ChecklistItemState,
    index: number,
  ): void {
    const writable = itemEditable(item)
    li.className = 'check-row'
    li.classList.toggle('check-row-deferred', index >= DEFERRED_ROW_START_INDEX)
    li.setAttribute('role', 'listitem')
    li.tabIndex = -1
    li.dataset.checklistKey = item.key
    li.dataset.checklistTarget = item.targetId
    li.dataset.indent = String(item.indent)
    if (writable && latest.reorderable) li.dataset.touchDrag = 'hold'
    li.dataset.checked = String(item.done)
    li.classList.toggle('done', item.done)
    li.classList.toggle('dragging', dragKey === item.key)
    li.title = item.error ?? ''

    const checkbox = li.querySelector<HTMLInputElement>(
      ':scope > label > input[type="checkbox"]',
    )
    if (checkbox) {
      checkbox.checked = item.done
      checkbox.disabled = !writable
      checkbox.setAttribute(
        'aria-label',
        `Mark ${richTextToPlainText(item.label) || labelName} complete`,
      )
      checkbox.addEventListener('change', () => {
        const current = itemForKey(item.key) ?? item
        onToggle(current)
      })
    }

    const content = li.querySelector<HTMLElement>(':scope > div')
    if (content) {
      content.replaceChildren()
      content.className = 'check-row-content'
      const state = createChecklistRowState({
        item,
        index,
        canWriteSource: latest.canWriteSource,
        itemCanWrite: latest.itemCanWrite(item),
        dragKey: latest.dragKey,
        drop: latest.drop,
        dropActive: latest.dropActive,
        reorderable: latest.reorderable,
        remoteSelections: latest.remoteSelections,
        referenceValues: latest.referenceValues,
        config: rowConfig,
      })
      rowStates.set(item.key, state)
      rowInstances.set(
        item.key,
        mount(ChecklistRowContent, {
          target: content,
          props: rowProps(item),
        }),
      )
    }

    rowElements.set(item.key, li)
    li.addEventListener('dragstart', (event) => {
      const target = event.target
      if (
        target instanceof Element &&
        target !== li &&
        !target.closest('[data-checklist-handle]')
      ) {
        event.preventDefault()
        return
      }
      onDragStart(event, item.key)
    })
    li.addEventListener('dragend', () => onDragEnd())
    li.addEventListener('pointerdown', handleRowPointerDown)
    li.addEventListener('click', (event) => {
      const current = itemForKey(item.key) ?? item
      handleRowClick(event, current)
    })
    li.addEventListener('keydown', (event) => reorderKeydown(event, item.key))
  }

  function reorderKeydown(event: KeyboardEvent, key: string): void {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) {
      return
    }
    // FR-CHECK-020: a view's entries are not reordered from the view.
    if (!reorderable) return
    event.preventDefault()
    event.stopPropagation()
    onReorderKeydown(event, key)
  }

  /** Rows drawn as a placeholder, with what each was drawn for. */
  const placeholderRows = new WeakMap<
    HTMLLIElement,
    { item: ChecklistItemState; writable: boolean }
  >()

  function rowBlockType(item: ChecklistItemState): string {
    return item.foreign ? item.foreign.type : 'entry'
  }

  /**
   * FR-CHECK-074, FR-CHECK-075: a row drawn as a placeholder naming its
   * block's type, with Remove for a writer: a block inside the checklist that
   * is no entry, or a row that threw while it was drawn. It has no tick or
   * label, keeps its place among the rows, and moves with Alt+↑/↓.
   */
  function placeholderRow(
    item: ChecklistItemState,
    reason: 'failed' | 'foreign',
    index: number,
  ): HTMLLIElement {
    const li = document.createElement('li')
    li.className = 'check-row check-row-placeholder'
    li.classList.toggle('check-row-deferred', index >= DEFERRED_ROW_START_INDEX)
    li.setAttribute('role', 'listitem')
    li.tabIndex = -1
    li.dataset.checklistKey = item.key
    li.dataset.checklistTarget = String(item.targetId)
    li.dataset.indent = String(item.indent)
    li.dataset.rowPlaceholder = reason
    const content = document.createElement('div')
    content.className = 'check-row-content'
    li.append(content)
    const type = rowBlockType(item)
    const writable = itemEditable(item)
    try {
      rowInstances.set(
        item.key,
        mount(BlockPlaceholder, {
          target: content,
          props: {
            type,
            reason,
            onRemove: writable
              ? () => onRemove(itemForKey(item.key) ?? item)
              : undefined,
          },
        }),
      )
    } catch (error) {
      reportBlockError(String(item.targetId), type, error)
      content.textContent = `This ${type || 'untyped'} block can't be shown`
    }
    rowElements.set(item.key, li)
    placeholderRows.set(li, { item, writable })
    li.addEventListener('keydown', (event) => reorderKeydown(event, item.key))
    return li
  }

  /**
   * Draw a row the list has not shown yet. A block that is no entry is a
   * placeholder; so is a row whose drawing, its mounted label editor
   * included, throws: the other rows are drawn, and the error is logged once
   * (FR-CHECK-075).
   */
  function drawRow(
    li: HTMLLIElement,
    item: ChecklistItemState,
    index: number,
  ): HTMLLIElement {
    if (item.foreign) return placeholderRow(item, 'foreign', index)
    try {
      configureRow(li, item, index)
      return li
    } catch (error) {
      reportBlockError(String(item.targetId), 'entry', error)
      disposeRow(item.key)
      return placeholderRow(item, 'failed', index)
    }
  }

  /**
   * Update a row the list shows. Returns the row to show: the same one, a
   * placeholder when its update throws (FR-CHECK-075), or null when it must
   * be drawn again, as a placeholder row is once what it shows has changed.
   */
  function refreshRow(
    li: HTMLLIElement,
    item: ChecklistItemState,
    index: number,
  ): HTMLLIElement | null {
    const placeholder = placeholderRows.get(li)
    if (placeholder) {
      // A block that is no entry shows only its type; a row that threw is
      // tried again once its item changes.
      const same =
        placeholder.item === item ||
        (item.foreign !== undefined &&
          placeholder.item.foreign?.type === item.foreign.type &&
          placeholder.item.indent === item.indent)
      if (same && placeholder.writable === itemEditable(item)) {
        li.classList.toggle(
          'check-row-deferred',
          index >= DEFERRED_ROW_START_INDEX,
        )
        placeholderRows.set(li, { item, writable: placeholder.writable })
        return li
      }
      disposeRow(item.key)
      return null
    }
    try {
      updateRowElement(li, item, index)
      const state = rowStates.get(item.key)
      if (state) updateRowState(state, item, index)
      return li
    } catch (error) {
      reportBlockError(String(item.targetId), rowBlockType(item), error)
      disposeRow(item.key)
      return placeholderRow(item, 'failed', index)
    }
  }

  /** What a row last showed, so an update writes only what changed. */
  interface ShownRow {
    item: ChecklistItemState
    writable: boolean
    reorderable: boolean
    dragging: boolean
    deferred: boolean
    labelName: string
    checkbox: HTMLInputElement | null
  }
  const shownRows = new WeakMap<HTMLLIElement, ShownRow>()

  function updateRowElement(
    li: HTMLLIElement,
    item: ChecklistItemState,
    index: number,
  ): void {
    const writable = itemEditable(item)
    const dragging = dragKey === item.key
    const deferred = index >= DEFERRED_ROW_START_INDEX
    const shown = shownRows.get(li)
    // FR-CHECK-062: every row is updated whenever any row changes; one
    // that shows the same item as before is left alone, but for a box a
    // click toggled ahead of its entry.
    if (
      shown?.item === item &&
      shown.writable === writable &&
      shown.reorderable === latest.reorderable &&
      shown.dragging === dragging &&
      shown.deferred === deferred &&
      shown.labelName === labelName
    ) {
      if (shown.checkbox && shown.checkbox.checked !== item.done) {
        shown.checkbox.checked = item.done
      }
      return
    }
    const checkbox = li.querySelector<HTMLInputElement>(
      ':scope > label > input[type="checkbox"]',
    )
    shownRows.set(li, {
      item,
      writable,
      reorderable: latest.reorderable,
      dragging,
      deferred,
      labelName,
      checkbox,
    })
    li.dataset.checklistTarget = item.targetId
    li.dataset.indent = String(item.indent)
    if (writable && latest.reorderable) li.dataset.touchDrag = 'hold'
    else delete li.dataset.touchDrag
    li.dataset.checked = String(item.done)
    li.classList.toggle('done', item.done)
    li.classList.toggle('dragging', dragging)
    li.classList.toggle('check-row-deferred', deferred)
    li.title = item.error ?? ''
    if (checkbox) {
      checkbox.checked = item.done
      checkbox.disabled = !writable
      checkbox.setAttribute(
        'aria-label',
        `Mark ${richTextToPlainText(item.label) || labelName} complete`,
      )
    }
  }

  function updateRowState(
    state: ChecklistRowState,
    item: ChecklistItemState,
    index: number,
  ) {
    if (state.item !== item) state.item = item
    if (state.index !== index) state.index = index
    if (state.canWriteSource !== latest.canWriteSource) {
      state.canWriteSource = latest.canWriteSource
    }
    const writable = latest.itemCanWrite(item)
    if (state.itemCanWrite !== writable) state.itemCanWrite = writable
    if (state.remoteSelections !== latest.remoteSelections) {
      state.remoteSelections = latest.remoteSelections
    }
    if (state.referenceValues !== latest.referenceValues) {
      state.referenceValues = latest.referenceValues
    }
    if (state.dragKey !== latest.dragKey) state.dragKey = latest.dragKey
    if (state.drop !== latest.drop) state.drop = latest.drop
    if (state.dropActive !== latest.dropActive) {
      state.dropActive = latest.dropActive
    }
    if (state.reorderable !== latest.reorderable) {
      state.reorderable = latest.reorderable
    }
  }

  function updateSlots(): void {
    for (const { element, index } of slots) {
      element.classList.toggle('available', latest.dropActive)
      element.classList.toggle('active', latest.drop?.index === index)
    }
  }

  function disposeRow(key: string): void {
    const instance = rowInstances.get(key)
    if (instance) {
      void unmount(instance as Parameters<typeof unmount>[0])
    }
    rowInstances.delete(key)
    rowStates.delete(key)
    rowElements.delete(key)
  }

  function destroyRows(): void {
    for (const key of [...rowInstances.keys()]) disposeRow(key)
    slots = []
    destroyDraft()
    listRoot?.replaceChildren()
  }

  function destroyDraft(): void {
    if (draftInstance) {
      void unmount(draftInstance as Parameters<typeof unmount>[0])
    }
    draftInstance = null
    draftElement?.remove()
    draftElement = null
    draftInput = null
    draftKey = null
  }

  function ensureDraft(): HTMLLIElement | null {
    if (!draft || !canWriteSource()) {
      destroyDraft()
      return null
    }
    if (draftElement && draftKey === draft.key) {
      draftInput?.setAttribute('aria-label', rowConfig.labelName)
      return draftElement
    }
    destroyDraft()
    const li = document.createElement('li')
    li.className = 'check-row checklist-draft'
    li.setAttribute('role', 'listitem')
    li.dataset.checklistKey = draft.key
    li.dataset.focusKey = 'checklist:draft'
    li.dataset.indent = String(draft.indent)
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.disabled = true
    input.setAttribute('aria-label', rowConfig.labelName)
    const content = document.createElement('div')
    content.className = 'check-label-editor'
    li.append(input, content)
    draftElement = li
    draftInput = input
    draftKey = draft.key
    draftInstance = mount(ChecklistDraftContent, {
      target: content,
      props: {
        draft,
        config: rowConfig,
        referenceValues: referenceValues ?? {},
        onDraftEnter,
        onDraftLabel,
        onDraftBlur,
        onDraftNavigate,
        onDraftBackspace,
      },
    })
    return li
  }

  /** Insert the draft after the entry and all of its indented descendants. */
  function draftAfterIndex(): number {
    if (!draft?.afterTargetId) return -1
    const anchor = items.findIndex(
      (item) => item.targetId === draft?.afterTargetId,
    )
    if (anchor < 0) return -1
    const base = items[anchor]?.indent ?? 0
    let end = anchor + 1
    while (end < items.length && (items[end]?.indent ?? 0) > base) end += 1
    return end - 1
  }

  function renderSignature(): string {
    const keys = items.map((item) => item.key).join('|')
    // FR-CHECK-027: the row follows its anchor. An entry made from the row
    // joins the list before the row moves on to it, so the anchor is part
    // of what is drawn; without it the row stayed above the newest entry.
    const draftKey =
      draft && canWriteSource() ? `${draft.key}@${draft.afterTargetId ?? ''}` : ''
    return `${keys}|${draftKey}|${reorderable ? 'reorder' : 'view'}`
  }

  function renderRows(): void {
    if (!listRoot) return
    const live = new Set(items.map((item) => item.key))
    for (const key of [...rowInstances.keys()]) {
      if (!live.has(key)) disposeRow(key)
    }
    const html = checklistListHTML(items)
    let list = listRoot.querySelector<HTMLUListElement>(':scope > ul')
    if (!list) {
      list = document.createElement('ul')
      list.className = 'checklist-list'
      list.setAttribute('data-type', 'taskList')
      listRoot.append(list)
    }
    if (html === '') {
      slots = []
      list.replaceChildren()
      const draftRow = ensureDraft()
      if (draftRow) list.append(draftRow)
      renderedKeys = renderSignature()
      updateSlots()
      return
    }
    const template = document.createElement('template')
    template.innerHTML = html.trim()
    const generatedList = template.content.querySelector('ul')
    const generated = new Map<string, HTMLLIElement>()
    if (generatedList) {
      for (const li of generatedList.querySelectorAll<HTMLLIElement>(
        ':scope > li[data-type="taskItem"]',
      )) {
        const key = li.dataset.checklistKey
        if (key) generated.set(key, li)
      }
    }
    slots = []
    const children: HTMLLIElement[] = []
    items.forEach((item, index) => {
      if (reorderable) children.push(createSlot(index))
      const shown = rowElements.get(item.key)
      const li =
        (shown ? refreshRow(shown, item, index) : null) ??
        drawRow(
          generated.get(item.key) ?? document.createElement('li'),
          item,
          index,
        )
      children.push(li)
    })
    if (reorderable) children.push(createSlot(items.length))
    const draftRow = ensureDraft()
    if (draftRow) {
      const anchor = draftAfterIndex()
      if (anchor >= 0) {
        children.splice(reorderable ? anchor * 2 + 2 : anchor + 1, 0, draftRow)
      } else {
        children.push(draftRow)
      }
    }
    reconcileChildren(list, children)
    renderedKeys = renderSignature()
    updateSlots()
  }

  function syncRows(): void {
    let redraw = false
    items.forEach((item, index) => {
      const li = rowElements.get(item.key)
      if (!li) return
      const next = refreshRow(li, item, index)
      if (next === null) redraw = true
      else if (next !== li) li.replaceWith(next)
    })
    if (redraw) renderRows()
    else updateSlots()
  }

  $effect(() => {
    refreshLatest()
    pendingIndents.clear()
    if (!listRoot) return
    const signature = renderSignature()
    if (signature !== renderedKeys) {
      renderRows()
      return
    }
    untrack(() => syncRows())
  })

  function registerSelectionHandle(
    key: string,
    handle: RichTextSelectionHandle | null,
  ): void {
    if (handle) selectionHandles.set(key, handle)
    else selectionHandles.delete(key)
  }

  interface SelectedLabelPart {
    key: string
    item: ChecklistItemState | null
    handle: RichTextSelectionHandle
    range: Range
    full: boolean
    writable: boolean
  }

  // Desktop row actions ignore the pointer so a press in their area starts a
  // text selection like the rest of the row. Clicks are routed to the action
  // whose bounds contain the release point, and a drag never triggers one.
  const rowPresses = new WeakMap<HTMLElement, { x: number; y: number }>()

  function handleRowPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return
    const row = event.currentTarget
    if (!(row instanceof HTMLElement)) return
    rowPresses.set(row, { x: event.clientX, y: event.clientY })
  }

  function handleRowClick(
    event: MouseEvent,
    item: ChecklistItemState,
  ): void {
    const row = event.currentTarget
    if (!(row instanceof HTMLElement)) return
    const press = rowPresses.get(row)
    rowPresses.delete(row)
    const target = event.target
    if (
      target instanceof Element &&
      target.closest('button, a, input, [data-checklist-handle]')
    ) {
      return
    }
    if (event.detail === 0 || !itemCanWrite(item) || !canWriteSource()) {
      return
    }
    if (
      press &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4
    ) {
      return
    }
    for (const action of row.querySelectorAll<HTMLElement>(
      '[data-row-action]',
    )) {
      const rect = action.getBoundingClientRect()
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        continue
      }
      event.preventDefault()
      event.stopPropagation()
      if (action.dataset.rowAction === 'remove') onRemove(item)
      return
    }
  }

  function normalizedLabelText(value: string): string {
    return value.replace(/\s+/g, ' ').trim()
  }

  function intersectRange(range: Range, node: HTMLElement): Range | null {
    if (!range.intersectsNode(node)) return null
    const bounds = document.createRange()
    bounds.selectNodeContents(node)
    const intersection = range.cloneRange()
    if (bounds.comparePoint(range.startContainer, range.startOffset) < 0) {
      intersection.setStart(bounds.startContainer, bounds.startOffset)
    }
    if (bounds.comparePoint(range.endContainer, range.endOffset) > 0) {
      intersection.setEnd(bounds.endContainer, bounds.endOffset)
    }
    return intersection.collapsed ? null : intersection
  }

  function selectedLabelParts(range: Range): SelectedLabelPart[] {
    const parts: SelectedLabelPart[] = []
    for (const [key, handle] of selectionHandles) {
      const intersection = intersectRange(range, handle.dom)
      if (!intersection) continue
      const item = items.find((entry) => entry.key === key) ?? null
      const selected = normalizedLabelText(intersection.toString())
      const whole = normalizedLabelText(handle.dom.textContent ?? '')
      parts.push({
        key,
        item,
        handle,
        range: intersection,
        full: selected !== '' && selected === whole,
        writable: item
          ? itemCanWrite(item) && canWriteSource()
          : canWriteSource(),
      })
    }
    return parts.sort((left, right) =>
      left.handle.dom.compareDocumentPosition(right.handle.dom) &
      Node.DOCUMENT_POSITION_FOLLOWING
        ? -1
        : 1,
    )
  }

  function checklistClipboardParts(): SelectedLabelPart[] | null {
    if (!checklistElement) return null
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null
    }
    const range = selection.getRangeAt(0)
    if (
      !checklistElement.contains(range.startContainer) ||
      !checklistElement.contains(range.endContainer)
    ) {
      return null
    }
    const parts = selectedLabelParts(range)
    return parts.length > 0 ? parts : null
  }

  type CopiedLabel = NonNullable<
    ReturnType<RichTextSelectionHandle['copyRange']>
  >

  function copiedLabels(
    parts: SelectedLabelPart[],
  ): Array<{ part: SelectedLabelPart; value: CopiedLabel }> {
    return parts.flatMap((part) => {
      const value = part.handle.copyRange(part.range)
      return value ? [{ part, value }] : []
    })
  }

  function clipboardEntries(
    values: Array<{ part: SelectedLabelPart; value: CopiedLabel }>,
  ): ChecklistClipboardEntry[] {
    return values.map(({ part, value }) => {
      const item = part.item
      // DR-0060: an entry block is no document; its label and checked
      // state are all of it (FR-CHECK-091).
      return {
        html: value.html,
        text: value.text,
        ...(item ? { indent: item.indent, done: item.done } : {}),
      }
    })
  }

  function writeChecklistClipboard(
    data: ClipboardData,
    parts: SelectedLabelPart[],
  ): boolean {
    const values = copiedLabels(parts)
    if (values.length === 0) return false
    data.clearData()
    data.setData(
      'text/html',
      values.map(({ value }) => value.html).join(''),
    )
    data.setData(
      'text/plain',
      values.map(({ value }) => value.text).join('\n'),
    )
    data.setData(
      CHECKLIST_CLIPBOARD_MIME,
      serializeChecklistClipboard(clipboardEntries(values)),
    )
    if (values.length === 1) {
      const value = values[0]?.value
      if (value) data.setData(PLANRS_CLIPBOARD_MIME, value.planrs)
    }
    return true
  }

  /**
   * Copy a selection that lies wholly in this checklist. False leaves it to
   * the label editor that holds it.
   */
  function copyChecklistSelection(data: ClipboardData): boolean {
    const parts = checklistClipboardParts()
    if (!parts || !writeChecklistClipboard(data, parts)) return false
    deactivateSelectionBridge(true)
    return true
  }

  function cutChecklistSelection(data: ClipboardData): boolean {
    const parts = checklistClipboardParts()
    if (!parts) return false
    const writable = parts.filter((part) =>
      part.writable,
    )
    if (writable.length === 0) return false
    if (!writeChecklistClipboard(data, parts)) return false
    removeCutParts(writable)
    deactivateSelectionBridge(true)
    return true
  }

  function removeCutParts(parts: SelectedLabelPart[]): void {
    // A cut inside one label is an ordinary text edit in that label's editor.
    const only = parts.length === 1 ? parts[0] : undefined
    if (!onCutSelection || (only && !only.full)) {
      for (const part of parts) {
        if (part.item && part.full) onRemove(part.item)
        else part.handle.deleteRange(part.range)
      }
      return
    }
    const removed: ChecklistItemState[] = []
    const trimmed: Array<{ item: ChecklistItemState; html: string }> = []
    for (const part of parts) {
      if (part.item && part.full) {
        removed.push(part.item)
      } else if (part.handle.deleteRange(part.range) && part.item) {
        // Removing an entry re-renders the rows after it from their stored
        // labels, so the trimmed text has to be saved with the cut.
        trimmed.push({
          item: part.item,
          html: part.handle.isEmpty() ? '' : part.handle.html(),
        })
      }
    }
    onCutSelection(removed, trimmed)
  }

  /** The page cuts a selection that reaches beyond this checklist. */
  function handlePageCut(event: Event): void {
    const range = (event as CustomEvent<{ range?: Range }>).detail?.range
    if (!range) return
    removeCutParts(
      selectedLabelParts(range).filter(
        (part) =>
          part.writable,
      ),
    )
  }

  /**
   * The page asks, before a cut that reaches beyond this checklist, whether
   * the cut would take every entry: each one inside the range with its whole
   * label (FR-SECTION-068).
   */
  function handlePageCovers(event: Event): void {
    const detail = (event as CustomEvent<Partial<PageCoversDetail>>).detail
    if (!detail?.range) return
    const parts = selectedLabelParts(detail.range)
    // An entry being typed is not saved yet, and not the page's to remove.
    const typing =
      (
        draftElement?.querySelector('.rich-text-content')?.textContent ?? ''
      ).trim() !== ''
    detail.covered =
      !typing &&
      items.length > 0 &&
      items.every((item) =>
        parts.some(
          (part) => part.item?.key === item.key && part.full && part.writable,
        ),
      )
  }

  /**
   * The page copies or cuts a selection that reaches beyond this checklist;
   * answer with the entries inside it (FR-SECTION-057).
   */
  function handlePageCopy(event: Event): void {
    const detail = (event as CustomEvent<Partial<PageCopyDetail>>).detail
    if (!detail?.range || !Array.isArray(detail.entries)) return
    detail.entries.push(
      ...clipboardEntries(copiedLabels(selectedLabelParts(detail.range))),
    )
  }

  function eventElement(event: Event): Element | null {
    const target = event.target
    if (target instanceof Element) return target
    return target instanceof Node ? target.parentElement : null
  }

  function caretInsideLabel(): boolean {
    const selection = window.getSelection()
    const anchor =
      selection?.anchorNode instanceof Element
        ? selection.anchorNode
        : selection?.anchorNode?.parentElement
    return Boolean(anchor?.closest('.rich-text-editor'))
  }

  function handleChecklistKeydown(event: KeyboardEvent): void {
    if (
      event.key !== 'Tab' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return
    }
    const target = event.target
    if (!(target instanceof Element)) return
    const row = target.closest('.check-row')
    if (!row) return
    if (row.classList.contains('checklist-draft')) {
      if (!draft) return
      const direction: -1 | 1 = event.shiftKey ? -1 : 1
      const previousIndex = draftAfterIndex()
      const previous = previousIndex >= 0 ? items[previousIndex] : items.at(-1)
      const max = Math.min(
        (previous?.indent ?? -1) + 1,
        MAX_CHECKLIST_INDENT,
      )
      if (direction > 0 ? draft.indent >= max : draft.indent <= 0) return
      event.preventDefault()
      event.stopPropagation()
      onDraftIndent(direction)
      return
    }
    // FR-CHECK-036: Tab indents from the label only. On the checkbox or a row
    // button it is plain focus navigation, so walking the list with Tab does
    // not restructure it.
    if (!target.closest('.check-row .rich-text-editor')) return
    const key = row.getAttribute('data-checklist-key')
    const itemIndex = key ? items.findIndex((entry) => entry.key === key) : -1
    const item = itemIndex >= 0 ? items[itemIndex] : null
    if (!item || !itemEditable(item)) return
    const indentOf = (entry: ChecklistItemState): number =>
      pendingIndents.get(entry.key) ?? entry.indent
    const currentIndent = indentOf(item)
    const direction: -1 | 1 = event.shiftKey ? -1 : 1
    // Compute subtree end using effective indents so rapid Tab / Shift+Tab
    // updates the row and its descendants consistently before `items` flushes.
    let subtreeEnd = itemIndex + 1
    let deepest = currentIndent
    for (let at = itemIndex + 1; at < items.length; at += 1) {
      const next = items[at]
      if (!next) break
      if (next.foreign) continue
      const nextIndent = indentOf(next)
      if (nextIndent <= currentIndent) break
      deepest = Math.max(deepest, nextIndent)
      subtreeEnd = at + 1
    }
    if (direction < 0) {
      if (currentIndent <= 0) return
    } else {
      let previous: ChecklistItemState | undefined
      for (let at = itemIndex - 1; at >= 0; at -= 1) {
        const candidate = items[at]
        if (candidate && !candidate.foreign) {
          previous = candidate
          break
        }
      }
      const max = Math.min(
        (previous ? indentOf(previous) : -1) + 1,
        MAX_CHECKLIST_INDENT,
      )
      if (!previous || currentIndent >= max || deepest >= MAX_CHECKLIST_INDENT) {
        return
      }
    }
    event.preventDefault()
    event.stopPropagation()
    for (let at = itemIndex; at < subtreeEnd; at += 1) {
      const entry = items[at]
      if (!entry || entry.foreign) continue
      pendingIndents.set(
        entry.key,
        Math.max(0, Math.min(MAX_CHECKLIST_INDENT, indentOf(entry) + direction)),
      )
    }
    onIndent(item, direction)
  }

  function preventUnlabelledInput(event: InputEvent): void {
    if (caretInsideLabel()) return
    event.preventDefault()
  }

  // Clipboard commands for selections inside this checklist reach it before
  // the label editors do.
  $effect(() => {
    if (!checklistElement) return
    return registerClipboardOwner(checklistElement, {
      order: 'outer',
      copy: ({ cut, data }) =>
        cut ? cutChecklistSelection(data) : copyChecklistSelection(data),
      // Only a label takes a paste; anywhere else in the list it is dropped.
      // The page editor around the list is no label: a paste on a checkbox
      // must not reach it (FR-IMAGE-027).
      paste: ({ target }) => {
        const editor = target.closest('.rich-text-editor')
        return !editor || !checklistElement?.contains(editor)
      },
    })
  })

  function setListEditable(editable: boolean): void {
    const list = checklistElement?.querySelector<HTMLElement>('.checklist-list')
    if (!list) return
    // Remove `contenteditable` when closing the bridge instead of stamping
    // `contenteditable="false"`, which would block PageSections' cross-entry
    // keyboard/pointer selection bridge on subsequent Shift+Arrow steps.
    if (editable) {
      list.setAttribute('contenteditable', 'true')
      for (const item of list.querySelectorAll<HTMLElement>('li')) {
        item.setAttribute('contenteditable', 'true')
      }
      return
    }
    list.removeAttribute('contenteditable')
    for (const item of list.querySelectorAll<HTMLElement>('li')) {
      item.removeAttribute('contenteditable')
    }
  }

  function selectionSpansMultipleEntries(selection: Selection): boolean {
    if (!checklistElement || selection.rangeCount === 0 || selection.isCollapsed) {
      return false
    }
    const range = selection.getRangeAt(0)
    if (
      !checklistElement.contains(range.startContainer) ||
      !checklistElement.contains(range.endContainer)
    ) {
      return false
    }
    const editorOf = (node: Node): Element | null =>
      (node instanceof Element ? node : node.parentElement)?.closest(
        '.rich-text-content',
      ) ?? null
    const startEditor = editorOf(range.startContainer)
    const endEditor = editorOf(range.endContainer)
    if (startEditor && startEditor === endEditor) return false
    return selectedLabelParts(range).length > 1
  }

  function openSelectionBridge(): void {
    if (selectionBridgeActive) return
    checklistElement?.setAttribute('contenteditable', 'true')
    setListEditable(true)
    selectionBridgeActive = true
  }

  function activateSelectionBridge(event: PointerEvent | MouseEvent): void {
    if (event.button > 0 || !selectionBridgeAvailable) return
    // A touch that goes down may become a scroll, which must leave the
    // selection alone; a tap still arrives as the browser's mousedown.
    if ('pointerType' in event && event.pointerType === 'touch') return
    const pressed = eventElement(event)
    // Close any open cross-entry bridge before a new press places a caret so
    // the click lands inside the target label editor instead of the outer
    // editable checklist container (FR-CHECK-004, FR-CHECK-051).
    if (selectionBridgeActive) {
      deactivateSelectionBridge(true)
    }
    // FR-CHECK-061: a press on a row's grip starts a reorder, not a
    // selection. The grip sits inside the page editor, so it would otherwise
    // anchor a selection there that the drag then extends over every label
    // it passes.
    if (
      pressed?.closest(
        '[data-checklist-handle], .check-row-actions, .checklist-add-item',
      )
    ) {
      bridgeAnchor = null
      return
    }
    const sourceEditor = pressed?.closest('.rich-text-content')
    if (!sourceEditor) {
      bridgeAnchor = null
      return
    }
    const start = caretRangeAtPoint(event.clientX, event.clientY)
    bridgeAnchor = start
      ? {
          node: start.startContainer,
          offset: start.startOffset,
          editor: sourceEditor,
        }
      : null
  }

  /**
   * ProseMirror keeps a native drag inside the editor that owns the anchor, so
   * once the pointer enters another label the bridge owns the range and asks
   * the browser for the caret at the pointer position.
   */
  function extendChecklistSelection(event: PointerEvent): void {
    if (!bridgeAnchor) return
    // Moving a finger scrolls; touch selections grow by their native handles.
    if (event.pointerType === 'touch') return
    if (event.type === 'pointermove' && (event.buttons & 1) === 0) return
    const focus = caretRangeAtPoint(event.clientX, event.clientY)
    if (!focus) return
    const focusElement =
      focus.startContainer instanceof Element
        ? focus.startContainer
        : (focus.startContainer.parentElement ?? null)
    const focusEditor = focusElement?.closest('.rich-text-content')
    if (!focusEditor || focusEditor === bridgeAnchor.editor) return
    openSelectionBridge()
    const selection = window.getSelection()
    if (!selection) return
    try {
      selection.setBaseAndExtent(
        bridgeAnchor.node,
        bridgeAnchor.offset,
        focus.startContainer,
        focus.startOffset,
      )
    } catch {
      return
    }
  }

  function deactivateSelectionBridge(force: boolean | Event = false): void {
    bridgeAnchor = null
    if (!selectionBridgeActive) return
    const forced = force === true
    const selection = window.getSelection()
    if (!forced && selection && selectionSpansMultipleEntries(selection)) {
      // Keep the bridge open for copy/cut across entries, and keep focus on
      // the checklist instead of blurring to `document.body` so keyboard
      // shortcuts and Shift+Arrow continue working cleanly.
      return
    }
    selectionBridgeActive = false
    checklistElement?.removeAttribute('contenteditable')
    setListEditable(false)
    if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
      return
    }
    const anchor =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode?.parentElement
    const editorElement = anchor?.closest<HTMLElement>('.rich-text-content')
    if (!editorElement) return
    const handle = [...selectionHandles.values()].find(
      (entry) => entry.dom === editorElement,
    )
    if (handle?.focusRange(selection.getRangeAt(0).cloneRange())) return
    if (document.activeElement !== editorElement) {
      editorElement.focus({ preventScroll: true })
    }
  }

  $effect(() => {
    if (!selectionBridgeActive) return
    const handleSelectionChange = (): void => {
      if (bridgeAnchor) return
      const selection = window.getSelection()
      if (!selection || !selectionSpansMultipleEntries(selection)) {
        deactivateSelectionBridge(true)
      }
    }
    document.addEventListener('selectionchange', handleSelectionChange)
    return () =>
      document.removeEventListener('selectionchange', handleSelectionChange)
  })

  function handleAddItem(): void {
    const last = [...items].reverse().find((entry) => !entry.foreign)
    if (!last) return
    onEnterItem({ ...last, indent: 0 })
  }

  /**
   * FR-CHECK-060: the page puts a caret in one of the labels
   * (`PLACE_CARET_EVENT`), as for a press beside the content
   * (FR-SECTION-070), while a selection across entries still holds the
   * bridge open. The open bridge makes the whole checklist one editing host,
   * so the label could not take focus or the caret and the old selection
   * stayed. Close the bridge first; the label then takes the caret itself.
   */
  $effect(() => {
    const element = checklistElement
    if (!element) return
    const handler = (): void => deactivateSelectionBridge(true)
    element.addEventListener(PLACE_CARET_EVENT, handler, true)
    return () => element.removeEventListener(PLACE_CARET_EVENT, handler, true)
  })

  $effect(() => {
    const element = checklistElement
    if (!element) return
    const handler = (event: KeyboardEvent) => handleChecklistKeydown(event)
    element.addEventListener('keydown', handler, true)
    return () => element.removeEventListener('keydown', handler, true)
  })

  /**
   * FR-CHECK-053: a press on a checkbox, or on the label around it that is
   * as tall as the row, ticks it and does nothing to the selection. Left to
   * the browser, a press that moves a little before it lifts is no click and
   * leaves the selection in that label, in front of the checkbox, where no
   * editor holds it.
   */
  $effect(() => {
    const element = checklistElement
    if (!element) return
    const handler = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Element && target.closest('.check-row > label')) {
        event.preventDefault()
      }
    }
    element.addEventListener('mousedown', handler)
    return () => element.removeEventListener('mousedown', handler)
  })

  $effect(() => {
    const element = checklistElement
    if (!element) return
    element.addEventListener(PAGE_CUT_EVENT, handlePageCut)
    element.addEventListener(PAGE_COVERS_EVENT, handlePageCovers)
    element.addEventListener(PAGE_COPY_EVENT, handlePageCopy)
    return () => {
      element.removeEventListener(PAGE_CUT_EVENT, handlePageCut)
      element.removeEventListener(PAGE_COVERS_EVENT, handlePageCovers)
      element.removeEventListener(PAGE_COPY_EVENT, handlePageCopy)
    }
  })

  $effect(() => {
    if (draftElement && draft) {
      draftElement.dataset.indent = String(draft.indent)
    }
  })

  $effect.pre(() => {
    // Fill the shared editor config before rows mount and update it in place
    // so mounted rows see later user-directory, reference, or collaboration
    // changes.
    rowConfig.labelName = labelName
    rowConfig.collaborationFor = collaborationFor
    rowConfig.linkOptions = linkOptions
    rowConfig.currentUser = currentUser
    rowConfig.users = users
    rowConfig.resolveReferenceValue = resolveReferenceValue
    rowConfig.resolveReferencePropertyValue = resolveReferencePropertyValue
    rowConfig.openDocumentReference = openDocumentReference
    rowConfig.openUser = openUser
    rowConfig.loadReferenceTarget = loadReferenceTarget
    rowConfig.onError = onError
  })

  $effect(() => {
    // Keep the list alive across route changes and drop mounted editors.
    return () => destroyRows()
  })
</script>

<svelte:window
  onpointerup={deactivateSelectionBridge}
  onpointercancel={deactivateSelectionBridge}
/>

{#if supported}
  <div
    class="checklist"
    class:is-dragging={dropActive || dragKey !== null}
    bind:this={checklistElement}
    contenteditable={selectionBridge ? 'true' : undefined}
    onpointerdowncapture={activateSelectionBridge}
    onpointermovecapture={extendChecklistSelection}
    onmousedowncapture={activateSelectionBridge}
    onbeforeinput={preventUnlabelledInput}
  >
    <div class="checklist-editor" bind:this={listRoot}></div>
    {#if canWriteSource() && reorderable && !draft && items.length > 0}
      <button
        type="button"
        class="checklist-add-item"
        contenteditable="false"
        data-touch-drag-ignore
        onclick={handleAddItem}
      >
        <span aria-hidden="true">+</span>
        <span>Add item</span>
      </button>
    {/if}
  </div>
{:else}
  <p class="muted small">
    This page uses an older checklist format. Create a new page to use
    document-backed checklist items.
  </p>
{/if}
