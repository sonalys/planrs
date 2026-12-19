import {
  type AwarenessFlowPointer,
  type AwarenessFlowSelection,
  type AwarenessFlowView,
  type AwarenessSelectionReport,
  CELL_FOCUS_FIELD,
  FLOW_POINTER_FIELD,
  FLOW_SELECTION_FIELD,
  FLOW_VIEW_FIELD,
  MAX_FLOW_SELECTION,
  SELECTION_FIELD,
} from '@/lib/collab/awareness'
import { caretPublishingAllowed } from '@/lib/collab/caretActivation'
import {
  selectAllSelectionScope,
  selectStartScope,
} from '@/lib/collab/textSelection'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import {
  cellFocusKeyFromTarget,
  flashTarget,
  focusElementForKey,
  focusKeyFromSelection,
  focusKeyFromTarget,
  routeFocusKeyFromSelection,
  routeFocusKeyFromTarget,
  scrollIntoContainer,
  scrollToTarget,
  shouldClearSectionFocus,
} from '@/lib/navigation/focusNavigation'
import { type CanvasObjectId, tryTableRowKey } from '@/lib/models/ids'
import {
  REVEAL_TABLE_ROW_EVENT,
  type RevealTableRowDetail,
} from '@/lib/table/tableBodyEvents'
import { tableCellKey } from '@/lib/table/tableCells'
import {
  owningCanvasSectionId,
  type ResolvedPageBlock,
  resolvePageBlock,
} from '@/lib/navigation/blockPath'
import { applySelectAllScope } from '@/lib/editor/selectAll'
import { revealCanvasObjects } from '@/lib/app/canvas/canvas.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

class PresenceState {
  collabFocusKey: string | null = null
  collabCellFocusKey: string | null = null
  collabSelectionSignature = ''
  collabSelectionFrame = 0
  collabSelectionTimer: ReturnType<typeof setTimeout> | null = null
  collabSelectionClearIfEmpty = false
  pointerSelectAllContainer: HTMLElement | null = null

  get flowPointers(): Record<string, AwarenessFlowPointer[]> {
    return pageDocumentState.remoteFlowPointers
  }
  set flowPointers(next: Record<string, AwarenessFlowPointer[]>) {
    pageDocumentState.remoteFlowPointers = next
  }

  get flowSelections(): Record<string, AwarenessFlowSelection[]> {
    return pageDocumentState.remoteFlowSelections
  }
  set flowSelections(next: Record<string, AwarenessFlowSelection[]>) {
    pageDocumentState.remoteFlowSelections = next
  }

  get flowViews(): Record<string, AwarenessFlowView[]> {
    return pageDocumentState.remoteFlowViews
  }
  set flowViews(next: Record<string, AwarenessFlowView[]>) {
    pageDocumentState.remoteFlowViews = next
  }
}

export const presenceState = new PresenceState()
const FLOW_AWARENESS_THROTTLE_MS = 50
const MAX_FLOW_KEY_LENGTH = 128
const MIN_FLOW_COORD = -100_000
const MAX_FLOW_COORD = 100_000
const MIN_FLOW_ZOOM = 0.05
const MAX_FLOW_ZOOM = 8
const FLOW_CONTROL_CHARS = /[\u0000-\u001f\u007f]/

let flowPointerTimer: ReturnType<typeof setTimeout> | null = null
let flowPointerSentAt = 0
let flowPointerSent = ''
let flowPointerPendingAutomation = ''
let flowSelectionSent = ''
let flowViewTimer: ReturnType<typeof setTimeout> | null = null
let flowViewSentAt = 0
let flowViewSent = ''
let flowViewPendingAutomation = ''

