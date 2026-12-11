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
import type { CanvasObjectId } from '@/lib/models/ids'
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
  pointerSelectAllContainer: HTMLElement | null = null

  /** FR-AUTO-235: remote flow pointers grouped by automation id (reactive via `pageDocumentState`). */
  get flowPointers(): Record<string, AwarenessFlowPointer[]> {
    return pageDocumentState.remoteFlowPointers
  }
  set flowPointers(next: Record<string, AwarenessFlowPointer[]>) {
    pageDocumentState.remoteFlowPointers = next
  }

  /** FR-AUTO-235: remote flow node selections grouped by automation id (reactive via `pageDocumentState`). */
  get flowSelections(): Record<string, AwarenessFlowSelection[]> {
    return pageDocumentState.remoteFlowSelections
  }
  set flowSelections(next: Record<string, AwarenessFlowSelection[]>) {
    pageDocumentState.remoteFlowSelections = next
  }

  /** FR-AUTO-235: remote flow viewports grouped by automation id (reactive via `pageDocumentState`). */
  get flowViews(): Record<string, AwarenessFlowView[]> {
    return pageDocumentState.remoteFlowViews
  }
  set flowViews(next: Record<string, AwarenessFlowView[]>) {
    pageDocumentState.remoteFlowViews = next
  }
}

export const presenceState = new PresenceState()

// FR-AUTO-235: throttled flow canvas awareness publishing (mirrors FR-CANVAS-060–066).
const FLOW_AWARENESS_THROTTLE_MS = 50
const MAX_FLOW_KEY_LENGTH = 128
const MIN_FLOW_COORD = -100_000
const MAX_FLOW_COORD = 100_000
const MIN_FLOW_ZOOM = 0.05
const MAX_FLOW_ZOOM = 8
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control characters in untrusted awareness keys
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

/** Cancels pending flow awareness timers and local dedupe signatures (e.g. on page disconnect). */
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

/**
 * FR-AUTO-235: clear this client's published flow pointer, optionally scoped to
 * one automation id so leaving a prior automation never clobbers a newer one.
 */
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

/**
 * FR-AUTO-235: publish this client's pointer position in flow world coordinates
 * (50ms trailing-edge throttle, matching FR-CANVAS-060); `null` clears it.
 */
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

/**
 * FR-AUTO-235: publish the flow node ids this client has selected inside an
 * automation. An empty list clears what that automation published, without
 * touching another automation's published selection.
 */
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

/**
 * FR-AUTO-235: publish where this client is looking inside an automation flow
 * canvas (`x`, `y` centre in flow coordinates, and `zoom`, 50ms trailing-edge
 * throttle matching FR-CANVAS-064); `null` clears it for that automation.
 */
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

/**
 * FR-AUTO-235: clear all local flow canvas awareness fields (`flowPointer`,
 * `flowSelection`, `flowView`) and cancel pending throttle timers on unmount,
 * editor close, or automation switch.
 */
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

/** FR-CANVAS-240: what each canvas block of the open page has selected. */
const canvasSelections = new Map<string, CanvasObjectId[]>()

/**
 * FR-CANVAS-240: when focus lands on a canvas block itself, name its primary
 * selected object UUID in the route (or the canvas block UUID when nothing is
 * selected).
 */
function canvasRouteKey(key: string | null): string | null {
  if (key === null) return null
  const ids = canvasSelections.get(key)
  return ids?.[0] ?? key
}

