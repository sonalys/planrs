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
  type ScheduleBlock,
  type SchedulePreview,
  type ScheduleTrigger,
  scheduleProblem,
  type TraceStatus,
} from '@/lib/models/automations/automations'
import { uuidv7 } from '@/lib/models/ids'
import { normalizeFlowRuleProblems } from '@/lib/models/automations/flowDiagnostics'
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
import './automationRunner'
import { automationValuesFor, tellAutomationValues } from './automationHandles'
import { workspace } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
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

class AutomationsState {
  open = $state(false)

  pageId = $state<string | null>(null)

  draft = $state<AutomationDraft | null>(null)

  rules = $state<RulesDraft | null>(null)

  creating = $state(false)

  mapPath = $state<string[]>([])

  editorTitle = $state<string | null>(null)

  mapTrail = $state<Array<{ id: string; label: string }>>([])

  serverStatus = $state<Record<string, AutomationServerStatus>>({})
}

export const automationsState = new AutomationsState()

const unsaved = new Map<string, AutomationDraft>()
let unsavedVersion = $state(0)

function unsavedKey(
  pageId: string | null,
  draft: AutomationDraft | null,
  creating: boolean,
): string {
  return `${pageId ?? ''}:${creating ? 'new' : (draft?.id ?? '')}`
}

const unsavedRules = new Map<string, RulesDraft>()

function rulesKey(
  pageId: string | null,
  creating: boolean,
  id: string,
): string {
  return `${pageId ?? ''}:${creating ? 'new' : id}`
}

export function hasUnsavedChanges(id: string): boolean {
  void unsavedVersion
  const key = `${automationsState.pageId ?? ''}:${id}`
  return unsaved.has(key) || unsavedRules.has(key)
}

export function hasKeptRules(): boolean {
  void unsavedVersion
  const rules = automationsState.rules
  if (!rules) return false
  return unsavedRules.has(
    rulesKey(automationsState.pageId, automationsState.creating, rules.id),
  )
}

function storedForm(draft: RulesDraft): string {
  return JSON.stringify(automationFromRulesDraft(draft))
}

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
guardUnload(() => unsaved.size > 0 || unsavedRules.size > 0)

export interface PageAutomation {
  id: string
  automation: Automation
  report: AutomationReport

  values?: Record<string, AutomationHandle>

  traces?: AutomationTrace[]

  lastRunAt?: number | null

  lastRunErrored?: boolean

  lastStatus?: TraceStatus | null

  lastError?: string | null
}

export function pageAutomationTraces(): Record<string, AutomationTraceSummary> {
  void pageDocumentState.snapshotVersion
  void pageDocumentState.tracesVersion
  const crdt = pageDocumentState.crdt
  if (!crdt) return {}
  return readAutomationTraces(crdt)
}

export function pageAutomationTraceSummary(id: string): AutomationTraceSummary {
  return pageAutomationTraces()[id] ?? emptyTraceSummary(id)
}

export function anyPageAutomationErrored(): boolean {
  const tracesById = pageAutomationTraces()
  const crdt = pageDocumentState.crdt
  if (!crdt) return false
  for (const [id] of parseAutomations(crdt.automations())) {
    if (tracesById[id]?.last_run_errored) return true
  }
  return false
}