function cleanFlowId(value: string): string | null {
  if (value.length === 0 || value.length > MAX_FLOW_KEY_LENGTH) return null
  if (FLOW_CONTROL_CHARS.test(value)) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

export function resetFlowAwarenessTimers(): void {
  if (flowPointerTimer) {
    clearTimeout(flowPointerTimer)
    flowPointerTimer = null
  }
  if (flowViewTimer) {
    clearTimeout(flowViewTimer)
    flowViewTimer = null
  }
  flowPointerSentAt = 0
  flowPointerSent = ''
  flowPointerPendingAutomation = ''
  flowSelectionSent = ''
  flowViewSentAt = 0
  flowViewSent = ''
  flowViewPendingAutomation = ''
}

export function clearFlowPointer(automationId?: string): void {
  const automation =
    automationId === undefined ? undefined : cleanFlowId(automationId)
  if (automationId !== undefined && !automation) return
  if (
    flowPointerTimer &&
    (automation === undefined || flowPointerPendingAutomation === automation)
  ) {
    clearTimeout(flowPointerTimer)
    flowPointerTimer = null
    flowPointerPendingAutomation = ''
  }
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) {
    flowPointerSent = ''
    return
  }
  const current = awareness.getLocalState()?.[FLOW_POINTER_FIELD] as
    | { automation?: unknown }
    | null
    | undefined
  if (!current) {
    flowPointerSent = ''
    return
  }
  if (automation !== undefined && current.automation !== automation) return
  flowPointerSent = ''
  awareness.setLocalStateField(FLOW_POINTER_FIELD, null)
}

export function publishFlowPointer(
  automationId: string,
  point: { x: number; y: number } | null,
  scopeId?: string | null,
): void {
  const automation = cleanFlowId(automationId)
  if (!automation) return
  if (point === null) {
    clearFlowPointer(automation)
    return
  }
  if (
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    point.x < MIN_FLOW_COORD ||
    point.x > MAX_FLOW_COORD ||
    point.y < MIN_FLOW_COORD ||
    point.y > MAX_FLOW_COORD
  ) {
    return
  }
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) return
  const x = Math.round(point.x)
  const y = Math.round(point.y)
  const scope = scopeId ? cleanFlowId(scopeId) : null
  const send = () => {
    flowPointerTimer = null
    flowPointerPendingAutomation = ''
    const currentAwareness = pageDocumentState.collabAwareness
    if (!currentAwareness) return
    const key = `${automation}:${scope ?? ''}:${x},${y}`
    if (
      key === flowPointerSent &&
      currentAwareness.getLocalState()?.[FLOW_POINTER_FIELD]
    ) {
      return
    }
    flowPointerSent = key
    flowPointerSentAt = Date.now()
    currentAwareness.setLocalStateField(FLOW_POINTER_FIELD, {
      automation,
      x,
      y,
      ...(scope ? { scope } : {}),
    })
  }
  if (flowPointerTimer) clearTimeout(flowPointerTimer)
  flowPointerPendingAutomation = automation
  const wait = FLOW_AWARENESS_THROTTLE_MS - (Date.now() - flowPointerSentAt)
  if (wait <= 0) send()
  else flowPointerTimer = setTimeout(send, wait)
}

export function publishFlowSelection(
  automationId: string,
  nodeIds: readonly string[],
): void {
  const automation = cleanFlowId(automationId)
  if (!automation) return
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) return
  const valid = [
    ...new Set(
      nodeIds
        .slice(0, MAX_FLOW_SELECTION)
        .map((id) => cleanFlowId(id))
        .filter((id): id is string => id !== null),
    ),
  ]
  if (valid.length === 0) {
    const current = awareness.getLocalState()?.[FLOW_SELECTION_FIELD] as
      | { automation?: unknown }
      | null
      | undefined
    if (current?.automation !== automation) return
    flowSelectionSent = ''
    awareness.setLocalStateField(FLOW_SELECTION_FIELD, null)
    return
  }
  const signature = `${automation}:${valid.join(',')}`
  if (
    signature === flowSelectionSent &&
    awareness.getLocalState()?.[FLOW_SELECTION_FIELD]
  ) {
    return
  }
  flowSelectionSent = signature
  awareness.setLocalStateField(FLOW_SELECTION_FIELD, {
    automation,
    nodeIds: valid,
  })
}

