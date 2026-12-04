import {
  analyzeAutomation,
  checkExpression,
  completeExpression,
  errorText,
} from '@/lib/api/wasm'
import {
  type Automation,
  type AutomationDraft,
  type AutomationReport,
  type AutomationServerStatus,
  type Checked,
  type Completion,
  type DslType,
  automationFromDraft,
  draftFromAutomation,
  draftReport,
  newAutomationDraft,
  parseAutomations,
} from '@/lib/models/automations'
import { uuidv7 } from '@/lib/models/ids'
import { accessState, requireLocalWrite } from './access.svelte'
// FR-AUTO-044: automations that use other documents run beside the writes
// that trigger them.
import './automationRunner'
import { requestConfirm } from './dialogs.svelte'
import { connectionState } from './connection.svelte'
import { noticesState } from './notices.svelte'
import { pageDocumentState, refreshSnapshot, sendPageUpdate } from './pageDocument.svelte'
import { routingState } from './routing.svelte'

/** The automations panel of the open page (DR-0062, FR-AUTO-030–034). */
class AutomationsState {
  open = $state(false)
  /** The page the panel was opened on; it shows and writes that page only. */
  pageId = $state<string | null>(null)
  /**
   * Whether the editor holds changes that are not saved. Read only when a
   * close is asked for, so it is not reactive: the editor's effect writes
   * it, and a reactive write there would run the page's effects again.
   */
  dirty = false
  /** The automation being edited; `null` shows the list. */
  draft = $state<AutomationDraft | null>(null)
  /** Whether the draft is a new automation. */
  creating = $state(false)
  /** What the server says of each scheduled automation, by id. */
  serverStatus = $state<Record<string, AutomationServerStatus>>({})
}

export const automationsState = new AutomationsState()

export interface PageAutomation {
  id: string
  automation: Automation
  report: AutomationReport
}

/** What the core says of an automation, without running it. */
export function reportFor(automation: Automation): AutomationReport {
  try {
    return JSON.parse(analyzeAutomation(JSON.stringify(automation))) as AutomationReport
  } catch (error) {
    return {
      analysis: null,
      problems: [{ part: 'definition', message: errorText(error) }],
      listing: null,
    }
  }
}

/**
 * The automations the open page holds, in order of id. Read again whenever
 * the page's snapshot is, which follows every change the page merges.
 */
export function pageAutomations(): PageAutomation[] {
  // Tracked so the list follows the page.
  void pageDocumentState.snapshot
  const crdt = pageDocumentState.crdt
  if (!crdt) return []
  return parseAutomations(crdt.automations()).map(([id, automation]) => ({
    id,
    automation,
    report: reportFor(automation),
  }))
}

/**
 * FR-AUTO-047: the type an expression gives and what is wrong with it, by
 * position, as the core's language service reads it.
 */
export function checkExpressionOf(
  expression: string,
  env: Record<string, DslType>,
  expected: DslType | null,
): Checked {
  try {
    return JSON.parse(
      checkExpression(expression, JSON.stringify(env), JSON.stringify(expected)),
    ) as Checked
  } catch (error) {
    return {
      type: { type: 'any' },
      type_name: 'anything',
      understood: false,
      diagnostics: [
        { from: 0, to: expression.length, severity: 'error', message: errorText(error) },
      ],
    }
  }
}

/** FR-AUTO-048: what can be written at a cursor of an expression. */
export function completeExpressionOf(
  expression: string,
  cursor: number,
  env: Record<string, DslType>,
  expected: DslType | null,
): Completion[] {
  try {
    return JSON.parse(
      completeExpression(expression, cursor, JSON.stringify(env), JSON.stringify(expected)),
    ) as Completion[]
  } catch {
    return []
  }
}

/** What the core says of a draft, as the editor shows it (FR-AUTO-032). */
export function reportForDraft(draft: AutomationDraft): AutomationReport {
  return draftReport(draft, reportFor(automationFromDraft(draft)))
}

/** Whether the panel belongs to the page that is open. */
export function automationsShown(): boolean {
  return automationsState.open && automationsState.pageId === routingState.selectedId
}

