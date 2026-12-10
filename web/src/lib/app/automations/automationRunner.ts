import { type LocalChanges, onLocalChanges } from '@/lib/api/automationReports'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import { addsNothing } from '@/lib/api/socket'
import {
  applyAutomationWritesWithTrace,
  type AutomationWrite,
  errorText,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  recordAutomationTrace,
  type RunAutomationReport,
  runAutomation,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  type Automation,
  type AutomationTrace,
  handleSlots,
  hasRules,
  locationLabels,
  normalizeConcurrencyPolicy,
  parseAutomations,
  type Slot,
  slotsAt,
  type TraceTriggerKind,
  usesOtherDocuments,
} from '@/lib/models/automations/automations'
import { isEntryBlock } from '@/lib/models/page/blockFields'
import type { DocumentId } from '@/lib/models/ids'
import { accessState, canReadReference, canWriteLocally } from '@/lib/app/core/access.svelte'
import {
  automationValuesFor,
  otherPagesOf,
  readOtherPages,
  resolvedForRun,
} from './automationHandles'
import { entryMember, listMembers } from './automationValues'
import { showError, showNotice } from '@/lib/app/core/notices.svelte'
import {
  pageDocumentState,
  refreshSnapshot,
  sendPageTraceUpdate,
  sendPageUpdate,
} from '@/lib/app/page/pageDocument.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { tableDataState } from '@/lib/app/page/tableData.svelte'

/**
 * DR-0063, DR-0066, FR-AUTO-044: the device runs, beside a write it made,
 * the open page's automations that use values of other documents (its
 * tables' cells, a list of other documents) and watch a value that write
 * changed. The core runs the ones that use only the page (its properties,
 * its blocks' fields, its checklists) inside the
 * write itself, and names the rest of the page's in the changes it hands
 * on: the device runs those, and never one the core ran. Each document is
 * read from, and written through, a copy of its own; what the automation
 * writes runs nothing more (FR-AUTO-013).
 */

type Write = AutomationWrite

/** The most items a list holds in a run (the core's `MAX_MEMBERS`). */
const MAX_MEMBERS = 1_000

/** How many documents a run reads at once. */
const READS_AT_ONCE = 8

/** The members of an automation's lists, by the list's name. */
type Members = Record<string, Array<Record<string, Slot>>>

/** The entries a block held before a change, by the block (`LocalChanges.inside`). */
type Inside = LocalChanges['inside']

/** The type of the block `id` the open page shows; none when it shows none. */
function shownType(id: string): string | undefined {
  const crdt = pageDocumentState.crdt
  const block = crdt ? readBlock(crdt, id) : null
  return block ? (typeof block.type === 'string' ? block.type : '') : undefined
}

/** Bare fields of a checklist entry block (DR-0066, FR-AUTO-084). */
const ENTRY_FIELD_NAMES = new Set(['checked', 'label', 'indent'])

/**
 * Why a run cannot read a block of the page it names, as the core says it
 * (FR-AUTO-081, FR-AUTO-090, FR-AUTO-223, FR-AUTO-224): a list of the page
 * whose block the page no longer shows or is neither the checklist nor table
 * expected, or an entry/row whose block is gone or lies inside no checklist
 * or table of the page. A view only points at a block of another page:
 * nothing reads or writes through it.
 */
function misnamedBlock(automation: Automation): string | undefined {
  const context = Object.entries(automation.context ?? {})
  for (const [name, handle] of context) {
    if (handle.kind !== 'list' || !handle.in_page) continue
    const list = handle.source?.label ?? name
    const expected = handle.source?.kind === 'table' ? 'table' : 'checklist'
    const type = shownType(handle.block.trim())
    if (type === undefined)
      return `its list ‘${list}’ is no longer on this page`
    if (type !== expected)
      return `its list ‘${list}’ names no ${expected} of this page`
  }
  const crdt = pageDocumentState.crdt
  for (const [name, handle] of context) {
    const rowHandle =
      handle.source?.kind === 'row' || handle.source?.kind === 'cell'
    for (const { slot } of handleSlots(handle)) {
      const id = slot.block?.trim()
      if (!id) continue
      const isRow =
        rowHandle ||
        slot.typed === true ||
        !ENTRY_FIELD_NAMES.has(slot.name.trim())
      const label = handle.source?.label ?? name
      const block = crdt ? readBlock(crdt, id) : null
      if (!block) {
        return isRow
          ? `its row ‘${label}’ is no longer on this page`
          : `its entry ‘${label}’ is no longer on this page`
      }
      const parent = typeof block.parent === 'string' ? block.parent : ''
      if (isRow) {
        if (block.type !== 'row' || !parent || shownType(parent) !== 'table')
          return `its row ‘${label}’ names no row of a table of this page`
      } else if (
        block.type !== 'entry' ||
        !parent ||
        shownType(parent) !== 'checklist'
      ) {
        return `its entry ‘${label}’ names no entry of a checklist of this page`
      }
    }
  }
  return undefined
}