export function publishFlowView(
  automationId: string,
  viewport: { x: number; y: number; zoom: number } | null,
  scopeId?: string | null,
): void {
  const automation = cleanFlowId(automationId)
  if (!automation) return
  if (viewport === null) {
    if (flowViewTimer && flowViewPendingAutomation === automation) {
      clearTimeout(flowViewTimer)
      flowViewTimer = null
      flowViewPendingAutomation = ''
    }
    const awareness = pageDocumentState.collabAwareness
    if (!awareness) {
      flowViewSent = ''
      return
    }
    const current = awareness.getLocalState()?.[FLOW_VIEW_FIELD] as
      | { automation?: unknown }
      | null
      | undefined
    if (current?.automation !== automation) return
    flowViewSent = ''
    awareness.setLocalStateField(FLOW_VIEW_FIELD, null)
    return
  }
  if (
    !Number.isFinite(viewport.x) ||
    !Number.isFinite(viewport.y) ||
    !Number.isFinite(viewport.zoom) ||
    viewport.x < MIN_FLOW_COORD ||
    viewport.x > MAX_FLOW_COORD ||
    viewport.y < MIN_FLOW_COORD ||
    viewport.y > MAX_FLOW_COORD ||
    viewport.zoom < MIN_FLOW_ZOOM ||
    viewport.zoom > MAX_FLOW_ZOOM
  ) {
    return
  }
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) return
  const x = Math.round(viewport.x * 100) / 100
  const y = Math.round(viewport.y * 100) / 100
  const zoom = Math.round(viewport.zoom * 1000) / 1000
  const scope = scopeId ? cleanFlowId(scopeId) : null
  const send = () => {
    flowViewTimer = null
    flowViewPendingAutomation = ''
    const currentAwareness = pageDocumentState.collabAwareness
    if (!currentAwareness) return
    const key = `${automation}:${scope ?? ''}:${x},${y},${zoom}`
    if (
      key === flowViewSent &&
      currentAwareness.getLocalState()?.[FLOW_VIEW_FIELD]
    ) {
      return
    }
    flowViewSent = key
    flowViewSentAt = Date.now()
    currentAwareness.setLocalStateField(FLOW_VIEW_FIELD, {
      automation,
      x,
      y,
      zoom,
      ...(scope ? { scope } : {}),
    })
  }
  if (flowViewTimer) clearTimeout(flowViewTimer)
  flowViewPendingAutomation = automation
  const wait = FLOW_AWARENESS_THROTTLE_MS - (Date.now() - flowViewSentAt)
  if (wait <= 0) send()
  else flowViewTimer = setTimeout(send, wait)
}

export function clearFlowAwareness(automationId?: string): void {
  if (automationId === undefined) {
    resetFlowAwarenessTimers()
    const awareness = pageDocumentState.collabAwareness
    if (!awareness) return
    const local = awareness.getLocalState()
    if (local?.[FLOW_POINTER_FIELD]) {
      awareness.setLocalStateField(FLOW_POINTER_FIELD, null)
    }
    if (local?.[FLOW_SELECTION_FIELD]) {
      awareness.setLocalStateField(FLOW_SELECTION_FIELD, null)
    }
    if (local?.[FLOW_VIEW_FIELD]) {
      awareness.setLocalStateField(FLOW_VIEW_FIELD, null)
    }
    return
  }
  const automation = cleanFlowId(automationId)
  if (!automation) return
  clearFlowPointer(automation)
  publishFlowSelection(automation, [])
  publishFlowView(automation, null)
}

let suppressFocusClearUntil = 0
let restoreToken = 0

const canvasSelections = new Map<string, CanvasObjectId[]>()

function canvasRouteKey(key: string | null): string | null {
  if (key === null) return null
  const ids = canvasSelections.get(key)
  return ids?.[0] ?? key
}

