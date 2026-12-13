import { tick } from 'svelte'
import {
  analyzeAutomation,
  automationNextRun,
  checkExpression,
  completeExpression,
  errorText,
  readAutomationTraces,
  scheduleNextRuns,
} from '@/lib/api/wasm'
import {
  type Automation,
  type AutomationDraft,
  type AutomationHandle,
  type AutomationProblem,
  type AutomationReport,
  type AutomationServerStatus,
  type AutomationTrace,
  type AutomationTraceSummary,
  automationFromDraft,
  type Checked,
  type Completion,
  type DslType,
  draftFromAutomation,
  draftReport,
  emptyTraceSummary,
  handleType,
  hasRules,
  parseAutomations,
  type SchedulePreview,
  type ScheduleTrigger,
  type TraceStatus,
} from '@/lib/models/automations/automations'
import { uuidv7 } from '@/lib/models/ids'
import {
  automationFromRulesDraft,
  newRulesDraft,
  type RulesDraft,
  rulesDraftFromAutomation,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/automations/rulesDraft'
import type { AutomationsRoute } from '@/lib/navigation/router'
import { guardUnload } from '@/lib/utils/unloadGuard'
import { accessState, requireLocalWrite } from '@/lib/app/core/access.svelte'
import type { LifecycleBreadcrumb } from '@/lib/app/core/lifecycle'
// FR-AUTO-044: automations that use other documents run beside the writes
// that trigger them.
import './automationRunner'
import { automationValuesFor, tellAutomationValues } from './automationHandles'
import { connectionState } from '@/lib/app/core/connection.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'
import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'
import {
  pageDocumentState,
  refreshSnapshot,
  sendPageUpdate,
} from '@/lib/app/page/pageDocument.svelte'
import {
  pushCurrentRoute,
  replaceCurrentRoute,
  routingState,
} from '@/lib/app/core/routing.svelte'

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
  /** Active nested `Map List` block ID chain in the open flow editor (FR-NAV-010). */
  mapPath = $state<string[]>([])
  /** Live automation title reported by the open editor (FR-NAV-011). */
  editorTitle = $state<string | null>(null)
  /** Live nested `Map List` scope trail reported by the open flow editor (FR-NAV-011). */
  mapTrail = $state<Array<{ id: string; label: string }>>([])
  /** What the server says of each scheduled automation, by id. */
  serverStatus = $state<Record<string, AutomationServerStatus>>({})
}

export const automationsState = new AutomationsState()

/**
 * FR-AUTO-035: what the member changed in an editor and did not save, by
 * page and automation, kept while the app is open. `unsavedVersion` makes
 * `hasUnsavedChanges` reactive whenever an entry is added or cleared.
 */
const unsaved = new Map<string, AutomationDraft>()
let unsavedVersion = $state(0)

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
  void unsavedVersion
  const key = `${automationsState.pageId ?? ''}:${id}`
  return unsaved.has(key) || unsavedRules.has(key)
}

/** Whether the open rules/flow draft was restored from unsaved changes (`FR-AUTO-035`). */
export function hasKeptRules(): boolean {
  void unsavedVersion
  const rules = automationsState.rules
  if (!rules) return false
  return unsavedRules.has(
    rulesKey(automationsState.pageId, automationsState.creating, rules.id),
  )
}

/** A rules draft as it compares: what it would store. */
function storedForm(draft: RulesDraft): string {
  return JSON.stringify(automationFromRulesDraft(draft))
}

/**
 * The rules editor tells what it holds; kept unless `null` or identical to what
 * is stored (or, for a new automation, an untouched one), FR-AUTO-035.
 */
export function keepUnsavedRules(edited: RulesDraft | null): void {
  const id = edited?.id ?? automationsState.rules?.id ?? ''
  const key = rulesKey(automationsState.pageId, automationsState.creating, id)
  if (!edited) {
    if (unsavedRules.delete(key)) unsavedVersion += 1
    return
  }
  const stored = automationsState.creating
    ? newRulesDraft(edited.id)
    : (() => {
        const found = pageAutomations().find((entry) => entry.id === edited.id)
        return found
          ? rulesDraftFromAutomation(found.id, found.automation)
          : null
      })()
  if (stored && storedForm(stored) === storedForm(edited)) {
    if (unsavedRules.delete(key)) unsavedVersion += 1
  } else {
    unsavedRules.set(key, edited)
    unsavedVersion += 1
  }
}

