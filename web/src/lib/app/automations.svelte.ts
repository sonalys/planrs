import { tick } from 'svelte'
import {
  analyzeAutomation,
  automationNextRun,
  checkExpression,
  completeExpression,
  errorText,
  scheduleNextRuns,
} from '@/lib/api/wasm'
import {
  type Automation,
  type AutomationDraft,
  type AutomationHandle,
  type AutomationProblem,
  type AutomationReport,
  type AutomationServerStatus,
  automationFromDraft,
  type Checked,
  type Completion,
  type DslType,
  draftFromAutomation,
  draftReport,
  handleType,
  hasRules,
  newAutomationDraft,
  parseAutomations,
  type SchedulePreview,
  type ScheduleTrigger,
} from '@/lib/models/automations'
import { uuidv7 } from '@/lib/models/ids'
import {
  automationFromRulesDraft,
  newRulesDraft,
  type RulesDraft,
  rulesDraftFromAutomation,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/rulesDraft'
import type { AutomationsRoute } from '@/lib/navigation/router'
import { guardUnload } from '@/lib/utils/unloadGuard'
import { accessState, requireLocalWrite } from './access.svelte'
// FR-AUTO-044: automations that use other documents run beside the writes
// that trigger them.
import './automationRunner'
import { automationValuesFor, tellAutomationValues } from './automationHandles'
import { connectionState } from './connection.svelte'
import { noticesState } from './notices.svelte'
import {
  pageDocumentState,
  refreshSnapshot,
  sendPageUpdate,
} from './pageDocument.svelte'
import { pushCurrentRoute, routingState } from './routing.svelte'

/**
 * The automations page of the open page (DR-0062, FR-AUTO-030–036,
 * FR-AUTO-060).
 */
class AutomationsState {
  open = $state(false)
  /** The page whose automations are shown; only that page is written. */
  pageId = $state<string | null>(null)
  /** The automation being edited; `null` shows the list. */
  draft = $state<AutomationDraft | null>(null)
  /**
   * The automation with rules being edited (DR-0074 package P3), in place
   * of `draft`; `null` when none is.
   */
  rules = $state<RulesDraft | null>(null)
  /** Whether the draft is a new automation. */
  creating = $state(false)
  /** What the server says of each scheduled automation, by id. */
  serverStatus = $state<Record<string, AutomationServerStatus>>({})
}

export const automationsState = new AutomationsState()

/**
 * FR-AUTO-035: what the member changed in an editor and did not save, by
 * page and automation, kept while the app is open. Not reactive: the
 * editor's effect writes it, and it is read when a place is shown.
 */
const unsaved = new Map<string, AutomationDraft>()

function unsavedKey(
  pageId: string | null,
  draft: AutomationDraft | null,
  creating: boolean,
): string {
  return `${pageId ?? ''}:${creating ? 'new' : (draft?.id ?? '')}`
}

/**
 * FR-AUTO-035 for the rules editor (DR-0074 package P3): the rules drafts
 * left unsaved, by page and automation, as `unsaved` keeps the others.
 */
const unsavedRules = new Map<string, RulesDraft>()

function rulesKey(
  pageId: string | null,
  creating: boolean,
  id: string,
): string {
  return `${pageId ?? ''}:${creating ? 'new' : id}`
}

/** Whether an automation of the shown page has changes that are not saved. */
export function hasUnsavedChanges(id: string): boolean {
  const key = `${automationsState.pageId ?? ''}:${id}`
  return unsaved.has(key) || unsavedRules.has(key)
}

/** A rules draft as it compares: what it would store. */
function storedForm(draft: RulesDraft): string {
  return JSON.stringify(automationFromRulesDraft(draft))
}

/**
 * The rules editor tells what it holds; kept unless it is what is stored
 * (or, for a new automation, an untouched one), FR-AUTO-035.
 */
export function keepUnsavedRules(edited: RulesDraft): void {
  const key = rulesKey(
    automationsState.pageId,
    automationsState.creating,
    edited.id,
  )
  const stored = automationsState.creating
    ? newRulesDraft(edited.id)
    : (() => {
        const found = pageAutomations().find((entry) => entry.id === edited.id)
        return found
          ? rulesDraftFromAutomation(found.id, found.automation)
          : null
      })()
  if (stored && storedForm(stored) === storedForm(edited))
    unsavedRules.delete(key)
  else unsavedRules.set(key, edited)
}

/** The editor tells what it holds: the changed draft, or `null` when none. */
export function keepUnsaved(edited: AutomationDraft | null): void {
  const key = unsavedKey(
    automationsState.pageId,
    automationsState.draft,
    automationsState.creating,
  )
  if (edited) unsaved.set(key, edited)
  else unsaved.delete(key)
}

/**
 * The changes the member left unsaved in the editor shown now, which it
 * starts from; read when the editor mounts, so they are there again after
 * any way out and back (FR-AUTO-035).
 */
export function keptDraft(): AutomationDraft | null {
  if (!automationsState.draft) return null
  return (
    unsaved.get(
      unsavedKey(
        automationsState.pageId,
        automationsState.draft,
        automationsState.creating,
      ),
    ) ?? null
  )
}

/** Drops what was kept for automations the page no longer holds. */
function pruneUnsaved(pageId: string | null): void {
  const prefix = `${pageId ?? ''}:`
  const held = new Set(pageAutomations().map((entry) => entry.id))
  for (const key of [...unsaved.keys()]) {
    if (!key.startsWith(prefix)) continue
    const id = key.slice(prefix.length)
    if (id !== 'new' && !held.has(id)) unsaved.delete(key)
  }
  for (const key of [...unsavedRules.keys()]) {
    if (!key.startsWith(prefix)) continue
    const id = key.slice(prefix.length)
    if (id !== 'new' && !held.has(id)) unsavedRules.delete(key)
  }
}

// FR-AUTO-035: closing or reloading the app would lose them.
guardUnload(() => unsaved.size > 0 || unsavedRules.size > 0)

export interface PageAutomation {
  id: string
  automation: Automation
  report: AutomationReport
  /** The values an automation with rules reads, as the core resolves them on the page. */
  values?: Record<string, AutomationHandle>
}

/** What the core says of an automation, without running it. */
export function reportFor(automation: Automation): AutomationReport {
  try {
    // DR-0074 package E4a: one stored with rules is read with the values
    // its page resolves and the names the app knows them by.
    const page = routingState.selectedId ?? ''
    const { handles, labels, checked } = automationValuesFor(automation, page)
    return JSON.parse(
      analyzeAutomation(
        JSON.stringify(automation),
        page,
        JSON.stringify(handles),
        JSON.stringify(labels),
        JSON.stringify(checked),
      ),
    ) as AutomationReport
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
  const held = parseAutomations(crdt.automations())
  tellAutomationValues(
    held.map(([, automation]) => automation),
    routingState.selectedId ?? '',
  )
  const page = routingState.selectedId ?? ''
  return held.map(([id, automation]) => ({
    id,
    automation,
    report: reportFor(automation),
    ...(hasRules(automation)
      ? { values: automationValuesFor(automation, page).handles }
      : {}),
  }))
}

/**
 * FR-AUTO-047: the type an expression gives and what is wrong with it, by
 * position, as the core's language service reads it. With `call`, it is a
 * Call action's value: one call of a plugin's command (FR-AUTO-131).
 */
export function checkExpressionOf(
  expression: string,
  env: Record<string, DslType>,
  expected: DslType | null,
  call = false,
): Checked {
  try {
    return JSON.parse(
      checkExpression(
        expression,
        JSON.stringify(env),
        JSON.stringify(expected),
        call,
      ),
    ) as Checked
  } catch (error) {
    return {
      type: { type: 'any' },
      type_name: 'anything',
      understood: false,
      diagnostics: [
        {
          from: 0,
          to: expression.length,
          severity: 'error',
          message: errorText(error),
        },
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
      completeExpression(
        expression,
        cursor,
        JSON.stringify(env),
        JSON.stringify(expected),
      ),
    ) as Completion[]
  } catch {
    return []
  }
}

/**
 * FR-AUTO-064: what keeps an automation from sitting beside the page's
 * others (a trigger on what another writes, an action on what another
 * watches), as the page's core tells it.
 */
function conflictsFor(id: string, automation: Automation): AutomationProblem[] {
  const crdt = pageDocumentState.crdt
  if (!crdt) return []
  try {
    return JSON.parse(
      crdt.automationConflicts(id, JSON.stringify(automation)),
    ) as AutomationProblem[]
  } catch {
    return []
  }
}

/** What the core says of a draft, as the editor shows it (FR-AUTO-032). */
export function reportForDraft(draft: AutomationDraft): AutomationReport {
  const automation = automationFromDraft(draft)
  const report = reportFor(automation)
  // Shown as the writer builds it, not only once a save is tried.
  const conflicts = conflictsFor(draft.id, automation).map((problem) => ({
    ...problem,
    live: true,
  }))
  return draftReport(
    draft,
    conflicts.length === 0
      ? report
      : { ...report, problems: [...report.problems, ...conflicts] },
  )
}

/** Whether the automations page belongs to the page that is open. */
export function automationsShown(): boolean {
  return (
    automationsState.open && automationsState.pageId === routingState.selectedId
  )
}

/** What the automations page shows, as its route; `null` when it is not shown. */
export function automationsRoute(): AutomationsRoute | null {
  if (!automationsShown()) return null
  const active = automationsState.draft ?? automationsState.rules
  if (!active) return { view: 'list' }
  return automationsState.creating
    ? { view: 'new' }
    : { view: 'edit', id: active.id }
}

/** Whether the member may change the open page's automations (FR-AUTO-033). */
export function canEditAutomations(): boolean {
  return accessState.pageCanWrite && !accessState.pageSchemaBlocked
}

/**
 * Shows what a route names of the open page's automations, or hides the
 * automations page for `null`, without touching the history (FR-NAV-007).
 * An automation the page does not hold shows the list.
 */
export function showAutomations(route: AutomationsRoute | null): void {
  if (!route) {
    if (!automationsState.open) return
    automationsState.open = false
    automationsState.pageId = null
    automationsState.draft = null
    automationsState.rules = null
    automationsState.creating = false
    automationsState.serverStatus = {}
    return
  }
  const pageId = routingState.selectedId
  if (!automationsState.open || automationsState.pageId !== pageId) {
    // Another page: nothing of the last one's is shown or kept under it.
    automationsState.open = true
    automationsState.pageId = pageId
    automationsState.draft = null
    automationsState.rules = null
    automationsState.creating = false
    automationsState.serverStatus = {}
    void loadServerStatus()
  }
  pruneUnsaved(pageId)
  if (route.view === 'new' && canEditAutomations() && rulesEditorOn()) {
    if (automationsState.rules && automationsState.creating) return
    automationsState.draft = null
    automationsState.rules =
      unsavedRules.get(rulesKey(pageId, true, '')) ?? newRulesDraft(uuidv7())
    automationsState.creating = true
    return
  }
  if (route.view === 'new' && canEditAutomations()) {
    if (automationsState.draft && automationsState.creating) return
    const kept = unsaved.get(`${pageId ?? ''}:new`) ?? null
    automationsState.draft = newAutomationDraft(kept?.id ?? uuidv7())
    automationsState.creating = true
    return
  }
  const found =
    route.view === 'edit'
      ? pageAutomations().find((entry) => entry.id === route.id)
      : null
  if (!found) {
    automationsState.draft = null
    automationsState.rules = null
    automationsState.creating = false
    return
  }
  // DR-0074 package P3: one stored with rules opens in the rules editor.
  if (hasRules(found.automation)) {
    if (automationsState.rules?.id === found.id && !automationsState.creating)
      return
    automationsState.draft = null
    automationsState.rules =
      unsavedRules.get(rulesKey(pageId, false, found.id)) ??
      rulesDraftFromAutomation(found.id, found.automation)
    automationsState.creating = false
    return
  }
  if (automationsState.draft?.id === found.id && !automationsState.creating)
    return
  automationsState.rules = null
  automationsState.draft = draftFromAutomation(found.id, found.automation)
  automationsState.creating = false
}

/** Goes to a place of the automations page, as a step of the history. */
function go(route: AutomationsRoute | null): void {
  showAutomations(route)
  pushCurrentRoute()
}

export function openAutomations(): void {
  if (automationsShown()) return
  go({ view: 'list' })
}

/**
 * Back to the page; the focus goes to the button that opens the
 * automations, so it is not lost with the page it was on.
 */
export function closeAutomations(): void {
  go(null)
  void tick().then(() =>
    document
      .querySelector<HTMLElement>('.topbar button[aria-label="Automations"]')
      ?.focus(),
  )
}

export function newAutomation(): void {
  go({ view: 'new' })
}

export function editAutomation(id: string): void {
  go({ view: 'edit', id })
}

/** Back to the list; what the editor holds is kept (FR-AUTO-035). */
export function showAutomationList(): void {
  go({ view: 'list' })
}

/** Cancel: what the editor held is discarded, and the list is shown. */
export function closeEditor(): void {
  keepUnsaved(null)
  const rules = automationsState.rules
  if (rules)
    unsavedRules.delete(
      rulesKey(automationsState.pageId, automationsState.creating, rules.id),
    )
  go({ view: 'list' })
}

function write(
  change: (crdt: NonNullable<typeof pageDocumentState.crdt>) => Uint8Array,
): boolean {
  // Only the page whose automations are shown is written.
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
  const saved = write((crdt) =>
    crdt.setAutomation(draft.id, JSON.stringify(automation)),
  )
  if (saved) {
    keepUnsaved(null)
    go({ view: 'list' })
    void loadServerStatus()
  }
  return saved
}

/**
 * DR-0074 package P3: the rules editor, a developer's preview until the
 * flip (P4). It is offered in development builds only, and holds new
 * automations while its switch, kept on this device, is on.
 */
const RULES_EDITOR_KEY = 'planrs.rulesEditor'

class RulesEditorSwitch {
  on = $state(readRulesEditorSwitch())
}

function readRulesEditorSwitch(): boolean {
  if (!import.meta.env.DEV || typeof localStorage === 'undefined') return false
  try {
    return localStorage.getItem(RULES_EDITOR_KEY) === 'on'
  } catch {
    return false
  }
}

const rulesEditorSwitch = new RulesEditorSwitch()

/** Whether the rules editor's switch is offered: development builds only. */
export function rulesEditorOffered(): boolean {
  return import.meta.env.DEV
}

/** Whether new automations open in the rules editor. */
export function rulesEditorOn(): boolean {
  return rulesEditorOffered() && rulesEditorSwitch.on
}

export function setRulesEditor(on: boolean): void {
  if (!rulesEditorOffered()) return
  rulesEditorSwitch.on = on
  try {
    if (on) localStorage.setItem(RULES_EDITOR_KEY, 'on')
    else localStorage.removeItem(RULES_EDITOR_KEY)
  } catch {
    // Kept for this session only.
  }
}

/**
 * What the core says of a rules draft, as it would be stored, and each
 * write whose target is not picked yet (which the core would read no
 * automation for, so it reads the rest: `withTargetsOnly`).
 */
export function reportForRules(draft: RulesDraft): AutomationReport {
  const automation = automationFromRulesDraft(withTargetsOnly(draft))
  const report = reportFor(automation)
  const page = routingState.selectedId ?? ''
  const { labels } = automationValuesFor(automation, page)
  const labelPairs = Object.entries(labels)
    .filter(([key, value]) => key !== '' && value !== '')
    .sort(([a], [b]) => b.length - a.length)
  const relabel = (message: string): string => {
    let out = message
    for (const [generated, label] of labelPairs) {
      out = out.replaceAll(generated, label)
    }
    return out
  }
  // FR-AUTO-064, FR-AUTO-175: self-loops and cross-automation conflicts shown live.
  const conflicts = conflictsFor(draft.id, automation).map((problem) => ({
    ...problem,
    message: relabel(problem.message),
    live: true,
  }))
  const unpicked: AutomationProblem[] = untargeted(draft).map(
    ({ rule, index }) => ({
      part: 'action',
      index,
      rule,
      message: 'pick what it writes to',
    }),
  )
  return {
    ...report,
    problems: [...unpicked, ...report.problems, ...conflicts],
  }
}

/**
 * The types and names a rules draft's fields are checked with: each value
 * its nodes name, by its generated name, as the core resolves it on the
 * open page (DR-0074 decision 9).
 */
export function rulesContext(draft: RulesDraft): {
  env: Record<string, DslType>
  labels: Record<string, string>
} {
  const { handles, labels, unloaded } = automationValuesFor(
    automationFromRulesDraft(withTargetsOnly(draft)),
    routingState.selectedId ?? '',
  )
  const env: Record<string, DslType> = {}
  for (const name of unloaded) env[name] = { type: 'any' }
  for (const [name, handle] of Object.entries(handles))
    env[name] = handleType(handle)
  return { env, labels }
}

/** Saves a rules draft; the core refuses what does not read (DR-0074 package P3). */
export function saveRules(draft: RulesDraft): boolean {
  if (draft.name.trim() === '' || reportForRules(draft).problems.length > 0)
    return false
  const automation = automationFromRulesDraft(draft)
  const saved = write((crdt) =>
    crdt.setAutomation(draft.id, JSON.stringify(automation)),
  )
  if (saved) {
    const wasCreating = automationsState.creating
    unsavedRules.delete(
      rulesKey(automationsState.pageId, wasCreating, draft.id),
    )
    automationsState.rules = draft
    automationsState.creating = false
    if (wasCreating) {
      go({ view: 'edit', id: draft.id })
    }
    void loadServerStatus()
  }
  return saved
}

export function removeAutomation(id: string): boolean {
  const removed = write((crdt) => crdt.removeAutomation(id))
  if (removed) {
    unsaved.delete(`${automationsState.pageId ?? ''}:${id}`)
    unsavedRules.delete(`${automationsState.pageId ?? ''}:${id}`)
  }
  return removed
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
 * FR-AUTO-070 (DR-0064): the next times a schedule runs, or why it cannot
 * (a pattern or date it cannot read, a time zone it does not know), as the
 * core computes them: the same function the server runs it by, so the
 * times shown are the times it runs, offline too.
 */
export function previewSchedule(trigger: ScheduleTrigger): SchedulePreview {
  try {
    const result = JSON.parse(
      scheduleNextRuns(JSON.stringify(trigger), Date.now(), 5),
    ) as {
      next?: number[]
      error?: string
    }
    if (typeof result.error === 'string') return { error: result.error }
    return { next: (result.next ?? []).map((ms) => new Date(ms).toISOString()) }
  } catch (error) {
    return { error: errorText(error) }
  }
}

/**
 * FR-AUTO-025, FR-AUTO-071 (DR-0064): when the server runs `automation`
 * next after `now`, after `due`, the time the server last said it would,
 * its intervals counted from `anchor`, when the server learnt it, by the
 * server's own function; `null` when no time is left.
 */
export function nextRunAfter(
  automation: Automation,
  anchor: string | null,
  due: string | null,
  now: number,
): string | null {
  const ms = (time: string | null): number | undefined => {
    const parsed = time ? Date.parse(time) : Number.NaN
    return Number.isNaN(parsed) ? undefined : parsed
  }
  try {
    const result = JSON.parse(
      automationNextRun(JSON.stringify(automation), ms(anchor), ms(due), now),
    ) as { next?: number | null }
    return typeof result.next === 'number'
      ? new Date(result.next).toISOString()
      : null
  } catch {
    return null
  }
}

/**
 * Asks the server how the page's scheduled automations last ran
 * (FR-AUTO-025). Offline, or on any failure, nothing is shown.
 */
export async function loadServerStatus(): Promise<void> {
  const pageId = routingState.selectedId
  if (!pageId || !connectionState.connectionOnline) return
  try {
    const response = await fetch(
      `/api/documents/${encodeURIComponent(pageId)}/automations`,
      {
        credentials: 'include',
      },
    )
    if (!response.ok) return
    const statuses = (await response.json()) as unknown
    if (!Array.isArray(statuses) || routingState.selectedId !== pageId) return
    const byId: Record<string, AutomationServerStatus> = {}
    for (const status of statuses as AutomationServerStatus[]) {
      if (status && typeof status.automation === 'string')
        byId[status.automation] = status
    }
    automationsState.serverStatus = byId
  } catch {
    // The status is extra information: a page works without it.
  }
}