export function reportCanvasRouteSelection(
  sectionId: string,
  ids: readonly CanvasObjectId[],
): void {
  if (ids.length > 0) canvasSelections.set(sectionId, [...ids])
  else canvasSelections.delete(sectionId)
  const current = routingState.focusedSectionKey
  const currentResolved = current
    ? resolvePageBlock(
        pageSectionsState.pageSections,
        pageDocumentState.snapshot.inside,
        current,
      )
    : null
  const active = document.activeElement
  const owns =
    current === sectionId ||
    owningCanvasSectionId(currentResolved) === sectionId ||
    (active instanceof Element &&
      active.closest(`[data-page-section="${CSS.escape(sectionId)}"]`) !== null)
  if (!owns) return
  const activeInBlockContent =
    active instanceof Element &&
    active.closest('[data-canvas-block-content]') !== null
  if (
    ids.length === 0 &&
    (activeInBlockContent ||
      (currentResolved &&
        (currentResolved.kind === 'canvas-checklist-entry' ||
          currentResolved.kind === 'canvas-table-row' ||
          currentResolved.kind === 'canvas-table-column' ||
          currentResolved.kind === 'canvas-table-cell')))
  ) {
    return
  }
  routingState.focusedSectionKey = ids[0] ?? sectionId
}

function focusElementAtEnd(element: HTMLElement): void {
  if (document.activeElement !== element) {
    element.focus({ preventScroll: true })
  }
  suppressFocusClearUntil = Date.now() + 250
  if (element instanceof HTMLInputElement) {
    const end = element.value.length
    element.setSelectionRange(end, end)
  } else if (element.isContentEditable) {
    const range = document.createRange()
    range.selectNodeContents(element)
    range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }
}

function nestedTargetSelector(
  resolved: Extract<
    ResolvedPageBlock,
    | { kind: 'checklist-entry' }
    | { kind: 'table-row' }
    | { kind: 'table-column' }
    | { kind: 'table-cell' }
    | { kind: 'recurring-task' }
    | { kind: 'comment' }
    | { kind: 'canvas-checklist-entry' }
    | { kind: 'canvas-table-row' }
    | { kind: 'canvas-table-column' }
    | { kind: 'canvas-table-cell' }
  >,
): string {
  switch (resolved.kind) {
    case 'checklist-entry':
    case 'canvas-checklist-entry':
      return `[data-focus-key="checklist:${CSS.escape(resolved.entryId)}"]`
    case 'table-row':
    case 'canvas-table-row':
      return `[data-table-row-ref="${CSS.escape(resolved.rowId)}"]`
    case 'table-column':
    case 'canvas-table-column':
      return `[data-table-column="${CSS.escape(resolved.columnId)}"], [data-column-id="${CSS.escape(resolved.columnId)}"]`
    case 'table-cell':
    case 'canvas-table-cell':
      return `[data-table-cell="${CSS.escape(tableCellKey(resolved.rowId, resolved.columnId))}"]`
    case 'recurring-task':
      return `[data-task-id="${CSS.escape(resolved.taskId)}"]`
    case 'comment':
      return `[data-comment-id="${CSS.escape(resolved.commentId)}"]`
  }
}

function revealTableRowInScope(scope: Element | null, rowId: string): void {
  const rowRef = tryTableRowKey(rowId)
  if (!rowRef) return
  const table = scope?.querySelector<HTMLElement>('table.data-table')
  if (!table) return
  const detail: RevealTableRowDetail = { rowRef, revealed: false }
  table.dispatchEvent(
    new CustomEvent<RevealTableRowDetail>(REVEAL_TABLE_ROW_EVENT, { detail }),
  )
}

function focusNestedTarget(
  target: HTMLElement,
  kind: ResolvedPageBlock['kind'],
): void {
  if (kind === 'checklist-entry' || kind === 'canvas-checklist-entry') {
    const editor =
      target.querySelector<HTMLElement>('.rich-text-content') ?? target
    focusElementAtEnd(editor)
    return
  }
  if (kind === 'table-row' || kind === 'canvas-table-row') {
    const cell =
      target.querySelector<HTMLElement>('[data-table-cell]') ?? target
    focusElementAtEnd(cell)
    return
  }
  if (kind === 'recurring-task') {
    suppressFocusClearUntil = Date.now() + 250
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body) {
      active.blur()
    }
    return
  }
  focusElementAtEnd(target)
}

