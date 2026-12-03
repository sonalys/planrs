import { analyzeAutomation, errorText } from '@/lib/api/wasm'
import {
  type Automation,
  type AutomationDraft,
  type AutomationReport,
  type AutomationServerStatus,
  automationFromDraft,
  draftFromAutomation,
  newAutomationDraft,
  parseAutomations,
} from '@/lib/models/automations'
import { uuidv7 } from '@/lib/models/ids'
import { accessState, requireLocalWrite } from './access.svelte'
import { connectionState } from './connection.svelte'
import { noticesState } from './notices.svelte'
import { pageDocumentState, refreshSnapshot, sendPageUpdate } from './pageDocument.svelte'
import { routingState } from './routing.svelte'

/** The automations panel of the open page (DR-0062, FR-AUTO-030–034). */
class AutomationsState {
  open = $state(false)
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

/** Whether the member may change the open page's automations (FR-AUTO-033). */
export function canEditAutomations(): boolean {
  return accessState.pageCanWrite && !accessState.pageSchemaBlocked
}

export function openAutomations(): void {
  automationsState.open = true
  automationsState.draft = null
  void loadServerStatus()
}

export function closeAutomations(): void {
  automationsState.open = false
  automationsState.draft = null
  automationsState.serverStatus = {}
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
}

function write(change: (crdt: NonNullable<typeof pageDocumentState.crdt>) => Uint8Array): boolean {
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
  const automation = automationFromDraft(draft)
  if (reportFor(automation).problems.length > 0) return false
  const saved = write((crdt) => crdt.setAutomation(draft.id, JSON.stringify(automation)))
  if (saved) {
    automationsState.draft = null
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