/** The editor tells what it holds: the changed draft, or `null` when none. */
export function keepUnsaved(edited: AutomationDraft | null): void {
  const key = unsavedKey(
    automationsState.pageId,
    automationsState.draft,
    automationsState.creating,
  )
  if (edited) {
    unsaved.set(key, edited)
    unsavedVersion += 1
    automationsState.editorTitle = edited.name
  } else if (unsaved.delete(key)) {
    unsavedVersion += 1
  }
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
  let changed = false
  for (const key of [...unsaved.keys()]) {
    if (!key.startsWith(prefix)) continue
    const id = key.slice(prefix.length)
    if (id !== 'new' && !held.has(id)) {
      if (unsaved.delete(key)) changed = true
    }
  }
  for (const key of [...unsavedRules.keys()]) {
    if (!key.startsWith(prefix)) continue
    const id = key.slice(prefix.length)
    if (id !== 'new' && !held.has(id)) {
      if (unsavedRules.delete(key)) changed = true
    }
  }
  if (changed) unsavedVersion += 1
}

// FR-AUTO-035: closing or reloading the app would lose them.
guardUnload(() => unsaved.size > 0 || unsavedRules.size > 0)

export interface PageAutomation {
  id: string
  automation: Automation
  report: AutomationReport
  /** The values an automation with rules reads, as the core resolves them on the page. */
  values?: Record<string, AutomationHandle>
  /** CRDT-projected bounded execution traces (newest first, up to 10; `FR-AUTO-284`). */
  traces?: AutomationTrace[]
  /** CRDT-projected epoch ms of the most recent execution, or `null` (`FR-AUTO-287`). */
  lastRunAt?: number | null
  /** CRDT-projected error state of the most recent execution (`FR-AUTO-287`). */
  lastRunErrored?: boolean
  /** CRDT-projected outcome status of the most recent execution, or `null`. */
  lastStatus?: TraceStatus | null
  /** CRDT-projected error message of the most recent execution, or `null`. */
  lastError?: string | null
}

/**
 * CRDT-projected trace summaries for every automation on the open page
 * (`DR-0096`, `FR-AUTO-284`, `FR-AUTO-287`, `NFR-AUTO-004`). Reacts to both
 * `snapshot` and `tracesVersion` without requiring a full snapshot rebuild on
 * trace-only updates.
 */
export function pageAutomationTraces(): Record<string, AutomationTraceSummary> {
  void pageDocumentState.snapshot
  void pageDocumentState.tracesVersion
  const crdt = pageDocumentState.crdt
  if (!crdt) return {}
  return readAutomationTraces(crdt)
}

/** CRDT-projected trace summary for one automation on the open page (`FR-AUTO-287`). */
export function pageAutomationTraceSummary(
  id: string,
): AutomationTraceSummary {
  return pageAutomationTraces()[id] ?? emptyTraceSummary(id)
}

/**
 * Whether any automation currently defined on the open page errored on its
 * most recent CRDT-projected execution (`FR-AUTO-287`).
 */