function afterScroll(
  scrollResult: unknown,
  token: number,
  key: string,
  run: () => void,
): void {
  const guarded = () => {
    if (token !== restoreToken || routingState.focusedSectionKey !== key) return
    run()
  }
  if (scrollResult instanceof Promise) {
    void scrollResult.then(guarded)
  } else {
    guarded()
  }
}

function scheduleRestore(token: number, run: () => void): void {
  setTimeout(() => {
    if (token !== restoreToken) return
    run()
  }, 50)
}

function restoreResolvedBlock(
  key: string,
  token: number,
  attempt: number,
  focusEditor: boolean,
  targetElement: HTMLElement | null,
  revealSent: boolean,
): void {
  if (token !== restoreToken || routingState.focusedSectionKey !== key) return
  if (targetElement?.isConnected) {
    if (attempt === 0) suppressFocusClearUntil = Date.now() + 250
    const scrolled = scrollToTarget(targetElement)
    afterScroll(scrolled, token, key, () => {
      flashTarget(
        targetElement.closest<HTMLElement>('[data-focus-key]') ?? targetElement,
      )
    })
    return
  }

  const resolved = resolvePageBlock(
    pageSectionsState.pageSections,
    pageDocumentState.snapshot.inside,
    key,
  )

  if (!resolved) {
    if (pageSectionsState.pageSections.length > 0) {
      routingState.focusedSectionKey = null
      return
    }
  }
  if (resolved?.kind === 'canvas-object') {
    const canvasEl = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(resolved.sectionId)}"]`,
    )
    if (!canvasEl) {
      if (attempt < 40) {
        scheduleRestore(token, () =>
          restoreResolvedBlock(
            key,
            token,
            attempt + 1,
            focusEditor,
            targetElement,
            revealSent,
          ),
        )
      }
      return
    }
    const scrolled = scrollToTarget(canvasEl, { settle: true })
    afterScroll(scrolled, token, key, () => {
      flashTarget(canvasEl)
    })
    revealCanvasObjects(resolved.sectionId, [resolved.objectId], {
      focusSurface: focusEditor,
    })
    return
  }
  if (
    resolved &&
    (resolved.kind === 'canvas-checklist-entry' ||
      resolved.kind === 'canvas-table-row' ||
      resolved.kind === 'canvas-table-column' ||
      resolved.kind === 'canvas-table-cell')
  ) {
    const canvasEl = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(resolved.sectionId)}"]`,
    )
    if (!canvasEl) {
      if (attempt < 40) {
        scheduleRestore(token, () =>
          restoreResolvedBlock(
            key,
            token,
            attempt + 1,
            focusEditor,
            targetElement,
            revealSent,
          ),
        )
      }
      return
    }
    let nextRevealSent = revealSent
    if (!nextRevealSent) {
      scrollToTarget(canvasEl, { settle: true })
      revealCanvasObjects(resolved.sectionId, [resolved.objectId], {
        select: false,
        focusSurface: false,
      })
      nextRevealSent = true
    }
    const objectEl = canvasEl.querySelector<HTMLElement>(
      `[data-canvas-object="${CSS.escape(resolved.objectId)}"]`,
    )
    const selector = nestedTargetSelector(resolved)
    let innerEl = objectEl?.querySelector<HTMLElement>(selector) ?? null
    if (
      !innerEl &&
      objectEl &&
      (resolved.kind === 'canvas-table-row' ||
        resolved.kind === 'canvas-table-cell')
    ) {
      revealTableRowInScope(objectEl, resolved.rowId)
      innerEl = objectEl.querySelector<HTMLElement>(selector)
    }
    if (!innerEl) {
      if (attempt < 40) {
        scheduleRestore(token, () =>
          restoreResolvedBlock(
            key,
            token,
            attempt + 1,
            focusEditor,
            targetElement,
            nextRevealSent,
          ),
        )
      }
      return
    }
    const embedContainer = innerEl.closest<HTMLElement>('[data-canvas-embed]')
    const scrolled = embedContainer
      ? scrollIntoContainer(embedContainer, innerEl)
      : undefined
    afterScroll(scrolled, token, key, () => {
      if (resolved.kind === 'canvas-table-cell') {
        const wrap = innerEl.closest<HTMLElement>('.data-table-wrap')
        if (wrap) scrollIntoContainer(wrap, innerEl)
      }
      flashTarget(innerEl)
      if (focusEditor) focusNestedTarget(innerEl, resolved.kind)
    })
    return
  }
  if (
    resolved &&
    (resolved.kind === 'checklist-entry' ||
      resolved.kind === 'table-row' ||
      resolved.kind === 'table-column' ||
      resolved.kind === 'table-cell' ||
      resolved.kind === 'recurring-task' ||
      resolved.kind === 'comment')
  ) {
    const sectionEl = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(resolved.sectionId)}"]`,
    )
    const selector = nestedTargetSelector(resolved)
    let innerEl = sectionEl?.querySelector<HTMLElement>(selector) ?? null
    if (
      !innerEl &&
      sectionEl &&
      (resolved.kind === 'table-row' || resolved.kind === 'table-cell')
    ) {
      revealTableRowInScope(sectionEl, resolved.rowId)
      innerEl = sectionEl.querySelector<HTMLElement>(selector)
    }
    if (!innerEl) {
      if (attempt < 40) {
        scheduleRestore(token, () =>
          restoreResolvedBlock(
            key,
            token,
            attempt + 1,
            focusEditor,
            targetElement,
            revealSent,
          ),
        )
      } else if (sectionEl) {
        const scrolled = scrollToTarget(sectionEl, { settle: true })
        afterScroll(scrolled, token, key, () => {
          flashTarget(sectionEl)
        })
      }
      return
    }
    if (resolved.kind === 'recurring-task' && attempt === 0) {
      suppressFocusClearUntil = Date.now() + 250
    }
    const scrolled = scrollToTarget(innerEl, { settle: true })
    afterScroll(scrolled, token, key, () => {
      if (resolved.kind === 'table-cell') {
        const wrap = innerEl.closest<HTMLElement>('.data-table-wrap')
        if (wrap) scrollIntoContainer(wrap, innerEl)
      }
      flashTarget(innerEl)
      if (focusEditor) focusNestedTarget(innerEl, resolved.kind)
    })
    return
  }
  const sectionKey = resolved?.kind === 'section' ? resolved.sectionId : key
  if (!focusEditor && attempt === 0) suppressFocusClearUntil = Date.now() + 250
  const flowSection =
    resolved?.kind !== 'section' ||
    resolved.sectionType === 'text' ||
    resolved.sectionType === 'heading'
      ? document.querySelector<HTMLElement>(
          `[data-page-section="${CSS.escape(sectionKey)}"][data-section-kind]`,
        )
      : null
  const flowEditor = flowSection?.closest<HTMLElement>('[data-flow-editor]')
  if (flowSection && flowEditor) {
    const scrolled = scrollToTarget(flowSection, { settle: true })
    afterScroll(scrolled, token, key, () => {
      flashTarget(flowSection)
      if (focusEditor) {
        flowEditor.dispatchEvent(
          new CustomEvent('planrs-focus-section', {
            bubbles: true,
            detail: { id: sectionKey },
          }),
        )
      }
    })
    return
  }
  const element = focusElementForKey(sectionKey)
  const pendingLazyMount =
    focusEditor &&
    element !== null &&
    attempt < 40 &&
    element.matches('[data-focus-key]') &&
    element.querySelector(
      '.rich-text-loading.skeleton, .view-text-skeleton',
    ) !== null
  if (!element || pendingLazyMount) {
    if (element && !revealSent) {
      scrollToTarget(element, { settle: true })
    }
    if (attempt < 40) {
      scheduleRestore(token, () =>
        restoreResolvedBlock(
          key,
          token,
          attempt + 1,
          focusEditor,
          targetElement,
          revealSent || element !== null,
        ),
      )
    }
    return
  }
  const scrolled = scrollToTarget(element, { settle: true })
  afterScroll(scrolled, token, key, () => {
    flashTarget(element.closest<HTMLElement>('[data-focus-key]') ?? element)
    if (!focusEditor) return
    focusElementAtEnd(element)
  })
}

