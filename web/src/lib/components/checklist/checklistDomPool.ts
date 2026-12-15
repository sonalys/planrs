import { flushSync, mount, unmount, untrack, type ComponentProps } from 'svelte'
import type {
  AwarenessBlockSelection,
  AwarenessSelectionPart,
} from '@/lib/collab/awareness'
import { entryLabels, labelDocElement } from '@/lib/collab/entryLabels.svelte'
import { richTextToPlainText } from '@/lib/editor/richText'
import type {
  ChecklistDraft,
  ChecklistItemState,
} from '@/lib/models/page/checklist'
import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
import {
  PLACE_CARET_EVENT,
  type PlaceCaretDetail,
  type RichTextSelectionHandle,
} from '@/lib/editor/richTextSelection'
import {
  isReadOnlyField,
  moveReadOnlyCaret,
} from '@/lib/navigation/readOnlyCaret'
import type { ArrowAxis } from '@/lib/navigation/pageSectionFocus'
import { checklistListHTML } from '@/lib/editor/checklistList'
import { MAX_CHECKLIST_INDENT } from '@/lib/models/page/checklistIndent'
import type RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import BlockPlaceholder, {
  reportBlockError,
} from '@/lib/components/page/BlockPlaceholder.svelte'
import { reconcileChildren } from '@/lib/utils/reconcileChildren'
import ChecklistDraftContent from './ChecklistDraftContent.svelte'
import {
  domPointAtTextOffset,
  serializePassiveLabelSelection,
  textOffsetInContainer,
} from './checklistLabelPreview'
import ChecklistRowContent from './ChecklistRowContent.svelte'
import {
  createChecklistRowState,
  type ChecklistRowConfig,
  type ChecklistRowState,
} from './checklistRowState.svelte'

type RichTextEditorProps = ComponentProps<typeof RichTextEditor>
const DEFERRED_ROW_START_INDEX = 40
const MAX_WARM_ROWS = 3

interface ChecklistPoolSnapshot {
  items: ChecklistItemState[]
  draft: ChecklistDraft | null
  labelName: string
  canWriteSource: boolean
  itemCanWrite: (item: ChecklistItemState) => boolean
  remoteSelections: Record<string, AwarenessBlockSelection[]>
  referenceValues: Record<string, string>
  dragKey: string | null
  drop: { index: number } | null
  dropActive: boolean
  reorderable: boolean
}

interface ChecklistDomPoolHost {
  rowConfig: ChecklistRowConfig
  canWriteSource: () => boolean
  onToggle: (item: ChecklistItemState) => void
  onIndent: (item: ChecklistItemState, direction: -1 | 1) => void
  onRemove: (item: ChecklistItemState) => void
  onEnterItem: (item: ChecklistItemState) => 'keep' | undefined
  onDraftEnter: (html: string) => 'clear' | undefined
  onDraftLabel: (html: string, key: string) => void
  onDraftBlur: (html: string, key: string) => void
  onDraftNavigate: (direction: -1 | 1) => void
  onDraftIndent: (direction: -1 | 1) => void
  readonly onBackspaceEmptyItem:
    | ((item: ChecklistItemState) => void)
    | undefined
  readonly onDraftBackspace: (() => void) | undefined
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
  onFocusAdjacent: (
    item: ChecklistItemState,
    direction: -1 | 1,
    axis?: ArrowAxis,
  ) => void
  onDragStart: (event: DragEvent, key: string) => void
  onDragEnd: () => void
  onSlotDragOver: (event: DragEvent, index: number) => void
  onSlotDrop: (event: DragEvent, index: number) => void
  onReorderKeydown: (event: KeyboardEvent, key: string) => void
  onRegisterSelectionHandle: (
    key: string,
    handle: RichTextSelectionHandle | null,
  ) => void
}