export function anyPageAutomationErrored(): boolean {
  const tracesById = pageAutomationTraces()
  const crdt = pageDocumentState.crdt
  if (!crdt) return false
  for (const [id] of parseAutomations(crdt.automations())) {
    if (tracesById[id]?.last_run_errored) return true
  }
  return false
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
  // Tracked so the list follows the page, CRDT trace updates, and live plugin catalog updates.
  void pageDocumentState.snapshot
  void pageDocumentState.tracesVersion
  void pluginCatalogState.catalog
  const crdt = pageDocumentState.crdt
  if (!crdt) return []
  const held = parseAutomations(crdt.automations())
  const tracesById = readAutomationTraces(crdt)
  tellAutomationValues(
    held.map(([, automation]) => automation),
    routingState.selectedId ?? '',
  )
  const page = routingState.selectedId ?? ''
  return held.map(([id, automation]) => {
    const summary = tracesById[id] ?? emptyTraceSummary(id)
    return {
      id,
      automation,
      report: reportFor(automation),
      ...(hasRules(automation)
        ? { values: automationValuesFor(automation, page).handles }
        : {}),
      traces: summary.traces,
      lastRunAt: summary.last_run_at,
      lastRunErrored: summary.last_run_errored,
      lastStatus: summary.last_status,
      lastError: summary.last_error,
    }
  })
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
  const mapPath =
    automationsState.rules && automationsState.mapPath.length > 0
      ? [...automationsState.mapPath]
      : undefined
  return automationsState.creating
    ? { view: 'new', ...(mapPath ? { mapPath } : {}) }
    : { view: 'edit', id: active.id, ...(mapPath ? { mapPath } : {}) }
}

/**
 * Extra topbar breadcrumb segments for the open automation editor and any
 * nested `Map List` scopes (`FR-NAV-011`, `FR-NAV-023`). Empty when showing the list.
 */
export function automationBreadcrumbs(): ReadonlyArray<LifecycleBreadcrumb> {
  if (!automationsShown()) return []
  const active = automationsState.draft ?? automationsState.rules
  if (!active) return []
  const rawTitle = (automationsState.editorTitle ?? active.name).trim()
  const rootLabel =
    rawTitle ||
    (automationsState.creating ? 'New automation' : 'Unnamed automation')
  const items: LifecycleBreadcrumb[] = [
    {
      id: 'automation:root',
      label: rootLabel,
      onSelect: () => navigateAutomationMapBreadcrumb(null),
    },
  ]
  if (automationsState.rules && automationsState.mapPath.length > 0) {
    for (const nodeId of automationsState.mapPath) {
      const matched = automationsState.mapTrail.find(
        (entry) => entry.id === nodeId,
      )
      items.push({
        id: `automation:map:${nodeId}`,
        label: matched?.label.trim() || 'Map List',
        onSelect: () => navigateAutomationMapBreadcrumb(nodeId),
      })
    }
  }
  return items
}

