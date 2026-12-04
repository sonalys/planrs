import { type LocalChanges, onLocalChanges } from '@/lib/api/automationReports'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import { addsNothing } from '@/lib/api/socket'
import { errorText, parseSnapshot, runAutomation } from '@/lib/api/wasm'
import {
  type Automation,
  handleSlots,
  locationLabels,
  parseAutomations,
  type Slot,
  slotsAt,
  usesOtherDocuments,
} from '@/lib/models/automations'
import type { DocumentId } from '@/lib/models/ids'
import { accessState, canReadReference, canWriteLocally } from './access.svelte'
import { listMembers } from './automationValues.svelte'
import { showError, showNotice } from './notices.svelte'
import { pageDocumentState, refreshSnapshot, sendPageUpdate } from './pageDocument.svelte'
import { routingState } from './routing.svelte'
import { tableDataState } from './tableData.svelte'

/**
 * DR-0063, FR-AUTO-044: the device runs, beside a write it made, the open
 * page's automations that use values of other documents (its tables'
 * cells, its checklists' entries) and watch a value that write changed. The
 * core runs the ones that use only the page's own properties inside the
 * write itself. Each document is read from, and written through, a copy of
 * its own; what the automation writes runs nothing more (FR-AUTO-013).
 */

interface Write {
  document?: string
  /** A block of the page whose field `property` is (DR-0066). */
  block?: string
  property: string
  value: unknown
}

type Report =
  | { outcome: 'ran'; writes: Write[] }
  | { outcome: 'skipped'; condition: number }
  | { outcome: 'idle' }
  | { outcome: 'failed'; problems: Array<{ message: string }> }

/** The most items a list holds in a run (the core's `MAX_MEMBERS`). */
const MAX_MEMBERS = 1_000

/** How many documents a run reads at once. */
const READS_AT_ONCE = 8

/**
 * The members of an automation's lists as the page holds them now
 * (DR-0065), and why it cannot run, if it cannot: a list whose block the
 * page no longer holds (none of its members), or one with too many items
 * (it would read none of them).
 */
function membersOf(automation: Automation): {
  members: Record<string, Array<Record<string, Slot>>>
  problem?: string
} {
  const members: Record<string, Array<Record<string, Slot>>> = {}
  let problem: string | undefined
  for (const [name, handle] of Object.entries(automation.context ?? {})) {
    if (handle.kind !== 'list') continue
    const label = handle.source?.label ?? name
    const list = listMembers(handle)
    members[name] = list ?? []
    if (!list) problem ??= `its list ${label} is no longer on this page`
    else if (list.length > MAX_MEMBERS) problem ??= `its list ${label} holds more than ${MAX_MEMBERS} items`
  }
  return { members, problem }
}