export function restoreFocusKey(
  key: string | null,
  attempt = 0,
  focusEditor = true,
  targetElement: HTMLElement | null = null,
): void {
  if (!key || routingState.focusedSectionKey !== key) return
  const token = attempt === 0 ? ++restoreToken : restoreToken
  restoreResolvedBlock(key, token, attempt, focusEditor, targetElement, false)
}

function publishCollabFocus(key: string | null): void {
  if (key !== null && !caretPublishingAllowed()) return
  if (presenceState.collabFocusKey === key) return
  presenceState.collabFocusKey = key
  pageDocumentState.collabAwareness?.setLocalStateField(
    'focus',
    key ? { key } : null,
  )
}

function publishCollabCellFocus(key: string | null): void {
  if (key !== null && !caretPublishingAllowed()) return
  if (presenceState.collabCellFocusKey === key) return
  presenceState.collabCellFocusKey = key
  pageDocumentState.collabAwareness?.setLocalStateField(
    CELL_FOCUS_FIELD,
    key ? { key } : null,
  )
}

function clearCollabSelection(): void {
  if (!pageDocumentState.collabAwareness) return
  presenceState.collabSelectionSignature = ''
  if (pageDocumentState.collabAwareness.getLocalState()?.[SELECTION_FIELD]) {
    pageDocumentState.collabAwareness.setLocalStateField(SELECTION_FIELD, null)
  }
}