interface ChecklistDomPool {
  reconcile: (
    listRoot: HTMLDivElement | null,
    snapshot: ChecklistPoolSnapshot,
  ) => void
  setActiveRow: (key: string | null) => void
  setRemoteActiveSections: (sections: ReadonlySet<string>) => void
  notePointerDown: (event: Event) => void
  commitPointerUp: () => void
  activateRowForEvent: (event: Event) => void
  handlesPassiveSelectionHolder: (
    holder: HTMLElement,
    checklistEl: HTMLElement,
  ) => boolean
  serializePassiveSelection: (
    selection: Selection,
    checklistEl: HTMLElement,
  ) => AwarenessSelectionPart[]
  syncDraftIndent: (indent: number) => void
  getDraftElement: () => HTMLLIElement | null
  handleChecklistKeydown: (event: KeyboardEvent) => void
  destroyRows: () => void
}

interface ShownRow {
  item: ChecklistItemState
  writable: boolean
  reorderable: boolean
  dragging: boolean
  deferred: boolean
  labelName: string
  checkbox: HTMLInputElement | null
}

function draftAfterIndex(
  items: ChecklistItemState[],
  draft: ChecklistDraft | null,
): number {
  if (!draft?.afterTargetId) return -1
  const anchor = items.findIndex(
    (item) => item.targetId === draft.afterTargetId,
  )
  if (anchor < 0) return -1
  const base = items[anchor]?.indent ?? 0
  let end = anchor + 1
  while (end < items.length && (items[end]?.indent ?? 0) > base) end += 1
  return end - 1
}

function rowBlockType(item: ChecklistItemState): string {
  return item.foreign ? item.foreign.type : 'entry'
}