/** The list variable a For each's list starts from, as the core reads it. */
function forEachRoot(list: string): string {
  return /^[\s(]*([A-Za-z_][A-Za-z0-9_]*)/.exec(list)?.[1] ?? ''
}

/** The values a path names: a list's field in each of its members. */
function slotsWatched(
  automation: Automation,
  members: Record<string, Array<Record<string, Slot>>>,
  path: string,
): Slot[] {
  const [name, field] = path.split('.', 2).map((part) => part.trim())
  if (automation.context?.[name]?.kind !== 'list') return slotsAt(automation.context ?? {}, path)
  return (members[name] ?? []).flatMap((member) =>
    Object.entries(member)
      .filter(([key]) => field === undefined || key === field)
      .map(([, slot]) => slot),
  )
}

/**
 * The open page's automations that use other documents and watch one of
 * `properties` of `document`, each with the handle that fired it.
 */
function watching(
  pageId: string,
  document: string,
  properties: readonly string[],
): Array<{ id: string; automation: Automation; handle: string }> {
  const crdt = pageDocumentState.crdt
  if (!crdt) return []
  const fired: Array<{ id: string; automation: Automation; handle: string }> = []
  for (const [id, automation] of parseAutomations(crdt.automations())) {
    if (automation.enabled === false || !usesOtherDocuments(automation)) continue
    // A list that is gone watches nothing; one with too many items fires,
    // and its run says why.
    const { members } = membersOf(automation)
    for (const trigger of automation.when ?? []) {
      if (trigger.kind === 'schedule') continue
      const watched = slotsWatched(automation, members, trigger.handle).some(
        (slot) => (slot.document ?? pageId) === document && properties.includes(slot.name),
      )
      if (!watched) continue
      fired.push({ id, automation, handle: trigger.handle })
      break
    }
  }
  return fired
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

/** Writes a document's part of a run; answers whether anything changed. */
async function writeDocument(pageId: string, document: string, writes: Write[]): Promise<boolean> {
  const json = JSON.stringify(
    writes.map(({ block, property, value }) => ({ ...(block ? { block } : {}), property, value })),
  )
  const crdt = pageDocumentState.crdt
  if (document === pageId) {
    if (!crdt || routingState.selectedId !== pageId) return false
    const update = crdt.applyAutomationWrites(json)
    if (addsNothing(update)) return false
    sendPageUpdate(update)
    refreshSnapshot()
    return true
  }
  let changed = false
  await withDocumentSocket(document as DocumentId, (copy, socket) => {
    const update = copy.applyAutomationWrites(json)
    if (addsNothing(update)) return
    socket.sendUpdate(update)
    changed = true
  })
  if (!changed) return false
  // A table shows its cells from what it last read: show the new ones now.
  const shown = tableDataState.tableDocValues[document as DocumentId]
  if (shown) {
    const next = { ...shown }
    for (const { property, value } of writes) {
      if (value === null) delete next[property]
      else next[property] = value
    }
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [document]: next,
    }
  }
  return true
}

/**
 * Whether the member may run it: reads every document it reads and writes
 * every document it writes, the page through its open, writable copy. One
 * that the member may not run is left alone, without a word.
 */
function mayRun(
  automation: Automation,
  members: Record<string, Array<Record<string, Slot>>>,
): boolean {
  const context = automation.context ?? {}
  const pageWritable =
    accessState.pageCanWrite && !accessState.pageSchemaBlocked && !!pageDocumentState.socket
  const read = [
    ...Object.values(context).flatMap((handle) => handleSlots(handle).map(({ slot }) => slot)),
    ...Object.values(members).flatMap((list) => list.flatMap((member) => Object.values(member))),
  ]
  for (const slot of read) {
    if (slot.document && !canReadReference(slot.document as DocumentId)) return false
  }
  const written: Slot[] = []
  for (const action of automation.then ?? []) {
    if (action.kind !== 'for_each') {
      written.push(...slotsAt(context, action.handle))
      continue
    }
    // FR-AUTO-083: a For each may write in any item of its list.
    const list = forEachRoot(action.list)
    for (const write of action.then) {
      const [name, field] = write.handle.split('.', 2).map((part) => part.trim())
      if (name === action.item.trim() && field !== undefined)
        written.push(...(members[list] ?? []).flatMap((member) => (member[field] ? [member[field]] : [])))
      else written.push(...slotsAt(context, write.handle))
    }
  }
  for (const slot of written) {
    if (!slot.document ? !pageWritable : !canWriteLocally(slot.document as DocumentId)) return false
  }
  return true
}

/**
 * How a write is told in a notice: by the variable it is, or, for an item
 * of a list a For each wrote, the list, the item's place, and its field
 * (FR-AUTO-054: by place, never by what it holds).
 */
function writeLabel(
  automation: Automation,
  members: Record<string, Array<Record<string, Slot>>>,
  write: Write,
): string {
  for (const [name, list] of Object.entries(members)) {
    const handle = automation.context?.[name]
    if (handle?.kind !== 'list') continue
    for (const [index, member] of list.entries()) {
      const field = Object.entries(member).find(
        ([, slot]) =>
          slot.document === write.document && slot.block === write.block && slot.name === write.property,
      )?.[0]
      if (field === undefined) continue
      const place = handle.source?.kind === 'table' ? 'Row' : 'Entry'
      return `${handle.source?.label ?? name} › ${place} ${index + 1} › ${handle.source?.fields?.[field] ?? field}`
    }
  }
  return locationLabels(automation, [write])[0]
}

async function run(
  pageId: string,
  automation: Automation,
  handle: string,
  changed: { document: string; changes: LocalChanges },
): Promise<void> {
  const name = automation.name || 'An automation'
  // DR-0065: a list's members are the block's as it is when it runs.
  const { members, problem } = membersOf(automation)
  if (problem) {
    showError(`Automation “${name}” failed: ${problem}`)
    return
  }
  if (!mayRun(automation, members)) return
  try {
    const slots = [
      ...Object.values(automation.context ?? {}).flatMap((entry) =>
        handleSlots(entry).map(({ slot }) => slot),
      ),
      ...Object.values(members).flatMap((list) => list.flatMap((member) => Object.values(member))),
    ]
    // Each document through a copy of its own, a few side by side.
    const documents = [...new Set(slots.map((slot) => slot.document ?? pageId))]
    const read = new Map<string, Record<string, unknown>>()
    for (let start = 0; start < documents.length; start += READS_AT_ONCE) {
      const batch = documents.slice(start, start + READS_AT_ONCE)
      const properties = await Promise.all(batch.map((document) => readProperties(pageId, document)))
      for (const [index, document] of batch.entries()) read.set(document, properties[index])
    }
    const { properties: before, fields: fieldsBefore } = changed.changes
    const blocks = new Map<string, Record<string, unknown> | null>()
    const field = (block: string, name: string): unknown => {
      if (!blocks.has(block)) {
        const read = pageDocumentState.crdt?.block(block)
        blocks.set(block, read ? (JSON.parse(read) as Record<string, unknown> | null) : null)
      }
      return blocks.get(block)?.[name] ?? null
    }
    const stored = slots.map((slot) =>
      // DR-0066: a field of a block of the page, read from the page.
      slot.block
        ? {
            block: slot.block,
            property: slot.name,
            value: field(slot.block, slot.name),
            ...(changed.document === pageId && Object.hasOwn(fieldsBefore[slot.block] ?? {}, slot.name)
              ? { changed: true, old: fieldsBefore[slot.block]?.[slot.name] ?? null }
              : {}),
          }
        : {
            ...(slot.document ? { document: slot.document } : {}),
            property: slot.name,
            value: read.get(slot.document ?? pageId)?.[slot.name] ?? null,
            // FR-AUTO-053: what the change that fired it replaced.
            ...((slot.document ?? pageId) === changed.document && Object.hasOwn(before, slot.name)
              ? { changed: true, old: before[slot.name] ?? null }
              : {}),
          },
    )
    const report = JSON.parse(
      runAutomation(
        JSON.stringify(automation),
        JSON.stringify(stored),
        JSON.stringify(members),
        '{}',
        JSON.stringify({ kind: 'changed', handle }),
        Date.now(),
      ),
    ) as Report
    // Idle: the change touched a watched value and fired no trigger (a
    // list that only lost an item, watched for getting one).
    if (report.outcome === 'skipped' || report.outcome === 'idle') return
    if (report.outcome === 'failed') {
      showError(
        `Automation “${name}” failed: ${report.problems.map((problem) => problem.message).join('; ')}`,
      )
      return
    }
    const byDocument = new Map<string, Write[]>()
    for (const write of report.writes) {
      const document = write.document ?? pageId
      byDocument.set(document, [...(byDocument.get(document) ?? []), write])
    }
    // FR-AUTO-034: only what changed is told. Each document is written by
    // an update of its own: one that fails after others were written
    // leaves them, and says so (FR-AUTO-083).
    const written: Write[] = []
    const changedLabels = (): string =>
      written.map((write) => writeLabel(automation, members, write)).join(', ')
    for (const [document, writes] of byDocument) {
      try {
        if (await writeDocument(pageId, document, writes)) written.push(...writes)
      } catch (error) {
        showError(
          written.length > 0
            ? `Automation “${name}” failed after it changed ${changedLabels()}: ${errorText(error)}`
            : `Automation “${name}” failed: ${errorText(error)}`,
        )
        return
      }
    }
    if (written.length > 0) showNotice(`Automation “${name}” changed ${changedLabels()}`)
  } catch (error) {
    showError(`Automation “${name}” failed: ${errorText(error)}`)
  }
}

/**
 * Runs, after the write that made them, the automations a device's own
 * changes to `document` trigger: those watching a property it changed, and
 * those of the page the core left to the device (DR-0066); `changes` holds
 * each changed value as it was before. Not awaited by the writer: a
 * document the automation reads may be the one that writer still holds.
 */
export function runAutomationsWatching(document: string, changes: LocalChanges): void {
  const pageId = routingState.selectedId
  if (!pageId) return
  const fired = watching(pageId, document, Object.keys(changes.properties))
  if (document === pageId && changes.automations.length > 0) {
    for (const [id, automation] of parseAutomations(pageDocumentState.crdt?.automations() ?? '{}')) {
      if (!changes.automations.includes(id) || fired.some((entry) => entry.id === id)) continue
      const trigger = automation.when?.find((entry) => entry.kind !== 'schedule')
      if (trigger) fired.push({ id, automation, handle: trigger.handle })
    }
    fired.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  }
  if (fired.length === 0) return
  // One after another, in order of id, each reading what the ones before
  // it wrote (FR-AUTO-010), and after every run a change before this one
  // started: two changes in a row never read the same values.
  queue = queue.then(async () => {
    for (const { automation, handle } of fired)
      await run(pageId, automation, handle, { document, changes })
  })
}

/** The runs still to make, one after another; a run never rejects. */
let queue: Promise<void> = Promise.resolve()

/** Resolves once every run asked for so far was made. */
export function automationRunsSettled(): Promise<void> {
  return queue
}

onLocalChanges(runAutomationsWatching)