function publishCollabSelection(
  next: AwarenessSelectionReport | null,
  clearIfEmpty = false,
): void {
  if (!pageDocumentState.collabAwareness) return
  if (!next) {
    if (clearIfEmpty) clearCollabSelection()
    return
  }
  if (!caretPublishingAllowed()) return
  const signature = JSON.stringify(next.parts)
  if (
    presenceState.collabSelectionSignature === signature &&
    pageDocumentState.collabAwareness.getLocalState()?.[SELECTION_FIELD]
  ) {
    return
  }
  presenceState.collabSelectionSignature = signature
  pageDocumentState.collabAwareness.setLocalStateField(SELECTION_FIELD, next)
}

export function refreshCollabSelection(clearIfEmpty = false): void {
  if (!pageDocumentState.collabAwareness) return
  if (clearIfEmpty) presenceState.collabSelectionClearIfEmpty = true
  const flush = () => {
    if (presenceState.collabSelectionFrame) {
      cancelAnimationFrame(presenceState.collabSelectionFrame)
      presenceState.collabSelectionFrame = 0
    }
    if (presenceState.collabSelectionTimer !== null) {
      clearTimeout(presenceState.collabSelectionTimer)
      presenceState.collabSelectionTimer = null
    }
    const shouldClear = presenceState.collabSelectionClearIfEmpty
    presenceState.collabSelectionClearIfEmpty = false
    if (!pageDocumentState.collabAwareness) return
    publishCollabSelection(activeSelectionReport(), shouldClear)
  }
  if (typeof requestAnimationFrame !== 'function') {
    flush()
    return
  }
  if (
    presenceState.collabSelectionFrame ||
    presenceState.collabSelectionTimer !== null
  ) {
    return
  }
  if (typeof document !== 'undefined' && document.hidden) {
    presenceState.collabSelectionTimer = setTimeout(flush, 0)
    return
  }
  presenceState.collabSelectionFrame = requestAnimationFrame(flush)
  presenceState.collabSelectionTimer = setTimeout(flush, 32)
}