export function createChecklistDomPool(
  host: ChecklistDomPoolHost,
): ChecklistDomPool {
  const rowStates = new Map<string, ChecklistRowState>()
  const rowInstances = new Map<string, unknown>()
  const rowElements = new Map<string, HTMLLIElement>()
  const pendingIndents = new Map<string, number>()

  const placeholderRows = new WeakMap<
    HTMLLIElement,
    { item: ChecklistItemState; writable: boolean }
  >()
  const shownRows = new WeakMap<HTMLLIElement, ShownRow>()
  const rowPresses = new WeakMap<HTMLElement, { x: number; y: number }>()

  let slots: Array<{ element: HTMLLIElement; index: number }> = []
  let renderedKeys = ''
  let currentRoot: HTMLDivElement | null = null
  let draftElement: HTMLLIElement | null = null
  let draftInput: HTMLInputElement | null = null
  let draftInstance: unknown = null
  let draftKey: string | null = null
  const warmRowKeys: string[] = []
  let pointerDownKey: string | null = null
  let pointerDownInteractive: 'link' | 'pill' | null = null
  let remoteActiveSections: ReadonlySet<string> = new Set()

  function evictWarmRows(): void {
    while (warmRowKeys.length > MAX_WARM_ROWS) {
      let evictIndex = -1
      for (let i = warmRowKeys.length - 1; i >= 0; i -= 1) {
        const candidateKey = warmRowKeys[i]
        if (!candidateKey) continue
        const rowEl = rowElements.get(candidateKey)
        const activeEl = document.activeElement
        if (rowEl && activeEl && rowEl.contains(activeEl)) continue
        evictIndex = i
        break
      }
      if (evictIndex < 0) break
      const [evicted] = warmRowKeys.splice(evictIndex, 1)
      if (!evicted) continue
      const evictedState = rowStates.get(evicted)
      if (evictedState?.active) evictedState.active = false
    }
  }

  function setActiveRow(key: string | null): void {
    if (!key) return
    const existing = warmRowKeys.indexOf(key)
    if (existing >= 0) warmRowKeys.splice(existing, 1)
    warmRowKeys.unshift(key)
    const nextState = rowStates.get(key)
    if (nextState && !nextState.active) nextState.active = true
    evictWarmRows()
  }

  function setRemoteActiveSections(sections: ReadonlySet<string>): void {
    remoteActiveSections = sections
    for (const state of rowStates.values()) {
      const next = sections.has(`checklist:${state.item.targetId}`)
      if (state.remoteActive !== next) state.remoteActive = next
    }
  }

  function activateRowSync(key: string): void {
    const state = rowStates.get(key)
    if (!state || state.active || !itemEditable(state.item)) return
    try {
      flushSync(() => {
        setActiveRow(key)
      })
    } catch {
      setActiveRow(key)
    }
  }

  function deactivateRow(_key: string): void {}

  function eventRowContent(event: Event): {
    contentEl: HTMLElement
    key: string
  } | null {
    const target = event.target
    const element =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null
    if (!element) return null
    const contentEl = element.closest<HTMLElement>('.rich-text-content')
    if (!contentEl) return null
    const rowEl = contentEl.closest<HTMLElement>('.check-row')
    if (!rowEl || rowEl.classList.contains('checklist-draft')) return null
    const key = rowEl.dataset.checklistKey
    return key ? { contentEl, key } : null
  }

  function notePointerDown(event: Event): void {
    const found = eventRowContent(event)
    if (!found) {
      pointerDownKey = null
      pointerDownInteractive = null
      return
    }
    const state = rowStates.get(found.key)
    if (state && !state.active && !state.remoteActive && itemEditable(state.item)) {
      pointerDownKey = found.key
      const target = event.target
      const element =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null
      pointerDownInteractive = element?.closest('[data-doc-ref], [data-user-id]')
        ? 'pill'
        : element?.closest('a[href]')
          ? 'link'
          : null
    } else {
      pointerDownKey = null
      pointerDownInteractive = null
    }
  }

  function commitPointerUp(): void {
    const key = pointerDownKey
    const interactive = pointerDownInteractive
    pointerDownKey = null
    pointerDownInteractive = null
    if (!key) return
    const state = rowStates.get(key)
    if (!state || state.active || state.remoteActive || !itemEditable(state.item)) {
      return
    }
    const rowEl = rowElements.get(key)
    const contentEl = rowEl?.querySelector<HTMLElement>('.rich-text-content')
    if (!contentEl) return
    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      const anchor = selection.anchorNode
      const focus = selection.focusNode
      const anchorInside = Boolean(anchor && contentEl.contains(anchor))
      const focusInside = Boolean(focus && contentEl.contains(focus))
      if (!anchorInside && !focusInside) return
      if (anchorInside !== focusInside) {
        const other = anchorInside ? focus : anchor
        const otherEl =
          other instanceof Element ? other : (other?.parentElement ?? null)
        const otherEditor = otherEl?.closest('.rich-text-content')
        if (otherEditor?.classList.contains('ProseMirror')) {
          return
        }
        if (anchorInside && otherEl?.closest('.check-label-editor')) {
          activateRowSync(key)
          document.dispatchEvent(new CustomEvent('planrs-show-bubble-menu'))
        }
        return
      }
      activateRowSync(key)
      return
    }
    const activeInside = Boolean(
      document.activeElement && contentEl.contains(document.activeElement),
    )
    const selectionInside = Boolean(
      selection?.anchorNode && contentEl.contains(selection.anchorNode),
    )
    if (activeInside || selectionInside) {
      if (interactive === 'pill') return
      if (interactive === 'link') {
        setTimeout(() => {
          if (!contentEl.isConnected) return
          const latest = rowStates.get(key)
          if (
            !latest ||
            latest.active ||
            latest.remoteActive ||
            !itemEditable(latest.item)
          ) {
            return
          }
          if (
            document.activeElement &&
            contentEl.contains(document.activeElement)
          ) {
            activateRowSync(key)
          }
        }, 0)
        return
      }
      activateRowSync(key)
    }
  }

  function activateRowForEvent(event: Event): void {
    const found = eventRowContent(event)
    if (!found) return
    const { contentEl, key } = found
    const state = rowStates.get(key)
    if (!state || state.active || state.remoteActive) return
    if (!itemEditable(state.item)) {
      if (event.type === PLACE_CARET_EVENT && isReadOnlyField(contentEl)) {
        const detail = (event as CustomEvent<Partial<PlaceCaretDetail>>).detail
        if (detail?.node && typeof detail.offset === 'number') {
          const selection = window.getSelection()
          try {
            selection?.setBaseAndExtent(
              detail.node,
              detail.offset,
              detail.node,
              detail.offset,
            )
            contentEl.focus({ preventScroll: true })
            event.stopPropagation()
            detail.placed = true
          } catch {}
        }
      }
      return
    }
    if (event.type === 'focusin') {
      if (pointerDownKey === key) return
      const selection = window.getSelection()
      if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
        const range = selection.getRangeAt(0)
        if (
          !contentEl.contains(range.startContainer) ||
          !contentEl.contains(range.endContainer)
        ) {
          return
        }
      }
    }
    if (event.type === PLACE_CARET_EVENT) {
      const detail = (event as CustomEvent<PlaceCaretDetail>).detail
      const offset = detail
        ? textOffsetInContainer(contentEl, detail.node, detail.offset)
        : 0
      activateRowSync(key)
      if (detail) {
        const mapped = domPointAtTextOffset(contentEl, offset)
        detail.node = mapped.node
        detail.offset = mapped.offset
      }
      return
    }
    activateRowSync(key)
  }

  function passiveLabelTarget(holder: HTMLElement, checklistEl: HTMLElement) {
    if (!checklistEl.contains(holder) || !holder.matches('.check-label-editor')) {
      return null
    }
    const contentEl = holder.querySelector<HTMLElement>('.rich-text-content')
    if (!contentEl || contentEl.classList.contains('ProseMirror')) return null
    const selectionKey = holder.dataset.selectionKey?.trim() ?? ''
    if (!selectionKey.startsWith('checklist:')) return null
    const targetId = selectionKey.slice('checklist:'.length)
    let collab: ReturnType<ChecklistRowConfig['collaborationFor']> = null
    try {
      collab = host.rowConfig.collaborationFor(selectionKey)
    } catch {
      return null
    }
    if (!collab) return null
    const label = entryLabels(collab.doc).label(targetId)
    const labelDoc = label ? labelDocElement(label) : null
    if (!labelDoc) return null
    return { contentEl, labelDoc, selectionKey }
  }

  function handlesPassiveSelectionHolder(
    holder: HTMLElement,
    checklistEl: HTMLElement,
  ): boolean {
    return passiveLabelTarget(holder, checklistEl) !== null
  }

  function serializePassiveSelection(
    selection: Selection,
    checklistEl: HTMLElement,
  ): AwarenessSelectionPart[] {
    if (selection.rangeCount === 0) return []
    const range = selection.getRangeAt(0)
    const parts: AwarenessSelectionPart[] = []
    for (const holder of checklistEl.querySelectorAll<HTMLElement>(
      '.check-label-editor[data-selection-key]',
    )) {
      let intersects = false
      try {
        intersects = range.intersectsNode(holder)
      } catch {
        intersects = false
      }
      if (!intersects) continue
      const target = passiveLabelTarget(holder, checklistEl)
      if (!target) continue
      parts.push(
        ...serializePassiveLabelSelection(
          target.labelDoc,
          target.contentEl,
          range,
          target.selectionKey,
        ),
      )
    }
    return parts
  }

  let latest: ChecklistPoolSnapshot = {
    items: [],
    draft: null,
    labelName: '',
    canWriteSource: false,
    itemCanWrite: () => false,
    remoteSelections: {},
    referenceValues: {},
    dragKey: null,
    drop: null,
    dropActive: false,
    reorderable: true,
  }

  function itemForKey(key: string): ChecklistItemState | null {
    return latest.items.find((entry) => entry.key === key) ?? null
  }

  function itemEditable(item: ChecklistItemState): boolean {
    return host.canWriteSource() && latest.itemCanWrite(item)
  }

  function rowProps(item: ChecklistItemState) {
    return {
      row: rowStates.get(item.key) as ChecklistRowState,
      onActivate: activateRowSync,
      onDeactivate: deactivateRow,
      onRemove: host.onRemove,
      onEnterItem: host.onEnterItem,
      onBackspaceEmptyItem: host.onBackspaceEmptyItem,
      onReferencesChange: host.onReferencesChange,
      onPasteEntries: host.onPasteEntries,
      onFocusAdjacent: host.onFocusAdjacent,
      onRegisterSelectionHandle: host.onRegisterSelectionHandle,
    }
  }

  function createSlot(index: number): HTMLLIElement {
    const slot = document.createElement('li')
    slot.className = 'check-slot'
    slot.setAttribute('role', 'presentation')
    slot.setAttribute('aria-hidden', 'true')
    slot.dataset.dropProxy = ''
    slot.addEventListener('dragover', (event) =>
      host.onSlotDragOver(event, index),
    )
    slot.addEventListener('drop', (event) => host.onSlotDrop(event, index))
    slots.push({ element: slot, index })
    return slot
  }

  function handleRowPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return
    const row = event.currentTarget
    if (!(row instanceof HTMLElement)) return
    rowPresses.set(row, { x: event.clientX, y: event.clientY })
  }

  function handleRowClick(event: MouseEvent, item: ChecklistItemState): void {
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
    if (event.detail === 0 || !itemEditable(item)) {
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
      if (action.dataset.rowAction === 'remove') host.onRemove(item)
      return
    }
  }

  function reorderKeydown(event: KeyboardEvent, key: string): void {
    if (
      !event.altKey ||
      (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
    ) {
      return
    }
    if (!latest.reorderable) return
    event.preventDefault()
    event.stopPropagation()
    host.onReorderKeydown(event, key)
  }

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
    li.classList.toggle('dragging', latest.dragKey === item.key)
    li.title = item.error ?? ''

    const checkbox = li.querySelector<HTMLInputElement>(
      ':scope > label > input[type="checkbox"]',
    )
    if (checkbox) {
      checkbox.checked = item.done
      checkbox.disabled = !writable
      checkbox.setAttribute(
        'aria-label',
        `Mark ${richTextToPlainText(item.label) || latest.labelName} complete`,
      )
      checkbox.addEventListener('change', () => {
        const current = itemForKey(item.key) ?? item
        host.onToggle(current)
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
        active: warmRowKeys.includes(item.key),
        remoteActive: remoteActiveSections.has(`checklist:${item.targetId}`),
        dragKey: latest.dragKey,
        drop: latest.drop,
        dropActive: latest.dropActive,
        reorderable: latest.reorderable,
        remoteSelections: latest.remoteSelections,
        referenceValues: latest.referenceValues,
        config: host.rowConfig,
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
      host.onDragStart(event, item.key)
    })
    li.addEventListener('dragend', () => host.onDragEnd())
    li.addEventListener('pointerdown', handleRowPointerDown)
    li.addEventListener('click', (event) => {
      const current = itemForKey(item.key) ?? item
      handleRowClick(event, current)
    })
    li.addEventListener('keydown', (event) => reorderKeydown(event, item.key))
  }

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
              ? () => host.onRemove(itemForKey(item.key) ?? item)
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

  function updateRowElement(
    li: HTMLLIElement,
    item: ChecklistItemState,
    index: number,
  ): void {
    const writable = itemEditable(item)
    const dragging = latest.dragKey === item.key
    const deferred = index >= DEFERRED_ROW_START_INDEX
    const shown = shownRows.get(li)
    if (
      shown?.item === item &&
      shown.writable === writable &&
      shown.reorderable === latest.reorderable &&
      shown.dragging === dragging &&
      shown.deferred === deferred &&
      shown.labelName === latest.labelName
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
      labelName: latest.labelName,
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
        `Mark ${richTextToPlainText(item.label) || latest.labelName} complete`,
      )
    }
  }

  function updateRowState(
    state: ChecklistRowState,
    item: ChecklistItemState,
    index: number,
  ): void {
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
    const remoteActive = remoteActiveSections.has(`checklist:${item.targetId}`)
    if (state.remoteActive !== remoteActive) state.remoteActive = remoteActive
  }

  function refreshRow(
    li: HTMLLIElement,
    item: ChecklistItemState,
    index: number,
  ): HTMLLIElement | null {
    const placeholder = placeholderRows.get(li)
    if (placeholder) {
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

  function updateSlots(): void {
    for (const { element, index } of slots) {
      element.classList.toggle('available', latest.dropActive)
      element.classList.toggle('active', latest.drop?.index === index)
    }
  }

  function disposeRow(key: string): void {
    const warmIdx = warmRowKeys.indexOf(key)
    if (warmIdx >= 0) warmRowKeys.splice(warmIdx, 1)
    if (pointerDownKey === key) pointerDownKey = null
    const instance = rowInstances.get(key)
    if (instance) {
      void unmount(instance as Parameters<typeof unmount>[0])
    }
    rowInstances.delete(key)
    rowStates.delete(key)
    rowElements.delete(key)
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

  function destroyRows(): void {
    for (const key of [...rowInstances.keys()]) disposeRow(key)
    slots = []
    renderedKeys = ''
    destroyDraft()
    currentRoot?.replaceChildren()
  }

  function ensureDraft(): HTMLLIElement | null {
    const { draft } = latest
    if (!draft || !latest.canWriteSource) {
      destroyDraft()
      return null
    }
    if (draftElement && draftKey === draft.key) {
      draftInput?.setAttribute('aria-label', host.rowConfig.labelName)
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
    input.setAttribute('aria-label', host.rowConfig.labelName)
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
        config: host.rowConfig,
        referenceValues: latest.referenceValues,
        onDraftEnter: host.onDraftEnter,
        onDraftLabel: host.onDraftLabel,
        onDraftBlur: host.onDraftBlur,
        onDraftNavigate: host.onDraftNavigate,
        onDraftBackspace: host.onDraftBackspace,
      },
    })
    return li
  }

  function renderSignature(): string {
    const keys = latest.items.map((item) => item.key).join('|')
    const nextDraftKey =
      latest.draft && latest.canWriteSource
        ? `${latest.draft.key}@${latest.draft.afterTargetId ?? ''}`
        : ''
    return `${keys}|${nextDraftKey}|${latest.reorderable ? 'reorder' : 'view'}`
  }

  function renderRows(listRoot: HTMLDivElement): void {
    const live = new Set(latest.items.map((item) => item.key))
    for (const key of [...rowInstances.keys()]) {
      if (!live.has(key)) disposeRow(key)
    }
    const html = checklistListHTML(latest.items)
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
    latest.items.forEach((item, index) => {
      if (latest.reorderable) children.push(createSlot(index))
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
    if (latest.reorderable) children.push(createSlot(latest.items.length))
    const draftRow = ensureDraft()
    if (draftRow) {
      const anchor = draftAfterIndex(latest.items, latest.draft)
      if (anchor >= 0) {
        children.splice(
          latest.reorderable ? anchor * 2 + 2 : anchor + 1,
          0,
          draftRow,
        )
      } else {
        children.push(draftRow)
      }
    }
    reconcileChildren(list, children)
    renderedKeys = renderSignature()
    updateSlots()
  }

  function syncRows(listRoot: HTMLDivElement): void {
    let redraw = false
    latest.items.forEach((item, index) => {
      const li = rowElements.get(item.key)
      if (!li) return
      const next = refreshRow(li, item, index)
      if (next === null) redraw = true
      else if (next !== li) li.replaceWith(next)
    })
    if (redraw) renderRows(listRoot)
    else updateSlots()
  }

  function handleChecklistKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
      return
    }
    const rawTarget = event.target
    if (
      rawTarget instanceof HTMLElement &&
      !rawTarget.classList.contains('ProseMirror')
    ) {
      if (isReadOnlyField(rawTarget)) {
        const row = rawTarget.closest<HTMLElement>('.check-row')
        const key = row?.dataset.checklistKey
        const item = key ? itemForKey(key) : null
        if (
          item &&
          moveReadOnlyCaret(rawTarget, event, (direction, axis) =>
            host.onFocusAdjacent(item, direction === 'previous' ? -1 : 1, axis),
          )
        ) {
          return
        }
      } else {
        const contentEl = rawTarget.closest<HTMLElement>('.rich-text-content')
        if (contentEl && !contentEl.classList.contains('ProseMirror')) {
          const selection = window.getSelection()
          const crossSelection =
            selection &&
            selection.rangeCount > 0 &&
            !selection.isCollapsed &&
            (!contentEl.contains(selection.anchorNode) ||
              !contentEl.contains(selection.focusNode))
          if (!crossSelection) {
            pointerDownKey = null
            activateRowForEvent(event)
          }
        }
      }
    }
    const isTab =
      event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey
    const isAltIndent =
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    if (!isTab && !isAltIndent) {
      return
    }
    const target = event.target
    if (!(target instanceof Element)) return
    if (
      target.closest(
        '[role="dialog"], [role="menu"], [role="listbox"], .mention-picker, .reference-picker',
      ) !== null
    ) {
      return
    }
    const row = target.closest('.check-row')
    if (!row) return
    if (
      isAltIndent &&
      row.querySelector('.mention-picker, .reference-picker') !== null
    ) {
      return
    }
    const direction: -1 | 1 = isTab
      ? event.shiftKey
        ? -1
        : 1
      : event.key === 'ArrowRight'
        ? 1
        : -1
    const { items, draft } = latest
    if (row.classList.contains('checklist-draft')) {
      if (!draft || !latest.canWriteSource || !latest.reorderable) return
      const previousIndex = draftAfterIndex(items, draft)
      const previous = previousIndex >= 0 ? items[previousIndex] : items.at(-1)
      const max = Math.min((previous?.indent ?? -1) + 1, MAX_CHECKLIST_INDENT)
      if (isAltIndent) {
        event.preventDefault()
        event.stopPropagation()
      }
      if (direction > 0 ? draft.indent >= max : draft.indent <= 0) return
      if (!isAltIndent) {
        event.preventDefault()
        event.stopPropagation()
      }
      host.onDraftIndent(direction)
      return
    }
    if (isTab && !target.closest('.check-row .rich-text-editor')) return
    if (!latest.reorderable) return
    const key = row.getAttribute('data-checklist-key')
    const itemIndex = key ? items.findIndex((entry) => entry.key === key) : -1
    const item = itemIndex >= 0 ? items[itemIndex] : null
    if (!item || item.foreign || !itemEditable(item)) return
    if (isAltIndent) {
      event.preventDefault()
      event.stopPropagation()
    }
    const indentOf = (entry: ChecklistItemState): number =>
      pendingIndents.get(entry.key) ?? entry.indent
    const currentIndent = indentOf(item)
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
      if (
        !previous ||
        currentIndent >= max ||
        deepest >= MAX_CHECKLIST_INDENT
      ) {
        return
      }
    }
    if (!isAltIndent) {
      event.preventDefault()
      event.stopPropagation()
    }
    for (let at = itemIndex; at < subtreeEnd; at += 1) {
      const entry = items[at]
      if (!entry || entry.foreign) continue
      pendingIndents.set(
        entry.key,
        Math.max(
          0,
          Math.min(MAX_CHECKLIST_INDENT, indentOf(entry) + direction),
        ),
      )
    }
    host.onIndent(item, direction)
  }

  return {
    reconcile(
      listRoot: HTMLDivElement | null,
      snapshot: ChecklistPoolSnapshot,
    ): void {
      latest = snapshot
      pendingIndents.clear()
      if (listRoot !== currentRoot) {
        renderedKeys = ''
        currentRoot = listRoot
      }
      if (!listRoot) return
      const signature = renderSignature()
      if (signature !== renderedKeys) {
        renderRows(listRoot)
        return
      }
      untrack(() => syncRows(listRoot))
    },
    setActiveRow,
    setRemoteActiveSections,
    notePointerDown,
    commitPointerUp,
    activateRowForEvent,
    handlesPassiveSelectionHolder,
    serializePassiveSelection,
    syncDraftIndent(indent: number): void {
      if (draftElement) {
        draftElement.dataset.indent = String(indent)
      }
    },
    getDraftElement(): HTMLLIElement | null {
      return draftElement
    },
    handleChecklistKeydown,
    destroyRows,
  }
}