/**
 * The members of an automation's lists as the page holds them now
 * (DR-0065, DR-0066, DR-0060 stage 3) and as they were before the change
 * (`inside`: the entries/rows each block held before; a block it does not name
 * held what it holds now), and why it cannot run, if it cannot: a block of the
 * page it names that is not the page's own checklist/entry or table/row
 * (FR-AUTO-090, FR-AUTO-223), a list whose block the page no longer holds, or
 * one with too many items. A checklist holds its `entry` blocks; a table holds
 * its `row` blocks (ignoring `column` and foreign blocks).
 */
function membersOf(
  automation: Automation,
  inside: Inside = {},
): { members: Members; before: Members; problem?: string } {
  const members: Members = {}
  const before: Members = {}
  let problem = misnamedBlock(automation)
  const crdt = pageDocumentState.crdt
  for (const [name, handle] of Object.entries(automation.context ?? {})) {
    if (handle.kind !== 'list') continue
    const label = handle.source?.label ?? name
    if (handle.in_page) {
      const block = handle.block.trim()
      const expectedParent =
        handle.source?.kind === 'table' ? 'table' : 'checklist'
      const expectedMember = expectedParent === 'table' ? 'row' : 'entry'
      // A view, or a block of another type, holds none (FR-AUTO-090); a block
      // inside that is not an entry/row (including table column blocks) is no
      // member (FR-AUTO-091, FR-CHECK-074, FR-AUTO-223).
      const lying =
        crdt && shownType(block) === expectedParent
          ? readBlocksInside(crdt, block)
          : []
      const held = lying.filter((child) =>
        expectedMember === 'entry' ? isEntryBlock(child) : child.type === 'row',
      )
      // The core names each block a block held before with its type then,
      // and, as the core does, only matching entries/rows were members.
      const was = inside[block]?.filter(
        (entry) => (entry as { type?: unknown }).type === expectedMember,
      )
      members[name] = held.map((entry) => entryMember(handle.fields, entry))
      before[name] = (was ?? held).map((entry) =>
        entryMember(handle.fields, entry),
      )
      if (held.length > MAX_MEMBERS)
        problem ??= `its list ${label} holds more than ${MAX_MEMBERS} items`
      continue
    }
    const list = listMembers(handle)
    members[name] = list ?? []
    if (!list) problem ??= `its list ${label} is no longer on this page`
    else if (list.length > MAX_MEMBERS)
      problem ??= `its list ${label} holds more than ${MAX_MEMBERS} items`
  }
  return { members, before, problem }
}