function sameStringList(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

/**
 * Updates the active nested `Map List` deep path in the URL (`FR-NAV-010`).
 * In-app scope navigation pushes a history entry; canonicalization/cleanup uses
 * `{ push: false }` to replace without adding duplicate entries.
 */
export function setAutomationMapPath(
  path: readonly string[],
  opts?: { push?: boolean },
): void {
  if (!automationsShown() || !automationsState.rules) return
  if (sameStringList(automationsState.mapPath, path)) return
  automationsState.mapPath = [...path]
  if (opts?.push === false) replaceCurrentRoute()
  else pushCurrentRoute()
}

/**
 * Publishes the open flow editor's live automation name and nested `Map List`
 * labels so the global topbar breadcrumb and tab title stay synchronized (`FR-NAV-011`).
 */
export function setAutomationBreadcrumbTrail(
  title: string | null,
  mapTrail: ReadonlyArray<{ id: string; label: string }>,
): void {
  if (automationsState.editorTitle !== title) {
    automationsState.editorTitle = title
  }
  const sameTrail =
    automationsState.mapTrail.length === mapTrail.length &&
    automationsState.mapTrail.every(
      (entry, idx) =>
        entry.id === mapTrail[idx]?.id && entry.label === mapTrail[idx]?.label,
    )
  if (!sameTrail) {
    automationsState.mapTrail = mapTrail.map((entry) => ({
      id: entry.id,
      label: entry.label,
    }))
  }
}

/**
 * Navigates from an ancestor topbar breadcrumb back to the root flow (`null`)
 * or to a specific outer `Map List` scope (`FR-NAV-011`).
 */
export function navigateAutomationMapBreadcrumb(nodeId: string | null): void {
  if (!automationsShown() || !automationsState.rules) return
  if (nodeId === null) {
    setAutomationMapPath([], { push: true })
    return
  }
  const idx = automationsState.mapPath.indexOf(nodeId)
  if (idx < 0) return
  setAutomationMapPath(automationsState.mapPath.slice(0, idx + 1), {
    push: true,
  })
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
    automationsState.mapPath = []
    automationsState.editorTitle = null
    automationsState.mapTrail = []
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
    automationsState.mapPath = []
    automationsState.editorTitle = null
    automationsState.mapTrail = []
    automationsState.serverStatus = {}
    void loadServerStatus()
  }
  pruneUnsaved(pageId)
  // FR-AUTO-249: new automations always open in the visual flow editor in all builds.
  if (route.view === 'new' && canEditAutomations()) {
    const nextMapPath = [...(route.mapPath ?? [])]
    if (automationsState.rules && automationsState.creating) {
      if (!sameStringList(automationsState.mapPath, nextMapPath)) {
        automationsState.mapPath = nextMapPath
      }
      return
    }
    automationsState.draft = null
    automationsState.rules =
      unsavedRules.get(rulesKey(pageId, true, '')) ?? newRulesDraft(uuidv7())
    automationsState.creating = true
    automationsState.mapPath = nextMapPath
    automationsState.editorTitle = null
    automationsState.mapTrail = []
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
    automationsState.mapPath = []
    automationsState.editorTitle = null
    automationsState.mapTrail = []
    return
  }
  // DR-0074 package P3: one stored with rules opens in the rules editor.
  if (hasRules(found.automation)) {
    const nextMapPath =
      route.view === 'edit' ? [...(route.mapPath ?? [])] : []
    if (automationsState.rules?.id === found.id && !automationsState.creating) {
      if (!sameStringList(automationsState.mapPath, nextMapPath)) {
        automationsState.mapPath = nextMapPath
      }
      return
    }
    automationsState.draft = null
    automationsState.rules =
      unsavedRules.get(rulesKey(pageId, false, found.id)) ??
      rulesDraftFromAutomation(found.id, found.automation)
    automationsState.creating = false
    automationsState.mapPath = nextMapPath
    automationsState.editorTitle = null
    automationsState.mapTrail = []
    return
  }
  automationsState.mapPath = []
  automationsState.mapTrail = []
  if (automationsState.draft?.id === found.id && !automationsState.creating)
    return
  automationsState.rules = null
  automationsState.draft = draftFromAutomation(found.id, found.automation)
  automationsState.creating = false
  automationsState.editorTitle = null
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
      .querySelector<HTMLElement>('button[aria-label="Automations"]')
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
  if (
    rules &&
    unsavedRules.delete(
      rulesKey(automationsState.pageId, automationsState.creating, rules.id),
    )
  ) {
    unsavedVersion += 1
  }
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
    const deletedPrev = unsavedRules.delete(
      rulesKey(automationsState.pageId, wasCreating, draft.id),
    )
    const deletedSaved = unsavedRules.delete(
      rulesKey(automationsState.pageId, false, draft.id),
    )
    if (deletedPrev || deletedSaved) unsavedVersion += 1
    automationsState.rules = draft
    automationsState.creating = false
    if (wasCreating) {
      const preservedMapPath =
        automationsState.mapPath.length > 0
          ? [...automationsState.mapPath]
          : undefined
      go({
        view: 'edit',
        id: draft.id,
        ...(preservedMapPath ? { mapPath: preservedMapPath } : {}),
      })
    }
    void loadServerStatus()
  }
  return saved
}

export function removeAutomation(id: string): boolean {
  const removed = write((crdt) => crdt.removeAutomation(id))
  if (removed) {
    const d1 = unsaved.delete(`${automationsState.pageId ?? ''}:${id}`)
    const d2 = unsavedRules.delete(`${automationsState.pageId ?? ''}:${id}`)
    if (d1 || d2) unsavedVersion += 1
  }
  return removed
}

/** Turns an automation on or off (FR-AUTO-002). */
export function setAutomationEnabled(id: string, enabled: boolean): boolean {
  const found = pageAutomations().find((entry) => entry.id === id)
  if (!found) return false
  const ok = write((crdt) =>
    crdt.setAutomation(id, JSON.stringify({ ...found.automation, enabled })),
  )
  if (ok) void loadServerStatus()
  return ok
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