/** Whether the member may change the open page's automations (FR-AUTO-033). */
export function canEditAutomations(): boolean {
  return accessState.pageCanWrite && !accessState.pageSchemaBlocked
}

export function openAutomations(): void {
  automationsState.open = true
  automationsState.pageId = routingState.selectedId
  automationsState.draft = null
  automationsState.dirty = false
  automationsState.serverStatus = {}
  void loadServerStatus()
}

export function closeAutomations(): void {
  automationsState.open = false
  automationsState.pageId = null
  automationsState.draft = null
  automationsState.dirty = false
  automationsState.serverStatus = {}
}

/**
 * Escape, the back gesture, an outside click, or the close button: an
 * editor with unsaved changes asks first (dialog: a dirty form is closed
 * only on purpose).
 */
export function requestCloseAutomations(): void {
  if (!automationsState.draft || !automationsState.dirty) {
    closeAutomations()
    return
  }
  requestConfirm({
    title: 'Discard this automation’s changes?',
    message: 'The changes you made in the editor are not saved.',
    confirmLabel: 'Discard',
    action: closeAutomations,
  })
}

export function newAutomation(): void {
  automationsState.draft = newAutomationDraft(uuidv7())
  automationsState.creating = true
}

export function editAutomation(id: string): void {
  const found = pageAutomations().find((entry) => entry.id === id)
  if (!found) return
  automationsState.draft = draftFromAutomation(id, found.automation)
  automationsState.creating = false
}

export function closeEditor(): void {
  automationsState.draft = null
  automationsState.dirty = false
}

function write(change: (crdt: NonNullable<typeof pageDocumentState.crdt>) => Uint8Array): boolean {
  // The panel writes only to the page it was opened on.
  if (automationsState.pageId !== routingState.selectedId) return false
  if (!requireLocalWrite()) return false
  const crdt = pageDocumentState.crdt
  if (!crdt || !pageDocumentState.socket) {
    noticesState.editorError = 'Connect to a page before editing'
    return false
  }
  try {
    sendPageUpdate(change(crdt))
    refreshSnapshot()
    return true
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
}

/**
 * Saves the draft to the page (FR-AUTO-001, FR-AUTO-007): the core refuses
 * one that cannot run, and the editor stays open with its problems.
 */
export function saveDraft(draft: AutomationDraft): boolean {
  if (reportForDraft(draft).problems.length > 0) return false
  const automation = automationFromDraft(draft)
  const saved = write((crdt) => crdt.setAutomation(draft.id, JSON.stringify(automation)))
  if (saved) {
    automationsState.draft = null
    automationsState.dirty = false
    void loadServerStatus()
  }
  return saved
}

export function removeAutomation(id: string): boolean {
  return write((crdt) => crdt.removeAutomation(id))
}

/** Turns an automation on or off (FR-AUTO-002). */
export function setAutomationEnabled(id: string, enabled: boolean): boolean {
  const found = pageAutomations().find((entry) => entry.id === id)
  if (!found) return false
  return write((crdt) =>
    crdt.setAutomation(id, JSON.stringify({ ...found.automation, enabled })),
  )
}

/**
 * Asks the server how the page's scheduled automations last ran
 * (FR-AUTO-025). Offline, or on any failure, nothing is shown.
 */
export async function loadServerStatus(): Promise<void> {
  const pageId = routingState.selectedId
  if (!pageId || !connectionState.connectionOnline) return
  try {
    const response = await fetch(`/api/documents/${encodeURIComponent(pageId)}/automations`, {
      credentials: 'include',
    })
    if (!response.ok) return
    const statuses = (await response.json()) as unknown
    if (!Array.isArray(statuses) || routingState.selectedId !== pageId) return
    const byId: Record<string, AutomationServerStatus> = {}
    for (const status of statuses as AutomationServerStatus[]) {
      if (status && typeof status.automation === 'string') byId[status.automation] = status
    }
    automationsState.serverStatus = byId
  } catch {
    // The status is extra information: a page works without it.
  }
}