export function publishActiveTextAwareness(): void {
  const active = document.activeElement
  let key = focusKeyFromTarget(active)
  let rawRouteKey = routeFocusKeyFromTarget(active)
  if (
    key === null &&
    active instanceof Element &&
    active.closest('[data-flow-editor]')
  ) {
    key = focusKeyFromSelection()
    rawRouteKey = routeFocusKeyFromSelection()
  }
  if (key === 'title') {
    routingState.focusedSectionKey = null
    publishCollabFocus(key)
  } else if (key !== null || rawRouteKey !== null) {
    const routeKey = canvasRouteKey(rawRouteKey ?? key)
    if (routeKey !== null) routingState.focusedSectionKey = routeKey
    if (key !== null) publishCollabFocus(key)
  }
  const cellKey = cellFocusKeyFromTarget(active)
  publishCollabCellFocus(cellKey)
  refreshCollabSelection(key !== null || cellKey !== null)
}

export function handleSectionFocusIn(event: FocusEvent): void {
  let key = focusKeyFromTarget(event.target)
  let rawRouteKey = routeFocusKeyFromTarget(event.target)
  if (
    key === null &&
    event.target instanceof Element &&
    event.target.closest('[data-flow-editor]')
  ) {
    key = focusKeyFromSelection()
    rawRouteKey = routeFocusKeyFromSelection()
  }
  if (key === 'title') {
    routingState.focusedSectionKey = null
  } else {
    const routeKey = canvasRouteKey(rawRouteKey ?? key)
    if (routeKey !== null) routingState.focusedSectionKey = routeKey
  }
  if (key !== null) publishCollabFocus(key)
  const cellKey = cellFocusKeyFromTarget(event.target)
  publishCollabCellFocus(cellKey)
  refreshCollabSelection(key !== null || cellKey !== null)
}

export function syncFlowSectionFocus(): void {
  const active = document.activeElement
  if (!(active instanceof Element) || !active.closest('[data-flow-editor]')) {
    return
  }
  const key = focusKeyFromSelection()
  if (!key) return
  const routeKey = canvasRouteKey(
    routeFocusKeyFromSelection() ?? (key === 'title' ? null : key),
  )
  if (routeKey === routingState.focusedSectionKey) return
  routingState.focusedSectionKey = routeKey
  publishCollabFocus(key)
}

export function handleSectionFocusOut(_event: FocusEvent): void {
  window.setTimeout(() => {
    if (Date.now() < suppressFocusClearUntil) return
    const active = document.activeElement
    if (shouldClearSectionFocus(active)) {
      routingState.focusedSectionKey = null
      publishCollabFocus(null)
    }
    publishCollabCellFocus(cellFocusKeyFromTarget(active))
    refreshCollabSelection(true)
  }, 0)
}

export function paintRemoteSectionFocus() {
  const focusMap = pageDocumentState.focusedSections
  pageDocumentState.initialLoaded
  pageSectionsState.pageSections
  for (const element of document.querySelectorAll<HTMLElement>(
    '[data-focus-key]',
  )) {
    const key = element.dataset.focusKey ?? ''
    const users = focusMap[key] ?? []
    const first = users[0]
    if (!first) {
      element.classList.remove('section-remote-focus')
      element.removeAttribute('data-section-focus-label')
      element.style.removeProperty('--section-focus-color')
      continue
    }
    element.classList.add('section-remote-focus')
    element.dataset.sectionFocusLabel = users
      .map((entry) => entry.name)
      .join(', ')
    element.style.setProperty('--section-focus-color', first.color)
  }
}

export function containEscapedSelectAll(): void {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return
  }
  const page = document.querySelector<HTMLElement>('.page')
  const preferred =
    (presenceState.pointerSelectAllContainer?.isConnected
      ? presenceState.pointerSelectAllContainer
      : null) ?? document.activeElement
  const scope = selectAllSelectionScope(selection, page, preferred)
  if (!scope) return
  applySelectAllScope(scope)
}

export function handleSelectStart(event: Event): void {
  const scope = selectStartScope(
    event.target,
    document.activeElement,
    presenceState.pointerSelectAllContainer,
  )
  if (!scope) return
  event.preventDefault()
  applySelectAllScope(scope)
}