export function reportFor(
  automation: Automation,
  resolved?: ReturnType<typeof automationValuesFor>,
): AutomationReport {
  try {
    const page = routingState.selectedId ?? ''
    const { handles, labels, checked } =
      resolved ?? automationValuesFor(automation, page)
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

export function pageAutomations(): PageAutomation[] {
  void pageDocumentState.snapshotVersion
  void pageDocumentState.tracesVersion
  void pluginCatalogState.catalog
  const crdt = pageDocumentState.crdt
  if (!crdt) return []
  const held = parseAutomations(crdt.automations())
  const tracesById = readAutomationTraces(crdt)
  const page = routingState.selectedId ?? ''
  const resolvedList = held.map(([, automation]) =>
    automationValuesFor(automation, page),
  )
  tellAutomationValues(
    held.map(([, automation]) => automation),
    page,
    resolvedList,
  )
  return held.map(([id, automation], index) => {
    const resolved = resolvedList[index]
    const summary = tracesById[id] ?? emptyTraceSummary(id)
    return {
      id,
      automation,
      report: reportFor(automation, resolved),
      ...(hasRules(automation) ? { values: resolved.handles } : {}),
      traces: summary.traces,
      lastRunAt: summary.last_run_at,
      lastRunErrored: summary.last_run_errored,
      lastStatus: summary.last_status,
      lastError: summary.last_error,
    }
  })
}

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

export function reportForDraft(draft: AutomationDraft): AutomationReport {
  const automation = automationFromDraft(draft)
  const report = reportFor(automation)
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

export function automationsShown(): boolean {
  return (
    automationsState.open && automationsState.pageId === routingState.selectedId
  )
}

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

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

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

export function canEditAutomations(): boolean {
  return accessState.pageCanWrite && !accessState.pageSchemaBlocked
}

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
  if (hasRules(found.automation)) {
    const nextMapPath = route.view === 'edit' ? [...(route.mapPath ?? [])] : []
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

function go(route: AutomationsRoute | null): void {
  showAutomations(route)
  pushCurrentRoute()
}

export function openAutomations(): void {
  if (automationsShown()) return
  go({ view: 'list' })
}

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

export function showAutomationList(): void {
  go({ view: 'list' })
}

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
  const flowScheduleErrorsByRule = new Map<number, string[]>()
  if (draft.flow) {
    const nodesById = new Map(draft.flow.nodes.map((node) => [node.id, node]))
    draft.rules.forEach((rule, ruleIdx) => {
      const seenTrigs = new Set<string>()
      const errs: string[] = []
      for (const meta of rule.triggerNodes ?? []) {
        if (seenTrigs.has(meta.node_id)) continue
        seenTrigs.add(meta.node_id)
        const stored = nodesById.get(meta.node_id)
        if (stored?.kind !== 'trigger') continue
        const rawEvents = stored.data.events
        if (!Array.isArray(rawEvents)) continue
        for (const ev of rawEvents) {
          if (
            ev &&
            typeof ev === 'object' &&
            'kind' in ev &&
            ev.kind === 'schedule' &&
            'schedule' in ev &&
            ev.schedule &&
            typeof ev.schedule === 'object'
          ) {
            const err = scheduleProblem(ev.schedule as ScheduleBlock)
            if (err) errs.push(`Schedule: ${err}`)
          }
        }
      }
      if (errs.length > 0) flowScheduleErrorsByRule.set(ruleIdx, errs)
    })
  }
  const scheduleHeaderRe =
    /^(?:a cron pattern holds at most |schedule\(|at\(|every\(|runs every |['‘][^'’]*['’] (?:has \d+ fields; a pattern has five|is not a cron pattern:|never matches a calendar date|is no(?:t a)? date and time like))/
  const usedRuleScheduleIdx = new Map<number, number>()
  const normalizedProblems = normalizeFlowRuleProblems(
    draft,
    report.problems.map((problem) => {
      if (
        problem.part !== 'header' ||
        problem.rule === undefined ||
        !scheduleHeaderRe.test(problem.message)
      ) {
        return problem
      }
      const errs = flowScheduleErrorsByRule.get(problem.rule)
      if (!errs || errs.length === 0) return problem
      const nextIdx = usedRuleScheduleIdx.get(problem.rule) ?? 0
      if (nextIdx >= errs.length) return problem
      usedRuleScheduleIdx.set(problem.rule, nextIdx + 1)
      return { ...problem, message: errs[nextIdx] }
    }),
    pluginCatalogState.catalog,
  )
  return {
    ...report,
    problems: [...unpicked, ...normalizedProblems, ...conflicts],
  }
}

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

export function removeAutomation(id: string): void {
  const entry = pageAutomations().find((item) => item.id === id)
  const label = entry?.automation.name?.trim() || 'this automation'
  requestConfirm({
    title: 'Delete this automation?',
    message: `Remove "${label}" from this page? This cannot be undone.`,
    confirmLabel: 'Delete',
    action: () => {
      const removed = write((crdt) => crdt.removeAutomation(id))
      if (removed) {
        const d1 = unsaved.delete(`${automationsState.pageId ?? ''}:${id}`)
        const d2 = unsavedRules.delete(`${automationsState.pageId ?? ''}:${id}`)
        if (d1 || d2) unsavedVersion += 1
      }
    },
  })
}

export function setAutomationEnabled(id: string, enabled: boolean): boolean {
  const found = pageAutomations().find((entry) => entry.id === id)
  if (!found) return false
  const ok = write((crdt) =>
    crdt.setAutomation(id, JSON.stringify({ ...found.automation, enabled })),
  )
  if (ok) void loadServerStatus()
  return ok
}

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

export async function loadServerStatus(): Promise<void> {
  const pageId = routingState.selectedId
  if (!pageId) return
  try {
    const statuses = await workspace.documentAutomations(pageId)
    if (routingState.selectedId !== pageId) return
    const byId: Record<string, AutomationServerStatus> = {}
    for (const status of statuses) {
      if (status && typeof status.automation === 'string') {
        byId[status.automation] = status
      }
    }
    automationsState.serverStatus = byId
  } catch {}
}