/** The list variable a For each's list starts from, as the core reads it. */
function forEachRoot(list: string): string {
  return /^[\s(]*([A-Za-z_][A-Za-z0-9_]*)/.exec(list)?.[1] ?? ''
}

/** The values a path names: a list's field in each of its members. */
function slotsWatched(
  automation: Automation,
  members: Members,
  path: string,
): Slot[] {
  const [name, field] = path.split('.', 2).map((part) => part.trim())
  if (automation.context?.[name]?.kind !== 'list')
    return slotsAt(automation.context ?? {}, path)
  return (members[name] ?? []).flatMap((member) =>
    Object.entries(member)
      .filter(([key]) => field === undefined || key === field)
      .map(([, slot]) => slot),
  )
}

/**
 * An automation to run. The core tells the trigger a change fires from
 * the changed values (FR-AUTO-056), so none is named here.
 */
interface Fired {
  id: string
  automation: Automation
}

/**
 * The open page's automations that watch one of `properties` of
 * `document`, another document than the page: each that uses other
 * documents (DR-0066).
 */
function watching(document: string, properties: readonly string[]): Fired[] {
  const crdt = pageDocumentState.crdt
  if (!crdt) return []
  const fired: Fired[] = []
  for (const [id, stored] of parseAutomations(crdt.automations())) {
    if (stored.enabled === false) continue
    // DR-0074 package E4a: one stored with rules is watched by the values
    // and WHEN derived from its rules.
    const automation = resolvedOrNone(stored)
    if (!automation || !usesOtherDocuments(automation)) continue
    // A list that is gone watches nothing; one with too many items fires,
    // and its run says why.
    const { members } = membersOf(automation)
    const watched = (automation.when ?? []).some(
      (trigger) =>
        trigger.kind !== 'schedule' &&
        slotsWatched(automation, members, trigger.handle).some(
          (slot) =>
            slot.document === document && properties.includes(slot.name),
        ),
    )
    if (watched) fired.push({ id, automation: stored })
  }
  return fired
}

/**
 * The page's automations the core left to the device for a change of the
 * page (`ids`, DR-0066): it ran every other one the change fired inside
 * the write, so none of those runs again here.
 */
function leftToDevice(ids: readonly string[]): Fired[] {
  const crdt = pageDocumentState.crdt
  if (!crdt || ids.length === 0) return []
  return parseAutomations(crdt.automations()).flatMap(([id, automation]) => {
    if (!ids.includes(id) || automation.enabled === false) return []
    const resolved = resolvedOrNone(automation)
    return resolved?.when?.some((entry) => entry.kind !== 'schedule')
      ? [{ id, automation }]
      : []
  })
}

async function readProperties(
  pageId: string,
  document: string,
): Promise<Record<string, unknown>> {
  const crdt = pageDocumentState.crdt
  if (document === pageId && crdt && routingState.selectedId === pageId) {
    return parseSnapshot(crdt).properties
  }
  let properties: Record<string, unknown> = {}
  await withDocumentSocket(document as DocumentId, (copy) => {
    properties = parseSnapshot(copy).properties
  })
  return properties
}

/** What each write's place holds in `copy`, as stored, to tell which a write changed. */
function storedAt(copy: WasmCrdtDocument, writes: readonly Write[]): string[] {
  const properties = parseSnapshot(copy).properties
  const blocks = new Map<string, Record<string, unknown> | null>()
  return writes.map(({ block, property, append_entry }) => {
    if (!block) return JSON.stringify(properties[property] ?? null)
    if (append_entry) return String(readBlocksInside(copy, block).length)
    if (!blocks.has(block)) blocks.set(block, readBlock(copy, block))
    return JSON.stringify(blocks.get(block)?.[property] ?? null)
  })
}

function triggerKindFor(definition: Automation): TraceTriggerKind {
  if (hasRules(definition) && definition.rules?.length === 1) {
    const first = definition.rules[0]
    if (
      isRecord(first) &&
      (typeof first.on !== 'string' ||
        first.on.trim() === '' ||
        first.on.trim() === '<expression v="1"/>')
    ) {
      return 'formula'
    }
  }
  return 'change'
}

function makeFailedClientTrace(
  automationId: string,
  definition: Automation,
  startedAtMs: number,
  durationUs: number,
  errorMessage: string,
  baseTrace?: AutomationTrace,
): AutomationTrace {
  if (baseTrace) {
    const steps = [...baseTrace.steps]
    const totalUs = Math.max(baseTrace.duration_us, Math.max(0, durationUs))
    steps.push({
      index: steps.length,
      kind: 'write',
      label: 'Apply writes',
      status: 'error',
      started_offset_us: baseTrace.duration_us,
      duration_us: Math.max(0, totalUs - baseTrace.duration_us),
      error: errorMessage,
    })
    return {
      ...baseTrace,
      automation_id: automationId,
      origin: 'client',
      status: 'failed',
      duration_us: totalUs,
      error: errorMessage,
      steps,
    }
  }
  return {
    v: 1,
    run_id: '',
    automation_id: automationId,
    origin: 'client',
    trigger_kind: triggerKindFor(definition),
    status: 'failed',
    started_at: startedAtMs,
    duration_us: Math.max(0, durationUs),
    error: errorMessage,
    steps: [],
  }
}

/**
 * Persists a client-origin execution trace into `map:automation-traces` on the
 * owning page's CRDT (`DR-0096`, `FR-AUTO-284`, `FR-AUTO-286`). Never records
 * when the run was aborted (`FR-AUTO-274`) or the owning page is not writable.
 */
async function persistClientTrace(
  pageId: string,
  automationId: string,
  trace: AutomationTrace,
  isAborted: () => boolean,
): Promise<void> {
  if (isAborted()) return
  const normalized: AutomationTrace = {
    ...trace,
    automation_id: automationId,
    origin: 'client',
  }
  if (routingState.selectedId === pageId) {
    const crdt = pageDocumentState.crdt
    if (!crdt || !isPageWritable()) return
    const update = recordAutomationTrace(crdt, automationId, normalized)
    if (!addsNothing(update)) sendPageTraceUpdate(update)
    return
  }
  if (!canWriteLocally(pageId as DocumentId)) return
  try {
    await withDocumentSocket(pageId as DocumentId, (copy, socket) => {
      if (isAborted()) return
      const update = recordAutomationTrace(copy, automationId, normalized)
      if (!addsNothing(update)) socket.sendUpdate(update)
    })
  } catch {
    // Best-effort when the owning page was closed and its socket is unavailable.
  }
}

/**
 * Writes a document's part of a run in one update of its copy; answers
 * the writes that changed a value (FR-AUTO-034: a value already as
 * written, or an entry's label already showing the text, is not told).
 * When `atomicTrace` is provided for the owning `pageId`, writes and trace
 * recording are committed atomically in a single CRDT update (`FR-AUTO-286`).
 */
async function writeDocument(
  pageId: string,
  document: string,
  writes: Write[],
  isAborted: () => boolean = () => false,
  atomicTrace?: { automationId: string; trace: AutomationTrace },
): Promise<{ changed: Write[]; recordedTrace: boolean; skipped?: boolean }> {
  if (isAborted()) return { changed: [], recordedTrace: false, skipped: true }
  const payload = writes.map(({ block, property, value, append_entry }) => ({
    ...(block ? { block } : {}),
    property,
    value,
    ...(append_entry ? { append_entry } : {}),
  }))
  const json = JSON.stringify(payload)
  const apply = (
    copy: WasmCrdtDocument,
    withTrace?: { automationId: string; trace: AutomationTrace },
  ): { update: Uint8Array; changed: Write[]; recordedTrace: boolean } => {
    const before = storedAt(copy, writes)
    const update = withTrace
      ? applyAutomationWritesWithTrace(
          copy,
          payload,
          withTrace.automationId,
          {
            ...withTrace.trace,
            automation_id: withTrace.automationId,
            origin: 'client',
          },
        )
      : copy.applyAutomationWrites(json)
    if (addsNothing(update)) {
      return { update, changed: [], recordedTrace: Boolean(withTrace) }
    }
    const after = storedAt(copy, writes)
    return {
      update,
      changed: writes.filter((_, index) => after[index] !== before[index]),
      recordedTrace: Boolean(withTrace),
    }
  }
  const crdt = pageDocumentState.crdt
  if (document === pageId && routingState.selectedId === pageId) {
    if (isAborted() || !crdt) {
      return { changed: [], recordedTrace: false, skipped: true }
    }
    const traceToApply =
      atomicTrace && isPageWritable() ? atomicTrace : undefined
    const { update, changed, recordedTrace } = apply(crdt, traceToApply)
    if (addsNothing(update)) return { changed: [], recordedTrace }
    sendPageUpdate(update)
    if (changed.length > 0 || !traceToApply) refreshSnapshot()
    return { changed, recordedTrace }
  }
  if (document === pageId) {
    // User navigated away from the owning page mid-run (`FR-AUTO-286`): apply
    // owning-page writes + atomic trace via a short-lived socket when writable,
    // or skip both rather than recording a `status: 'ran'` trace without writes.
    if (isAborted() || !canWriteLocally(pageId as DocumentId)) {
      return { changed: [], recordedTrace: false, skipped: true }
    }
    let changed: Write[] = []
    let recordedTrace = false
    await withDocumentSocket(pageId as DocumentId, (copy, socket) => {
      if (isAborted()) return
      const applied = apply(copy, atomicTrace)
      if (addsNothing(applied.update)) {
        recordedTrace = applied.recordedTrace
        return
      }
      socket.sendUpdate(applied.update)
      changed = applied.changed
      recordedTrace = applied.recordedTrace
    })
    if (isAborted()) {
      return { changed: [], recordedTrace: false, skipped: true }
    }
    return { changed, recordedTrace }
  }
  let changed: Write[] = []
  await withDocumentSocket(document as DocumentId, (copy, socket) => {
    if (isAborted()) return
    const applied = apply(copy)
    if (addsNothing(applied.update)) return
    socket.sendUpdate(applied.update)
    changed = applied.changed
  })
  if (isAborted() || changed.length === 0) {
    return { changed: [], recordedTrace: false }
  }
  // A table shows its cells from what it last read: show the new ones now.
  const shown = tableDataState.tableDocValues[document as DocumentId]
  if (shown) {
    const next = { ...shown }
    for (const { property, value } of changed) {
      if (value === null) delete next[property]
      else next[property] = value
    }
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [document]: next,
    }
  }
  return { changed, recordedTrace: false }
}