/**
 * FR-CANVAS-240: a canvas block reports its selection. While the URL names
 * this canvas (or a block inside it), or the canvas has the focus, the route
 * names the primary selected object UUID, or the canvas block UUID once
 * nothing is selected.
 */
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
      active.closest(`[data-page-section="${CSS.escape(sectionId)}"]`) !==
        null)
  if (!owns) return
  // FR-CANVAS-242: clearing canvas selection while focus stays inside a
  // canvas-hosted block embed (view, checklist, table, image, link, list, dict)
  // preserves that embed's block UUID (or nested entry/row/column UUID).
  const activeInBlockContent =
    active instanceof Element &&
    active.closest('[data-canvas-block-content]') !== null
  if (
    ids.length === 0 &&
    (activeInBlockContent ||
      (currentResolved &&
        (currentResolved.kind === 'canvas-checklist-entry' ||
          currentResolved.kind === 'canvas-table-row' ||
          currentResolved.kind === 'canvas-table-column')))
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
    | { kind: 'canvas-checklist-entry' }
    | { kind: 'canvas-table-row' }
    | { kind: 'canvas-table-column' }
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
  }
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
    const cell = target.querySelector<HTMLElement>('[data-table-cell]') ?? target
    focusElementAtEnd(cell)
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

  // FR-SECTION-099, FR-SECTION-102: a ToC jump knows the exact heading element
  // and scrolls directly to it without moving keyboard focus or caret.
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
      // Unknown or deleted block UUID: canonicalize back to `#/p/<page-id>`.
      routingState.focusedSectionKey = null
      return
    }
    // Minimal DOM-only test fixtures without populated `pageSections`: fall
    // through to DOM lookup below before retrying.
  }

  // FR-CANVAS-241: a direct canvas object UUID scrolls the page to its canvas,
  // centers the non-maximized canvas viewport on that object, and selects it.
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

  // FR-CANVAS-241: a nested block inside a canvas-hosted checklist or table
  // scrolls the page to the canvas, centers the non-maximized canvas viewport
  // on the hosting object without overwriting `<block-id>`, then scrolls and
  // focuses the nested entry, row, or column inside the embed.
  if (
    resolved &&
    (resolved.kind === 'canvas-checklist-entry' ||
      resolved.kind === 'canvas-table-row' ||
      resolved.kind === 'canvas-table-column')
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
    const innerEl = objectEl?.querySelector<HTMLElement>(
      nestedTargetSelector(resolved),
    )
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
      flashTarget(innerEl)
      if (focusEditor) focusNestedTarget(innerEl, resolved.kind)
    })
    return
  }

  // FR-NAV-016: a nested entry, row, or column inside a top-level checklist or
  // table scrolls directly to that inner block, flashes it, and focuses it.
  if (
    resolved &&
    (resolved.kind === 'checklist-entry' ||
      resolved.kind === 'table-row' ||
      resolved.kind === 'table-column')
  ) {
    const sectionEl = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(resolved.sectionId)}"]`,
    )
    const innerEl = sectionEl?.querySelector<HTMLElement>(
      nestedTargetSelector(resolved),
    )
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
    const scrolled = scrollToTarget(innerEl, { settle: true })
    afterScroll(scrolled, token, key, () => {
      flashTarget(innerEl)
      if (focusEditor) focusNestedTarget(innerEl, resolved.kind)
    })
    return
  }

  // Top-level page section (or bare DOM fixture / fallback descendant).
  const sectionKey = resolved?.kind === 'section' ? resolved.sectionId : key
  if (!focusEditor && attempt === 0) suppressFocusClearUntil = Date.now() + 250
  // Only inline text/heading sections carry `data-section-kind` inside
  // `[data-flow-editor]`; opaque block NodeViews (canvas, view, checklist,
  // table, image, link) must fall through to `focusElementForKey` (FR-CANVAS-242).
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
  // FR-CANVAS-242: lazily-loaded blocks (such as CanvasBlock / ViewCanvas)
  // initially render a `.rich-text-loading.skeleton` inside `[data-focus-key]`.
  // Scroll immediately, then retry until the real focusable surface mounts.
  const pendingLazyMount =
    focusEditor &&
    element !== null &&
    attempt < 40 &&
    element.matches('[data-focus-key]') &&
    element.querySelector('.rich-text-loading.skeleton, .view-text-skeleton') !==
      null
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
  // A touch swipe may focus an editor without asking to edit it. Keep the
  // existing marker until that gesture proves to be a deliberate tap.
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

function publishCollabSelection(next: AwarenessSelectionReport | null): void {
  if (!pageDocumentState.collabAwareness) return
  // Presence keeps the last caret/selection while the writer stays on the
  // page. Clearing it on blur or idle made remote selections flicker out
  // even though the writer never left. A new activation replaces the whole
  // report below; leaving the page destroys the awareness state.
  if (!next) return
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

/**
 * Coalesce selection publishing to one report per frame. Building the report
 * reads real DOM and can touch every block the drag crosses; doing that
 * synchronously inside `selectionchange` makes the browser re-seat the
 * native range and breaks drags across text, checklists, and views.
 */
export function refreshCollabSelection(): void {
  if (!pageDocumentState.collabAwareness) return
  if (typeof requestAnimationFrame !== 'function') {
    publishCollabSelection(activeSelectionReport())
    return
  }
  if (presenceState.collabSelectionFrame) return
  presenceState.collabSelectionFrame = requestAnimationFrame(() => {
    presenceState.collabSelectionFrame = 0
    if (!pageDocumentState.collabAwareness) return
    publishCollabSelection(activeSelectionReport())
  })
}

/**
 * Publish the focus and caret that a deliberate touch tap has just placed.
 * While the finger was down the activation guard held these back, so this
 * runs after the gesture is known to be a tap or a native text selection.
 */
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
  publishCollabCellFocus(cellFocusKeyFromTarget(active))
  refreshCollabSelection()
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
  publishCollabCellFocus(cellFocusKeyFromTarget(event.target))
  refreshCollabSelection()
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
    // A checklist toggle or another section control can re-render itself and
    // leave focus on the body. Keep the section anchor while the user is
    // still working in that section instead of stripping it from the URL.
    if (shouldClearSectionFocus(active)) {
      routingState.focusedSectionKey = null
      publishCollabFocus(null)
    }
    publishCollabCellFocus(cellFocusKeyFromTarget(active))
    refreshCollabSelection()
  }, 0)
}

export function paintRemoteSectionFocus() {
  const focusMap = pageDocumentState.focusedSections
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

/**
 * Keep Ctrl/Cmd+A local to the block under the caret. Cells, checklist
 * entries, and text sections contain their own text, so select just that
 * content instead of the whole page. Mouse drags are untouched, which keeps
 * cross-section and heading selections working.
 */

/**
 * Mobile browsers expose "Select all" in the long-press menu with no
 * keyboard event. When that selection escapes the page article, clamp it to
 * the cell, checklist entry, or text section the user pressed on. Normal
 * drag selections stay inside the article and are left untouched.
 */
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

/**
 * Native select-all starts a selection at the document root. Catch that
 * before the browser paints the whole page, then apply the contained
 * selection immediately. Falling back to the selectionchange clamp would
 * flash the full-page highlight before the contained selection appears.
 */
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