/** Every value an automation reads: its variables', and its lists' members' now and before. */
function slotsRead(automation: Automation, ...lists: Members[]): Slot[] {
  return [
    ...Object.values(automation.context ?? {}).flatMap((handle) =>
      handleSlots(handle).map(({ slot }) => slot),
    ),
    ...lists.flatMap((members) =>
      Object.values(members).flatMap((list) =>
        list.flatMap((member) => Object.values(member)),
      ),
    ),
  ]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether the member may make every write in a stored shape-2 rule's `then`
 * actions (DR-0074, DR-0060 stage 3, FR-AUTO-044, FR-AUTO-222, FR-AUTO-223):
 * own-page targets (including table rows/cells and checklist entries) and
 * For each item fields/columns need `pageWritable`; other-page properties
 * need `canWriteLocally` on their target document.
 */
function ruleActionsWritable(
  actions: unknown,
  pageId: string,
  pageWritable: boolean,
): boolean {
  if (!Array.isArray(actions)) return true
  for (const action of actions) {
    if (!isRecord(action) || action.kind === 'call') continue
    if (action.kind === 'for_each') {
      if (!ruleActionsWritable(action.then, pageId, pageWritable)) return false
      continue
    }
    if (action.kind !== 'set' && action.kind !== 'append') continue
    const target = action.target
    if (!isRecord(target)) continue
    if (isRecord(target.value)) {
      const doc = typeof target.value.doc === 'string' ? target.value.doc : ''
      if (doc && doc !== pageId) {
        if (!canWriteLocally(doc as DocumentId)) return false
      } else if (!pageWritable) {
        return false
      }
      continue
    }
    if (isRecord(target.item)) {
      if (
        typeof target.item.field === 'string' ||
        typeof target.item.column === 'string'
      ) {
        if (!pageWritable) return false
      }
    }
  }
  return true
}

function isPageWritable(): boolean {
  return (
    accessState.pageCanWrite &&
    !accessState.pageSchemaBlocked &&
    !!pageDocumentState.socket
  )
}

/**
 * Whether the member may run it: reads every document it reads and writes
 * every document it writes, the page (its properties and its blocks'
 * fields) through its open, writable copy. One that the member may not
 * run is left alone, without a word.
 */
function mayRun(
  definition: Automation,
  pageId: string,
  automation: Automation,
  members: Members,
  before: Members,
): boolean {
  const context = automation.context ?? {}
  const pageWritable = isPageWritable()
  for (const other of Object.keys(otherPagesOf(definition, pageId))) {
    if (!canReadReference(other as DocumentId)) return false
  }
  for (const slot of slotsRead(automation, members, before)) {
    if (slot.document && !canReadReference(slot.document as DocumentId))
      return false
  }
  if (hasRules(definition)) {
    for (const rule of definition.rules ?? []) {
      if (
        isRecord(rule) &&
        !ruleActionsWritable(rule.then, pageId, pageWritable)
      )
        return false
    }
  }
  const written: Slot[] = []
  for (const action of automation.then ?? []) {
    // A Call writes nothing; only the server runs one (FR-AUTO-133).
    if (action.kind === 'call') continue
    if (action.kind !== 'for_each') {
      written.push(...slotsAt(context, action.handle))
      continue
    }
    // FR-AUTO-083: a For each may write in any item of its list.
    const list = forEachRoot(action.list)
    for (const write of action.then) {
      const [name, field] = write.handle
        .split('.', 2)
        .map((part) => part.trim())
      if (name === action.item.trim() && field !== undefined)
        written.push(
          ...(members[list] ?? []).flatMap((member) =>
            member[field] ? [member[field]] : [],
          ),
        )
      else written.push(...slotsAt(context, write.handle))
    }
  }
  for (const slot of written) {
    if (
      !slot.document
        ? !pageWritable
        : !canWriteLocally(slot.document as DocumentId)
    )
      return false
  }
  return true
}

/**
 * How a write is told in a notice: by the variable it is, or, for an item
 * of a list a For each wrote, the list, the item's place, and its field
 * (`Tasks › Entry 2 › checked`, a field of an entry block of the page
 * included; FR-AUTO-054: by place, never by what it holds).
 */
function writeLabel(
  automation: Automation,
  members: Members,
  write: Write,
): string {
  for (const [name, list] of Object.entries(members)) {
    const handle = automation.context?.[name]
    if (handle?.kind !== 'list') continue
    for (const [index, member] of list.entries()) {
      const field = Object.entries(member).find(
        ([, slot]) =>
          slot.document === write.document &&
          slot.block === write.block &&
          slot.name === write.property,
      )?.[0]
      if (field === undefined) continue
      const place = handle.source?.kind === 'table' ? 'Row' : 'Entry'
      const fieldLabel =
        handle.source?.fields?.[field]?.trim() ||
        (field.startsWith('v_col_') || handle.source?.kind === 'table'
          ? 'Column'
          : field)
      return `${handle.source?.label ?? name} › ${place} ${index + 1} › ${fieldLabel}`
    }
  }
  return locationLabels(automation, [write])[0]
}

/**
 * `automation` as a run gathers its values: one stored with rules
 * resolved on the open page (DR-0074 package E4a); none when it cannot be.
 */
function resolvedOrNone(automation: Automation): Automation | null {
  const page = routingState.selectedId ?? ''
  try {
    return resolvedForRun(
      automation,
      page,
      automationValuesFor(automation, page, false).handles,
    )
  } catch {
    return null
  }
}

async function run(
  pageId: string,
  automationId: string,
  definition: Automation,
  changed: { document: string; changes: LocalChanges },
  isAborted: () => boolean = () => false,
): Promise<void> {
  if (isAborted()) return
  const startedAtMs = Date.now()
  const startedPerfMs =
    typeof performance !== 'undefined' ? performance.now() : startedAtMs
  const elapsedUs = (): number => {
    const now =
      typeof performance !== 'undefined' ? performance.now() : Date.now()
    return Math.max(0, Math.round((now - startedPerfMs) * 1_000))
  }
  const name = definition.name || 'An automation'
  // DR-0074 package E4a: one stored with rules runs by the values its page
  // resolves for it, named as the app names them; it gathers them as one
  // stored with WHEN, IF, and THEN does, by its derived values. Another
  // page's values it reads are resolved from that page as it is now (P2d);
  // one naming a page the member cannot read or a static target the member
  // cannot write is left alone without opening any page or saying a word.
  for (const other of Object.keys(otherPagesOf(definition, pageId))) {
    if (!canReadReference(other as DocumentId)) return
  }
  if (hasRules(definition)) {
    const pageWritable = isPageWritable()
    for (const rule of definition.rules ?? []) {
      if (
        isRecord(rule) &&
        !ruleActionsWritable(rule.then, pageId, pageWritable)
      )
        return
    }
  }
  let readError: unknown = null
  await readOtherPages([definition], pageId, true, (_other, error) => {
    readError ??= error
  })
  if (isAborted()) return
  if (readError) {
    const msg = errorText(readError)
    showError(`Automation “${name}” failed: ${msg}`)
    await persistClientTrace(
      pageId,
      automationId,
      makeFailedClientTrace(
        automationId,
        definition,
        startedAtMs,
        elapsedUs(),
        msg,
      ),
      isAborted,
    )
    return
  }
  const { handles, labels } = automationValuesFor(definition, pageId, false)
  let automation: Automation
  try {
    automation = resolvedForRun(definition, pageId, handles)
  } catch (error) {
    if (!isAborted()) {
      const msg = errorText(error)
      showError(`Automation “${name}” failed: ${msg}`)
      await persistClientTrace(
        pageId,
        automationId,
        makeFailedClientTrace(
          automationId,
          definition,
          startedAtMs,
          elapsedUs(),
          msg,
        ),
        isAborted,
      )
    }
    return
  }
  const onPage = changed.document === pageId
  // DR-0065, DR-0066: a list's members are the block's as it is when it
  // runs, and, for a change of the page, as they were before it.
  const {
    members,
    before: membersBefore,
    problem,
  } = membersOf(automation, onPage ? changed.changes.inside : {})
  if (problem) {
    if (!isAborted()) {
      showError(`Automation “${name}” failed: ${problem}`)
      await persistClientTrace(
        pageId,
        automationId,
        makeFailedClientTrace(
          automationId,
          definition,
          startedAtMs,
          elapsedUs(),
          problem,
        ),
        isAborted,
      )
    }
    return
  }
  if (!mayRun(definition, pageId, automation, members, membersBefore)) return
  try {
    // Each value once: a member may be in the list now and before.
    const slots = [
      ...new Map(
        slotsRead(automation, members, membersBefore).map((slot) => [
          slot.block
            ? `#${slot.block}|${slot.name}`
            : `${slot.document ?? ''}|${slot.name}`,
          slot,
        ]),
      ).values(),
    ]
    // Each document through a copy of its own, a few side by side.
    const documents = [...new Set(slots.map((slot) => slot.document ?? pageId))]
    const read = new Map<string, Record<string, unknown>>()
    for (let start = 0; start < documents.length; start += READS_AT_ONCE) {
      if (isAborted()) return
      const batch = documents.slice(start, start + READS_AT_ONCE)
      const properties = await Promise.all(
        batch.map((document) => readProperties(pageId, document)),
      )
      if (isAborted()) return
      for (const [index, document] of batch.entries())
        read.set(document, properties[index])
    }
    if (isAborted()) return
    const {
      properties: before,
      fields: fieldsBefore,
      labels: labelsBefore,
    } = changed.changes
    const crdt = pageDocumentState.crdt
    const blocks = new Map<string, Record<string, unknown> | null>()
    const blockOf = (block: string): Record<string, unknown> | null => {
      if (!blocks.has(block))
        blocks.set(block, crdt ? readBlock(crdt, block) : null)
      return blocks.get(block) ?? null
    }
    const field = (block: string, name: string): unknown =>
      blockOf(block)?.[name] ?? null
    // What a block's value was before the change: an entry's label is its
    // label in `text:labels` (DR-0068 (d)), any other (including a table row
    // with a column named `'label'`, DR-0060 Stage 3) is a field.
    const changedBefore = (
      slot: Slot,
    ): { changed: true; old: unknown } | null => {
      if (!slot.block) return null
      const block = slot.block
      const name = slot.name
      if (
        name === 'label' &&
        !slot.typed &&
        blockOf(block)?.type !== 'row' &&
        Object.hasOwn(labelsBefore, block)
      ) {
        return { changed: true, old: labelsBefore[block] ?? null }
      }
      return Object.hasOwn(fieldsBefore[block] ?? {}, name)
        ? { changed: true, old: fieldsBefore[block]?.[name] ?? null }
        : null
    }
    const stored = slots.map((slot) =>
      // DR-0066: a field of a block of the page, read from the page as
      // stored (the core reads an entry's label as the text it shows), and
      // as the change found it; a removed entry's from what it held.
      slot.block
        ? {
            block: slot.block,
            property: slot.name,
            value: field(slot.block, slot.name),
            ...((onPage && changedBefore(slot)) || {}),
          }
        : {
            ...(slot.document ? { document: slot.document } : {}),
            property: slot.name,
            value: read.get(slot.document ?? pageId)?.[slot.name] ?? null,
            // FR-AUTO-053: what the change that fired it replaced.
            ...((slot.document ?? pageId) === changed.document &&
            Object.hasOwn(before, slot.name)
              ? { changed: true, old: before[slot.name] ?? null }
              : {}),
          },
    )
    if (isAborted()) return
    const report = JSON.parse(
      runAutomation(
        JSON.stringify(definition),
        JSON.stringify(stored),
        JSON.stringify(members),
        JSON.stringify(membersBefore),
        // The core tells the trigger fired from the changed values (FR-AUTO-056).
        JSON.stringify({ kind: 'changed' }),
        Date.now(),
        pageId,
        JSON.stringify(handles),
        JSON.stringify(labels),
      ),
    ) as RunAutomationReport
    if (isAborted()) return
    // Idle: the change touched a watched value and fired no trigger (a
    // list that only lost an item, watched for getting one).
    if (report.outcome === 'idle') return
    if (report.outcome === 'skipped') {
      if (report.trace) {
        await persistClientTrace(pageId, automationId, report.trace, isAborted)
      }
      return
    }
    if (report.outcome === 'failed') {
      const msg = report.problems.map((problem) => problem.message).join('; ')
      showError(`Automation “${name}” failed: ${msg}`)
      await persistClientTrace(
        pageId,
        automationId,
        report.trace ??
          makeFailedClientTrace(
            automationId,
            definition,
            startedAtMs,
            elapsedUs(),
            msg,
          ),
        isAborted,
      )
      return
    }
    const byDocument = new Map<string, Write[]>()
    for (const write of report.writes) {
      const document = write.document ?? pageId
      byDocument.set(document, [...(byDocument.get(document) ?? []), write])
    }
    // Order other documents before `pageId` so `pageId`'s writes and trace can
    // commit atomically in a single CRDT update via `applyAutomationWritesWithTrace`
    // only after external writes succeed (`FR-AUTO-286`).
    const orderedEntries: Array<[string, Write[]]> = [
      ...[...byDocument.entries()].filter(([doc]) => doc !== pageId),
      ...(byDocument.has(pageId)
        ? [[pageId, byDocument.get(pageId) as Write[]] as [string, Write[]]]
        : []),
    ]
    // FR-AUTO-034: only what changed is told. Each document is written by
    // an update of its own: one that fails after others were written
    // leaves them, and says so (FR-AUTO-083).
    const written: Write[] = []
    let traceRecorded = false
    let owningWriteSkipped = false
    const changedLabels = (): string =>
      written.map((write) => writeLabel(automation, members, write)).join(', ')
    for (const [document, writes] of orderedEntries) {
      if (isAborted()) return
      try {
        const atomicTrace =
          document === pageId && report.trace
            ? { automationId, trace: report.trace }
            : undefined
        const result = await writeDocument(
          pageId,
          document,
          writes,
          isAborted,
          atomicTrace,
        )
        written.push(...result.changed)
        if (result.recordedTrace) traceRecorded = true
        if (document === pageId && result.skipped) owningWriteSkipped = true
      } catch (error) {
        if (isAborted()) return
        const msg = errorText(error)
        showError(
          written.length > 0
            ? `Automation “${name}” failed after it changed ${changedLabels()}: ${msg}`
            : `Automation “${name}” failed: ${msg}`,
        )
        await persistClientTrace(
          pageId,
          automationId,
          makeFailedClientTrace(
            automationId,
            definition,
            startedAtMs,
            elapsedUs(),
            msg,
            report.trace,
          ),
          isAborted,
        )
        return
      }
    }
    if (isAborted()) return
    if (!traceRecorded && !owningWriteSkipped && report.trace) {
      await persistClientTrace(pageId, automationId, report.trace, isAborted)
    }
    if (written.length > 0)
      showNotice(`Automation “${name}” changed ${changedLabels()}`)
  } catch (error) {
    if (!isAborted()) {
      const msg = errorText(error)
      showError(`Automation “${name}” failed: ${msg}`)
      await persistClientTrace(
        pageId,
        automationId,
        makeFailedClientTrace(
          automationId,
          definition,
          startedAtMs,
          elapsedUs(),
          msg,
        ),
        isAborted,
      )
    }
  }
}

/**
 * Runs, after the write that made them, the automations a device's own
 * changes to `document` trigger: for a change of the open page, those the
 * core left to the device (DR-0066; it ran the others inside the write);
 * for another document, the page's automations watching a property it
 * changed. `changes` holds each changed value as it was before. Not
 * awaited by the writer: a document the automation reads may be the one
 * that writer still holds.
 *
 * Honors each automation's configured `concurrency` policy (`FR-AUTO-274`,
 * `DR-0091`):
 * - `'single'` (default): runs sequentially FIFO on the shared single-run lane
 *   (also preserving `FR-AUTO-010` id ordering across default automations).
 * - `'parallel'`: launches overlapping triggers concurrently without waiting.
 * - `'abort_previous'`: cancels any in-flight run of that automation via a
 *   monotonic generation token before starting the new run so stale writes or
 *   notices never land.
 */
export function runAutomationsWatching(
  document: string,
  changes: LocalChanges,
): void {
  const pageId = routingState.selectedId
  if (!pageId) return
  const fired =
    document === pageId
      ? leftToDevice(changes.automations)
      : watching(document, Object.keys(changes.properties))
  if (fired.length === 0) return

  const track = (task: Promise<void>): void => {
    inFlight.add(task)
    void task.finally(() => {
      inFlight.delete(task)
    })
  }

  const singleFired: Fired[] = []
  for (const item of fired) {
    const policy = normalizeConcurrencyPolicy(item.automation.concurrency)
    if (policy === 'single') {
      singleFired.push(item)
      continue
    }
    if (policy === 'parallel') {
      track(run(pageId, item.id, item.automation, { document, changes }))
      continue
    }
    // `abort_previous`: bump generation so any earlier in-flight run stops
    // before executing stale evaluations or writes (`FR-AUTO-274`).
    const key = `${pageId}:${item.id}`
    const generation = (abortGeneration.get(key) ?? 0) + 1
    abortGeneration.set(key, generation)
    track(
      run(
        pageId,
        item.id,
        item.automation,
        { document, changes },
        () => abortGeneration.get(key) !== generation,
      ),
    )
  }

  if (singleFired.length > 0) {
    // One after another, in order of id, each reading what the ones before
    // it wrote (FR-AUTO-010), and after every run a change before this one
    // started: two changes in a row never read the same values.
    const next = singleQueue.then(async () => {
      for (const { id, automation } of singleFired) {
        await run(pageId, id, automation, { document, changes })
      }
    })
    singleQueue = next
    track(next)
  }
}

/** Sequential FIFO lane for `'single'` (default) automations; never rejects. */
let singleQueue: Promise<void> = Promise.resolve()

/** Monotonic cancellation token per `(pageId, automationId)` for `'abort_previous'`. */
const abortGeneration = new Map<string, number>()

/** Every currently scheduled or in-flight local automation run. */
const inFlight = new Set<Promise<void>>()

/** Resolves once every run asked for so far has settled across all policies. */
export async function automationRunsSettled(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.all([...inFlight])
  }
}

onLocalChanges(runAutomationsWatching)
