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
  resolvePollDeadlineJson,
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
import { commentBodyPlainText } from '@/lib/models/page/comments'
import {
  evaluateRecurringTask,
  isRecurringCompletionBlock,
  isRecurringTaskBlock,
  normalizeRecurringTask,
} from '@/lib/models/page/recurring'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import {
  accessState,
  canReadReference,
  canWriteLocally,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import {
  automationGroupMembers,
  automationUserNames,
} from '@/lib/app/core/automationUsers'
import {
  documentsState,
  isDocumentTrashed,
} from '@/lib/app/core/documents.svelte'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import { nextRecurringOccurrence } from '@/lib/app/page/blockRecurring.svelte'
import {
  automationValuesFor,
  otherPagesOf,
  readOtherPages,
  resolvedForRun,
} from './automationHandles'
import { entryMember, listMembers } from './automationValues'
import { showError, showNotice } from '@/lib/app/core/notices.svelte'
import { recordOfflineAutomationNotifications } from '@/lib/app/workspace/notifications.svelte'
import {
  pageDocumentState,
  refreshSnapshot,
  sendPageTraceUpdate,
  sendPageUpdate,
} from '@/lib/app/page/pageDocument.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { tableDataState } from '@/lib/app/page/tableData.svelte'

type Write = AutomationWrite

const MAX_MEMBERS = 1_000

const READS_AT_ONCE = 8

type Members = Record<string, Array<Record<string, Slot>>>

type Inside = LocalChanges['inside']

function shownType(
  id: string,
  crdt: WasmCrdtDocument | null = pageDocumentState.crdt,
): string | undefined {
  const block = crdt ? readBlock(crdt, id) : null
  return block ? (typeof block.type === 'string' ? block.type : '') : undefined
}

const ENTRY_FIELD_NAMES = new Set(['checked', 'label', 'indent'])

function resolvePollDeadlineUtc(
  pollCfg: Record<string, unknown> | null,
  readPropsFor: (docId: string) => Record<string, unknown> | undefined,
): string | null {
  if (!pollCfg) return null
  const propsByDoc: Record<string, Record<string, unknown>> = {}
  const deadlineRef = isRecord(pollCfg.deadlineRef) ? pollCfg.deadlineRef : null
  if (deadlineRef && typeof deadlineRef.$ref === 'string') {
    const refDoc = deadlineRef.$ref.trim()
    if (refDoc) {
      const targetProps = readPropsFor(refDoc)
      if (targetProps) {
        propsByDoc[refDoc] = targetProps
      }
    }
  }
  return JSON.parse(
    resolvePollDeadlineJson(JSON.stringify(pollCfg), JSON.stringify(propsByDoc)),
  ) as string | null
}

function misnamedBlock(
  automation: Automation,
  crdt: WasmCrdtDocument | null = pageDocumentState.crdt,
): string | undefined {
  const context = Object.entries(automation.context ?? {})
  for (const [name, handle] of context) {
    if (handle.kind !== 'list' || !handle.in_page) continue
    const list = handle.source?.label ?? name
    const expected =
      handle.source?.kind === 'table'
        ? 'table'
        : handle.source?.kind === 'comments'
          ? 'comments'
          : handle.source?.kind === 'recurring'
            ? 'recurring'
            : 'checklist'
    const type = shownType(handle.block.trim(), crdt)
    if (type === undefined)
      return `its list ‘${list}’ is no longer on this page`
    if (type !== expected)
      return `its list ‘${list}’ names no ${expected} of this page`
  }
  for (const [name, handle] of context) {
    const pollHandle =
      handle.source?.kind === 'poll' || handle.source?.kind === 'poll_field'
    const recurringTaskHandle =
      handle.source?.kind === 'recurring_task' ||
      handle.source?.kind === 'recurring_task_field'
    const rowHandle =
      handle.source?.kind === 'row' || handle.source?.kind === 'cell'
    for (const { slot } of handleSlots(handle)) {
      const id = slot.block?.trim()
      if (!id) continue
      const label = handle.source?.label ?? name
      const block = crdt ? readBlock(crdt, id) : null
      if (pollHandle) {
        if (!block) return `its poll ‘${label}’ is no longer on this page`
        if (block.type !== 'poll')
          return `its poll ‘${label}’ names no poll of this page`
        continue
      }
      if (recurringTaskHandle) {
        if (!block)
          return `its recurring task ‘${label}’ is no longer on this page`
        if (block.type !== 'recurring_task')
          return `its recurring task ‘${label}’ names no recurring task of this page`
        continue
      }
      const isRow =
        rowHandle ||
        slot.typed === true ||
        !ENTRY_FIELD_NAMES.has(slot.name.trim())
      if (!block) {
        return isRow
          ? `its row ‘${label}’ is no longer on this page`
          : `its entry ‘${label}’ is no longer on this page`
      }
      const parent = typeof block.parent === 'string' ? block.parent : ''
      if (isRow) {
        if (
          block.type !== 'row' ||
          !parent ||
          shownType(parent, crdt) !== 'table'
        )
          return `its row ‘${label}’ names no row of a table of this page`
      } else if (
        block.type !== 'entry' ||
        !parent ||
        shownType(parent, crdt) !== 'checklist'
      ) {
        return `its entry ‘${label}’ names no entry of a checklist of this page`
      }
    }
  }
  return undefined
}

function membersOf(
  automation: Automation,
  inside: Inside = {},
  crdt: WasmCrdtDocument | null = pageDocumentState.crdt,
  allowPageSections = true,
  fieldsBefore: LocalChanges['fields'] = {},
  blocksBefore: NonNullable<LocalChanges['blocks']> = {},
): { members: Members; before: Members; problem?: string } {
  const members: Members = {}
  const before: Members = {}
  let problem = misnamedBlock(automation, crdt)
  const wasCommentDeleted = (id: string): boolean => {
    const prevFields = fieldsBefore[id]
    if (prevFields && Object.hasOwn(prevFields, 'deleted')) {
      return prevFields.deleted === true
    }
    const prevBlock = blocksBefore[id]
    if (isRecord(prevBlock) && Object.hasOwn(prevBlock, 'deleted')) {
      return prevBlock.deleted === true
    }
    return (crdt ? readBlock(crdt, id)?.deleted : undefined) === true
  }
  for (const [name, handle] of Object.entries(automation.context ?? {})) {
    if (handle.kind !== 'list') continue
    const label = handle.source?.label ?? name
    if (handle.in_page) {
      const block = handle.block.trim()
      const expectedParent =
        handle.source?.kind === 'table'
          ? 'table'
          : handle.source?.kind === 'comments'
            ? 'comments'
            : handle.source?.kind === 'recurring'
              ? 'recurring'
              : 'checklist'
      const expectedMember =
        expectedParent === 'table'
          ? 'row'
          : expectedParent === 'comments'
            ? 'comment'
            : expectedParent === 'recurring'
              ? 'recurring_task'
              : 'entry'
      const lying =
        crdt && shownType(block, crdt) === expectedParent
          ? readBlocksInside(crdt, block)
          : []
      const held = lying.filter((child) =>
        expectedMember === 'entry'
          ? isEntryBlock(child)
          : expectedMember === 'comment'
            ? child.type === 'comment' && child.deleted !== true
            : expectedMember === 'recurring_task'
              ? isRecurringTaskBlock(child)
              : child.type === 'row',
      )
      const was = inside[block]?.filter(
        (entry) =>
          (entry as { type?: unknown }).type === expectedMember &&
          (expectedMember !== 'comment' || !wasCommentDeleted(entry.id)),
      )
      members[name] = held.map((entry) => entryMember(handle.fields, entry))
      before[name] = (was ?? held).map((entry) =>
        entryMember(handle.fields, entry),
      )
      if (held.length > MAX_MEMBERS)
        problem ??= `its list ${label} holds more than ${MAX_MEMBERS} items`
      continue
    }
    const list = allowPageSections ? listMembers(handle) : null
    members[name] = list ?? []
    const block = handle.block.trim()
    const expectedMember =
      handle.source?.kind === 'table'
        ? 'row'
        : handle.source?.kind === 'comments'
          ? 'comment'
          : handle.source?.kind === 'recurring'
            ? 'recurring_task'
            : 'entry'
    const was = inside[block]?.filter((child) => {
      const kind = (child as { type?: unknown }).type
      return (
        kind === expectedMember &&
        (expectedMember !== 'comment' || !wasCommentDeleted(child.id))
      )
    })
    before[name] = was
      ? was.map((entry) => entryMember(handle.fields, entry))
      : members[name]
    if (!list) problem ??= `its list ${label} is no longer on this page`
    else if (list.length > MAX_MEMBERS)
      problem ??= `its list ${label} holds more than ${MAX_MEMBERS} items`
  }
  return { members, before, problem }
}

function forEachRoot(list: string): string {
  return /^[\s(]*([A-Za-z_][A-Za-z0-9_]*)/.exec(list)?.[1] ?? ''
}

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

interface Fired {
  id: string
  automation: Automation
}

function watching(document: string, properties: readonly string[]): Fired[] {
  const crdt = pageDocumentState.crdt
  if (!crdt) return []
  const docLower = document.trim().toLowerCase()
  const readableRef = canReadReference(document as DocumentId)
  const fired: Fired[] = []
  for (const [id, stored] of parseAutomations(crdt.automations())) {
    if (stored.enabled === false) continue
    const automation = resolvedOrNone(stored)
    if (!automation) continue
    const watchesLinkedPollDeadline =
      readableRef &&
      (automation.when ?? []).some((trigger) => {
        if (trigger.kind !== 'changed') return false
        const [handleName, fieldName] = trigger.handle
          .split('.', 2)
          .map((part) => part.trim())
        const handle = automation.context?.[handleName]
        if (!handle) return false
        const isPollDeadlineWatch =
          (handle.source?.kind === 'poll' &&
            (fieldName === undefined || fieldName === 'deadline')) ||
          (handle.source?.kind === 'poll_field' &&
            handle.kind === 'property' &&
            handle.name === 'deadline')
        if (!isPollDeadlineWatch) return false
        const pollBlockId =
          handle.source?.block ??
          (handle.kind === 'property' ? handle.block : undefined)
        if (!pollBlockId) return false
        const rawPoll = readBlock(crdt, pollBlockId)?.poll
        const deadlineRef =
          isRecord(rawPoll) && isRecord(rawPoll.deadlineRef)
            ? rawPoll.deadlineRef
            : null
        if (
          !deadlineRef ||
          typeof deadlineRef.$ref !== 'string' ||
          typeof deadlineRef.property !== 'string'
        ) {
          return false
        }
        const rootProp = deadlineRef.property.trim().split('.')[0]?.trim() ?? ''
        return (
          deadlineRef.$ref.trim().toLowerCase() === docLower &&
          rootProp !== '' &&
          properties.includes(rootProp)
        )
      })
    if (watchesLinkedPollDeadline) {
      fired.push({ id, automation: stored })
      continue
    }
    if (!usesOtherDocuments(automation)) continue
    const { members } = membersOf(automation)
    const watched = (automation.when ?? []).some(
      (trigger) =>
        trigger.kind !== 'schedule' &&
        slotsWatched(automation, members, trigger.handle).some(
          (slot) =>
            (slot.document ?? '').trim().toLowerCase() === docLower &&
            properties.includes(slot.name),
        ),
    )
    if (watched) fired.push({ id, automation: stored })
  }
  return fired
}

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

const RECURRING_TASK_CRDT_FIELDS: Readonly<Record<string, string>> = {
  title: 'title',
  schedule: 'schedule',
  schedule_mode: 'scheduleMode',
  rotation_mode: 'rotationMode',
  pool_mode: 'poolMode',
  assignees: 'assignees',
  rotate_after: 'rotateAfter',
}

function storedAt(copy: WasmCrdtDocument, writes: readonly Write[]): string[] {
  const properties = parseSnapshot(copy).properties
  const blocks = new Map<string, Record<string, unknown> | null>()
  return writes.map(
    ({
      block,
      property,
      append_entry,
      append_comment,
      replace_checklist,
      replace_table,
      set_poll_closed,
      append_recurring_task,
    }) => {
      if (!block) return JSON.stringify(properties[property] ?? null)
      if (append_entry || append_comment || append_recurring_task) {
        return String(readBlocksInside(copy, block).length)
      }
      if (replace_checklist || replace_table) {
        return JSON.stringify(readBlocksInside(copy, block))
      }
      if (!blocks.has(block)) blocks.set(block, readBlock(copy, block))
      const rec = blocks.get(block)
      if (set_poll_closed) {
        const poll = isRecord(rec?.poll) ? rec.poll : null
        return JSON.stringify(Boolean(poll?.closed))
      }
      if (rec?.type === 'recurring_task') {
        const crdtKey = RECURRING_TASK_CRDT_FIELDS[property] ?? property
        return JSON.stringify(rec[crdtKey] ?? null)
      }
      return JSON.stringify(rec?.[property] ?? null)
    },
  )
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
    try {
      const update = recordAutomationTrace(crdt, automationId, normalized)
      if (!addsNothing(update)) sendPageTraceUpdate(update)
    } catch {}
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
  }
}

async function writeDocument(
  pageId: string,
  document: string,
  writes: Write[],
  isAborted: () => boolean = () => false,
  atomicTrace?: { automationId: string; trace: AutomationTrace },
): Promise<{ changed: Write[]; recordedTrace: boolean; skipped?: boolean }> {
  if (isAborted()) return { changed: [], recordedTrace: false, skipped: true }
  const payload = writes.map(
    ({
      block,
      property,
      value,
      append_entry,
      replace_checklist,
      replace_table,
      append_comment,
      set_poll_closed,
      append_recurring_task,
    }) => ({
      ...(block ? { block } : {}),
      property,
      value,
      ...(append_entry ? { append_entry } : {}),
      ...(replace_checklist ? { replace_checklist } : {}),
      ...(replace_table ? { replace_table } : {}),
      ...(append_comment ? { append_comment } : {}),
      ...(set_poll_closed ? { set_poll_closed } : {}),
      ...(append_recurring_task ? { append_recurring_task } : {}),
    }),
  )
  const json = JSON.stringify(payload)
  const actorId =
    authState.session?.user_id ?? authState.currentUserSummary?.id ?? null
  const apply = (
    copy: WasmCrdtDocument,
    withTrace?: { automationId: string; trace: AutomationTrace },
  ): { update: Uint8Array; changed: Write[]; recordedTrace: boolean } => {
    copy.setActorId?.(actorId)
    copy.setAutomationUsers?.(JSON.stringify(automationUserNames()))
    copy.setAutomationGroups?.(JSON.stringify(automationGroupMembers()))
    const before = storedAt(copy, writes)
    const update = withTrace
      ? applyAutomationWritesWithTrace(copy, payload, withTrace.automationId, {
          ...withTrace.trace,
          automation_id: withTrace.automationId,
          origin: 'client',
        })
      : copy.applyAutomationWrites(json)
    if (addsNothing(update)) {
      return { update, changed: [], recordedTrace: false }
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

function isOwningPageWritable(pageId: string): boolean {
  return routingState.selectedId === pageId
    ? isPageWritable()
    : canWriteLocally(pageId as DocumentId)
}

function mayRun(
  definition: Automation,
  pageId: string,
  automation: Automation,
  members: Members,
  before: Members,
): boolean {
  const context = automation.context ?? {}
  const pageWritable = isOwningPageWritable(pageId)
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
    if (action.kind === 'call') continue
    if (action.kind !== 'for_each') {
      written.push(...slotsAt(context, action.handle))
      continue
    }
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

function writeLabel(
  automation: Automation,
  members: Members,
  write: Write,
): string {
  if ((write.append_comment || write.append_recurring_task) && write.block) {
    for (const [name, handle] of Object.entries(automation.context ?? {})) {
      if (handle.kind === 'list' && handle.block.trim() === write.block) {
        return handle.source?.label ?? name
      }
    }
  }
  if (write.set_poll_closed && write.block) {
    for (const [name, handle] of Object.entries(automation.context ?? {})) {
      if (
        (handle.source?.kind === 'poll' ||
          handle.source?.kind === 'poll_field') &&
        handleSlots(handle).some(({ slot }) => slot.block === write.block)
      ) {
        return handle.source.kind === 'poll_field'
          ? handle.source.label
          : `${handle.source.label || name} › Closed`
      }
    }
  }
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
      const place =
        handle.source?.kind === 'table'
          ? 'Row'
          : handle.source?.kind === 'comments'
            ? 'Comment'
            : handle.source?.kind === 'recurring'
              ? 'Task'
              : 'Entry'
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
  const owningDocId = tryDocumentId(pageId)
  if (isAborted() || (owningDocId !== null && isDocumentTrashed(owningDocId)))
    return
  const startedAtMs = Date.now()
  const startedPerfMs =
    typeof performance !== 'undefined' ? performance.now() : startedAtMs
  const elapsedUs = (): number => {
    const now =
      typeof performance !== 'undefined' ? performance.now() : Date.now()
    return Math.max(0, Math.round((now - startedPerfMs) * 1_000))
  }
  const name = definition.name || 'An automation'
  for (const other of Object.keys(otherPagesOf(definition, pageId))) {
    const otherDocId = tryDocumentId(other)
    if (otherDocId && isDocumentTrashed(otherDocId)) return
    if (!canReadReference(other as DocumentId)) return
  }
  if (hasRules(definition)) {
    const pageWritable = isOwningPageWritable(pageId)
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
  const onPage =
    changed.document.trim().toLowerCase() === pageId.trim().toLowerCase()
  const readOwnerSnapshot = (ownerCrdt: WasmCrdtDocument | null, onSelected: boolean) => {
    const resolvedValues = automationValuesFor(
      definition,
      pageId,
      false,
      ownerCrdt,
    )
    let resolvedAutomation: Automation | null = null
    let resolveError: unknown = null
    try {
      resolvedAutomation = resolvedForRun(
        definition,
        pageId,
        resolvedValues.handles,
      )
    } catch (error) {
      resolveError = error
    }
    const memberInfo = resolvedAutomation
      ? membersOf(
          resolvedAutomation,
          onPage ? changed.changes.inside : {},
          ownerCrdt,
          onSelected,
          onPage ? changed.changes.fields : {},
          onPage ? (changed.changes.blocks ?? {}) : {},
        )
      : null
    const ownerBlocks = new Map<string, Record<string, unknown> | null>()
    const ownerChildren = new Map<string, CoreBlock[]>()
    if (!onSelected && ownerCrdt && resolvedAutomation) {
      const cacheBlock = (blockId: string | undefined): void => {
        if (blockId && !ownerBlocks.has(blockId)) {
          ownerBlocks.set(blockId, readBlock(ownerCrdt, blockId))
        }
      }
      const cacheChildren = (blockId: string | undefined): void => {
        if (!blockId || ownerChildren.has(blockId)) return
        cacheBlock(blockId)
        const kids = readBlocksInside(ownerCrdt, blockId)
        ownerChildren.set(blockId, kids)
        for (const k of kids) {
          cacheBlock(k.id)
        }
      }
      for (const handle of Object.values(resolvedAutomation.context ?? {})) {
        const needsChildren =
          handle.source?.kind === 'poll' ||
          handle.source?.kind === 'poll_field' ||
          handle.source?.kind === 'recurring_task' ||
          handle.source?.kind === 'recurring_task_field'
        for (const { slot: s } of handleSlots(handle)) {
          cacheBlock(s.block)
          if (needsChildren) cacheChildren(s.block)
        }
      }
      if (memberInfo) {
        for (const [mName, handle] of Object.entries(
          resolvedAutomation.context ?? {},
        )) {
          const isRecurringList =
            handle.kind === 'list' && handle.source?.kind === 'recurring'
          for (const list of [
            memberInfo.members[mName],
            memberInfo.before[mName],
          ]) {
            for (const member of list ?? []) {
              for (const s of Object.values(member)) {
                cacheBlock(s.block)
                if (isRecurringList) cacheChildren(s.block)
              }
            }
          }
        }
      }
    }
    return {
      ...resolvedValues,
      resolvedAutomation,
      resolveError,
      memberInfo,
      ownerBlocks,
      ownerChildren,
    }
  }
  let ownerSnapshot: ReturnType<typeof readOwnerSnapshot>
  if (routingState.selectedId === pageId) {
    ownerSnapshot = readOwnerSnapshot(pageDocumentState.crdt, true)
  } else if (canReadReference(pageId as DocumentId)) {
    let captured: ReturnType<typeof readOwnerSnapshot> | null = null
    try {
      await withDocumentSocket(pageId as DocumentId, (copy) => {
        captured = readOwnerSnapshot(copy, false)
      })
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
    ownerSnapshot = captured ?? readOwnerSnapshot(null, false)
  } else {
    ownerSnapshot = readOwnerSnapshot(null, false)
  }
  if (isAborted()) return
  const { handles, labels, ownerBlocks, ownerChildren } = ownerSnapshot
  if (ownerSnapshot.resolveError || !ownerSnapshot.resolvedAutomation || !ownerSnapshot.memberInfo) {
    if (!isAborted() && ownerSnapshot.resolveError) {
      const msg = errorText(ownerSnapshot.resolveError)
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
  const automation = ownerSnapshot.resolvedAutomation
  const { members, before: membersBefore, problem } = ownerSnapshot.memberInfo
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
    const {
      properties: before,
      fields: fieldsBefore,
      labels: labelsBefore,
      inside: insideBefore,
      blocks: blocksBefore = {},
    } = changed.changes
    const currentCrdt = (): WasmCrdtDocument | null =>
      routingState.selectedId === pageId ? pageDocumentState.crdt : null
    const blocks = new Map<string, Record<string, unknown> | null>(ownerBlocks)
    const blockOf = (block: string): Record<string, unknown> | null => {
      if (!blocks.has(block)) {
        const live = currentCrdt()
        blocks.set(block, live ? readBlock(live, block) : null)
      }
      return blocks.get(block) ?? null
    }
    const childrenOf = (block: string): CoreBlock[] => {
      const live = currentCrdt()
      if (live) return readBlocksInside(live, block)
      return ownerChildren.get(block) ?? []
    }
    const pollBlockIds = new Set<string>()
    for (const handle of Object.values(automation.context ?? {})) {
      if (
        handle.source?.kind === 'poll' ||
        handle.source?.kind === 'poll_field'
      ) {
        for (const { slot: s } of handleSlots(handle)) {
          if (s.block) pollBlockIds.add(s.block)
        }
      }
    }
    const pollRefDocs: string[] = []
    const collectPollRefDoc = (
      record: Record<string, unknown> | null,
    ): void => {
      const rawPoll = isRecord(record?.poll) ? record.poll : null
      const deadlineRef =
        rawPoll && isRecord(rawPoll.deadlineRef) ? rawPoll.deadlineRef : null
      const refDoc =
        deadlineRef && typeof deadlineRef.$ref === 'string'
          ? deadlineRef.$ref.trim()
          : ''
      if (
        refDoc &&
        refDoc.toLowerCase() !== pageId.toLowerCase() &&
        canReadReference(refDoc as DocumentId)
      ) {
        pollRefDocs.push(refDoc)
      }
    }
    for (const pollId of pollBlockIds) {
      collectPollRefDoc(blockOf(pollId))
      if (onPage && Object.hasOwn(blocksBefore, pollId)) {
        collectPollRefDoc(
          isRecord(blocksBefore[pollId]) ? blocksBefore[pollId] : null,
        )
      }
    }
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
    const documents = [
      ...new Set([
        ...slots.map((slot) => slot.document ?? pageId),
        ...pollRefDocs,
      ]),
    ]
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

    const commentBlockIds = new Set<string>()
    for (const [handleName, handle] of Object.entries(
      automation.context ?? {},
    )) {
      if (
        handle.kind === 'list' &&
        handle.in_page &&
        handle.source?.kind === 'comments'
      ) {
        for (const list of [members[handleName], membersBefore[handleName]]) {
          for (const member of list ?? []) {
            for (const s of Object.values(member)) {
              if (s.block) commentBlockIds.add(s.block)
            }
          }
        }
      }
    }
    const synthesized = new Map<
      string,
      { value: unknown; changed?: true; old?: unknown }
    >()
    const setSynth = (
      blockId: string,
      prop: string,
      value: unknown,
      prev?: { changed: true; old: unknown } | null,
    ): void => {
      synthesized.set(`${blockId}|${prop}`, {
        value,
        ...(prev ? { changed: true, old: prev.old } : {}),
      })
    }
    for (const cid of commentBlockIds) {
      const raw = blockOf(cid)
      const strField = (k: string): string | null =>
        raw && typeof raw[k] === 'string' ? raw[k] : null
      const likes = new Set<string>()
      const dislikes = new Set<string>()
      const reactions = new Map<string, Set<string>>()
      if (raw) {
        for (const [k, v] of Object.entries(raw)) {
          if (v !== true) continue
          if (k.startsWith('like:') && k.length > 5) {
            likes.add(k.slice(5))
          } else if (k.startsWith('dislike:') && k.length > 8) {
            dislikes.add(k.slice(8))
          } else if (k.startsWith('react:')) {
            const rest = k.slice(6)
            const split = rest.lastIndexOf(':')
            if (split > 0 && split < rest.length - 1) {
              const emoji = rest.slice(0, split)
              const uid = rest.slice(split + 1)
              const set = reactions.get(emoji) ?? new Set<string>()
              set.add(uid)
              reactions.set(emoji, set)
            }
          }
        }
      }
      const encodeReactions = (
        map: Map<string, Set<string>>,
      ): { value: Record<string, string[]>; count: number } => {
        const out: Record<string, string[]> = {}
        let total = 0
        for (const emoji of [...map.keys()].sort()) {
          const users = [...(map.get(emoji) ?? [])].sort()
          if (users.length === 0) continue
          out[emoji] = users
          total += users.length
        }
        return { value: out, count: total }
      }
      const nowLikes = [...likes].sort()
      const nowDislikes = [...dislikes].sort()
      const nowReact = encodeReactions(reactions)

      const prevByField = new Map<string, unknown>()
      if (onPage && Object.hasOwn(fieldsBefore, cid)) {
        const beforeLikes = new Set(likes)
        const beforeDislikes = new Set(dislikes)
        const beforeReactions = new Map<string, Set<string>>()
        for (const [e, u] of reactions) beforeReactions.set(e, new Set(u))
        for (const [k, beforeVal] of Object.entries(fieldsBefore[cid] ?? {})) {
          const wasTrue = beforeVal === true
          if (k.startsWith('like:') && k.length > 5) {
            const uid = k.slice(5)
            if (wasTrue) beforeLikes.add(uid)
            else beforeLikes.delete(uid)
          } else if (k.startsWith('dislike:') && k.length > 8) {
            const uid = k.slice(8)
            if (wasTrue) beforeDislikes.add(uid)
            else beforeDislikes.delete(uid)
          } else if (k.startsWith('react:')) {
            const rest = k.slice(6)
            const split = rest.lastIndexOf(':')
            if (split > 0 && split < rest.length - 1) {
              const emoji = rest.slice(0, split)
              const uid = rest.slice(split + 1)
              if (wasTrue) {
                const set = beforeReactions.get(emoji) ?? new Set<string>()
                set.add(uid)
                beforeReactions.set(emoji, set)
              } else {
                const set = beforeReactions.get(emoji)
                set?.delete(uid)
                if (set && set.size === 0) beforeReactions.delete(emoji)
              }
            }
          } else if (k === 'body') {
            prevByField.set(
              'body',
              typeof beforeVal === 'string'
                ? commentBodyPlainText(beforeVal)
                : null,
            )
          } else if (k === 'resolved') {
            prevByField.set('resolved', beforeVal === true)
          } else if (k === 'createdAt') {
            prevByField.set('created_at', beforeVal ?? null)
          } else if (k === 'editedAt') {
            prevByField.set('edited_at', beforeVal ?? null)
          } else if (k === 'replyTo') {
            prevByField.set('reply_to', beforeVal ?? null)
          } else if (k === 'author') {
            prevByField.set('author', beforeVal ?? null)
          }
        }
        const prevLikes = [...beforeLikes].sort()
        if (JSON.stringify(prevLikes) !== JSON.stringify(nowLikes)) {
          prevByField.set('likes', prevLikes)
          prevByField.set('like_count', prevLikes.length)
        }
        const prevDislikes = [...beforeDislikes].sort()
        if (JSON.stringify(prevDislikes) !== JSON.stringify(nowDislikes)) {
          prevByField.set('dislikes', prevDislikes)
          prevByField.set('dislike_count', prevDislikes.length)
        }
        const prevReact = encodeReactions(beforeReactions)
        if (
          JSON.stringify(prevReact.value) !== JSON.stringify(nowReact.value)
        ) {
          prevByField.set('reactions', prevReact.value)
          prevByField.set('reaction_count', prevReact.count)
        }
      }
      const prevFor = (name: string) =>
        prevByField.has(name)
          ? { changed: true as const, old: prevByField.get(name) ?? null }
          : null

      setSynth(cid, '_comment_id', cid)
      setSynth(cid, 'author', strField('author'), prevFor('author'))
      setSynth(
        cid,
        'body',
        commentBodyPlainText(strField('body') ?? ''),
        prevFor('body'),
      )
      setSynth(cid, 'created_at', strField('createdAt'), prevFor('created_at'))
      setSynth(cid, 'edited_at', strField('editedAt'), prevFor('edited_at'))
      setSynth(cid, 'resolved', raw?.resolved === true, prevFor('resolved'))
      setSynth(cid, 'reply_to', strField('replyTo'), prevFor('reply_to'))
      setSynth(cid, 'likes', nowLikes, prevFor('likes'))
      setSynth(cid, 'dislikes', nowDislikes, prevFor('dislikes'))
      setSynth(cid, 'like_count', nowLikes.length, prevFor('like_count'))
      setSynth(
        cid,
        'dislike_count',
        nowDislikes.length,
        prevFor('dislike_count'),
      )
      setSynth(cid, 'reactions', nowReact.value, prevFor('reactions'))
      setSynth(cid, 'reaction_count', nowReact.count, prevFor('reaction_count'))
    }

    const readByDocLower = new Map<string, Record<string, unknown>>()
    for (const [docId, props] of read) {
      readByDocLower.set(docId.trim().toLowerCase(), props)
    }
    const changedDocLower = changed.document.trim().toLowerCase()
    const hasPropBefore = Object.keys(before).length > 0
    const beforeChangedProps = hasPropBefore
      ? (() => {
          const base = { ...(readByDocLower.get(changedDocLower) ?? {}) }
          for (const [k, oldVal] of Object.entries(before)) {
            if (oldVal === null || oldVal === undefined) delete base[k]
            else base[k] = oldVal
          }
          return base
        })()
      : undefined
    const propsNowFor = (docId: string): Record<string, unknown> | undefined =>
      readByDocLower.get(docId.trim().toLowerCase())
    const propsBeforeFor = (
      docId: string,
    ): Record<string, unknown> | undefined => {
      const lower = docId.trim().toLowerCase()
      return lower === changedDocLower && beforeChangedProps
        ? beforeChangedProps
        : readByDocLower.get(lower)
    }

    for (const pollId of pollBlockIds) {
      const nowRecord = blockOf(pollId)
      const nowPoll = isRecord(nowRecord?.poll) ? nowRecord.poll : null
      const nowQuestion =
        typeof nowPoll?.question === 'string' ? nowPoll.question : ''
      const nowMultiple = nowPoll?.multiple === true
      const nowClosed = nowPoll?.closed === true
      const nowDeadline = resolvePollDeadlineUtc(nowPoll, propsNowFor)
      const nowChildren = childrenOf(pollId)
      const nowOptIds = nowChildren
        .filter((c) => c.type === 'poll_option')
        .map((c) => c.id)

      const wasChildren = onPage ? insideBefore[pollId] : undefined
      const wasChildById = new Map(
        (wasChildren ?? []).map((child) => [
          child.id,
          child as unknown as Record<string, unknown>,
        ]),
      )
      const buildOptions = (optIds: readonly string[], reverse: boolean) => {
        const opts: Array<{
          id: string
          label: string
          votes: string[]
          vote_count: number
        }> = []
        let totalVotes = 0
        const uniqueVoters = new Set<string>()
        for (const optId of optIds) {
          const raw =
            blockOf(optId) ??
            (reverse
              ? ((isRecord(blocksBefore[optId]) ? blocksBefore[optId] : null) ??
                wasChildById.get(optId) ??
                null)
              : null)
          let label = raw && typeof raw.label === 'string' ? raw.label : ''
          const votes = new Set<string>()
          if (raw) {
            for (const [k, v] of Object.entries(raw)) {
              if (v === true && k.startsWith('vote:') && k.length > 5) {
                votes.add(k.slice(5))
              }
            }
          }
          if (reverse && Object.hasOwn(fieldsBefore, optId)) {
            for (const [k, beforeVal] of Object.entries(
              fieldsBefore[optId] ?? {},
            )) {
              if (k === 'label') {
                label = typeof beforeVal === 'string' ? beforeVal : ''
              } else if (k.startsWith('vote:') && k.length > 5) {
                const uid = k.slice(5)
                if (beforeVal === true) votes.add(uid)
                else votes.delete(uid)
              }
            }
          }
          const sortedVotes = [...votes].sort()
          totalVotes += sortedVotes.length
          for (const v of sortedVotes) uniqueVoters.add(v)
          opts.push({
            id: optId,
            label,
            votes: sortedVotes,
            vote_count: sortedVotes.length,
          })
        }
        return {
          options: opts,
          totalVotes,
          voters: [...uniqueVoters].sort(),
        }
      }

      const nowSnap = buildOptions(nowOptIds, false)
      const prevPollByField = new Map<string, unknown>()
      if (onPage && Object.hasOwn(blocksBefore, pollId)) {
        const prevRec = isRecord(blocksBefore[pollId])
          ? blocksBefore[pollId]
          : null
        const prevPoll = isRecord(prevRec?.poll) ? prevRec.poll : null
        const prevQ =
          typeof prevPoll?.question === 'string' ? prevPoll.question : ''
        const prevM = prevPoll?.multiple === true
        const prevC = prevPoll?.closed === true
        const prevD = resolvePollDeadlineUtc(prevPoll, propsBeforeFor)
        if (prevQ !== nowQuestion) prevPollByField.set('question', prevQ)
        if (prevM !== nowMultiple) prevPollByField.set('multiple', prevM)
        if (prevC !== nowClosed) prevPollByField.set('closed', prevC)
        if (prevD !== nowDeadline) prevPollByField.set('deadline', prevD)
      } else if (hasPropBefore) {
        const prevD = resolvePollDeadlineUtc(nowPoll, propsBeforeFor)
        if (prevD !== nowDeadline) prevPollByField.set('deadline', prevD)
      }
      const wasOptIds = wasChildren
        ? wasChildren
            .filter((c) => (c as { type?: unknown }).type === 'poll_option')
            .map((c) => c.id)
        : nowOptIds
      const anyOptChanged =
        onPage &&
        (wasChildren !== undefined ||
          nowOptIds.some((id) => Object.hasOwn(fieldsBefore, id)) ||
          wasOptIds.some((id) => Object.hasOwn(fieldsBefore, id)))
      if (anyOptChanged) {
        const prevSnap = buildOptions(wasOptIds, true)
        if (
          JSON.stringify(prevSnap.options) !== JSON.stringify(nowSnap.options)
        ) {
          prevPollByField.set('options', prevSnap.options)
        }
        if (prevSnap.totalVotes !== nowSnap.totalVotes) {
          prevPollByField.set('total_votes', prevSnap.totalVotes)
        }
        if (
          JSON.stringify(prevSnap.voters) !== JSON.stringify(nowSnap.voters)
        ) {
          prevPollByField.set('voters', prevSnap.voters)
          prevPollByField.set('voter_count', prevSnap.voters.length)
        }
      }
      const prevPollFor = (name: string) =>
        prevPollByField.has(name)
          ? { changed: true as const, old: prevPollByField.get(name) ?? null }
          : null

      setSynth(pollId, 'question', nowQuestion, prevPollFor('question'))
      setSynth(pollId, 'multiple', nowMultiple, prevPollFor('multiple'))
      setSynth(pollId, 'deadline', nowDeadline, prevPollFor('deadline'))
      setSynth(pollId, 'closed', nowClosed, prevPollFor('closed'))
      setSynth(
        pollId,
        'total_votes',
        nowSnap.totalVotes,
        prevPollFor('total_votes'),
      )
      setSynth(
        pollId,
        'voter_count',
        nowSnap.voters.length,
        prevPollFor('voter_count'),
      )
      setSynth(pollId, 'voters', nowSnap.voters, prevPollFor('voters'))
      setSynth(pollId, 'options', nowSnap.options, prevPollFor('options'))
    }

    const recurringTaskIds = new Set<string>()
    for (const [name, handle] of Object.entries(automation.context ?? {})) {
      if (handle.kind === 'list' && handle.source?.kind === 'recurring') {
        for (const list of [members[name], membersBefore[name]]) {
          for (const member of list ?? []) {
            for (const s of Object.values(member)) {
              if (s.block) recurringTaskIds.add(s.block)
            }
          }
        }
      } else if (
        handle.source?.kind === 'recurring_task' ||
        handle.source?.kind === 'recurring_task_field'
      ) {
        for (const { slot: s } of handleSlots(handle)) {
          if (s.block) recurringTaskIds.add(s.block)
        }
      }
    }
    const buildReversedBlock = (
      id: string,
      type: string,
      raw: Record<string, unknown> | null,
      changedFields?: Record<string, unknown>,
    ): CoreBlock => {
      const merged: Record<string, unknown> = { ...(raw ?? {}), id, type }
      if (changedFields) {
        for (const [k, beforeVal] of Object.entries(changedFields)) {
          if (beforeVal === null || beforeVal === undefined) delete merged[k]
          else merged[k] = beforeVal
        }
      }
      return merged as CoreBlock
    }
    const evalRecurringFields = (
      taskId: string,
      parentId: string,
      taskBlock: CoreBlock,
      compBlocks: readonly CoreBlock[],
    ): Record<string, unknown> | null => {
      const task = normalizeRecurringTask(taskBlock, compBlocks)
      if (!task) return null
      const evalState = evaluateRecurringTask(
        task,
        startedAtMs,
        nextRecurringOccurrence,
        documentsState.pageWriters,
        coreLifecycle.getUserDirectory(),
      )
      const historyStart = Math.max(0, task.completions.length - MAX_MEMBERS)
      const history = task.completions.slice(historyStart).map((entry) => ({
        id: entry.id,
        count: entry.count,
        completed_by: entry.completedBy,
        completed_at: entry.completedAt,
        scheduled_for: entry.scheduledFor ?? '',
        conflict_count: entry.conflictCount,
      }))
      return {
        _task_id: taskId,
        _recurring_block_id: parentId,
        title: task.title,
        status: evalState.status,
        assignee: evalState.currentAssignee ?? '',
        next_assignee: evalState.nextAssignee ?? '',
        due_at:
          evalState.dueAtMs !== null
            ? new Date(evalState.dueAtMs).toISOString()
            : '',
        completed_count: evalState.completedCount,
        last_completed_by: evalState.lastCompletion?.completedBy ?? '',
        last_completed_at: evalState.lastCompletion?.completedAt ?? '',
        schedule: task.schedule,
        schedule_mode: task.scheduleMode,
        rotation_mode: task.rotationMode,
        pool_mode: task.poolMode,
        assignees: task.assignees,
        rotate_after: task.rotateAfter,
        history,
      }
    }
    for (const taskId of recurringTaskIds) {
      const nowRaw = blockOf(taskId)
      const parentId =
        typeof nowRaw?.parent === 'string'
          ? nowRaw.parent
          : (Object.entries(insideBefore).find(([, children]) =>
              children.some((c) => c.id === taskId),
            )?.[0] ?? '')
      const nowChildren = childrenOf(taskId)
      const nowCompBlocks = nowChildren.filter(isRecurringCompletionBlock)
      const nowTaskBlock = buildReversedBlock(taskId, 'recurring_task', nowRaw)
      const nowFields = evalRecurringFields(
        taskId,
        parentId,
        nowTaskBlock,
        nowCompBlocks,
      )
      const wasChildren = onPage ? insideBefore[taskId] : undefined
      const wasCompIds = wasChildren
        ? wasChildren
            .filter(
              (c) =>
                (c as { type?: unknown }).type === 'recurring_completion',
            )
            .map((c) => c.id)
        : nowCompBlocks.map((c) => c.id)
      const taskTouched =
        onPage &&
        (Object.hasOwn(fieldsBefore, taskId) ||
          wasChildren !== undefined ||
          nowCompBlocks.some((c) => Object.hasOwn(fieldsBefore, c.id)) ||
          wasCompIds.some((id) => Object.hasOwn(fieldsBefore, id)))
      let wasFields: Record<string, unknown> | null = null
      if (taskTouched) {
        const wasChildById = new Map(
          (wasChildren ?? []).map((child) => [
            child.id,
            child as unknown as Record<string, unknown>,
          ]),
        )
        const wasCompBlocks = wasCompIds.map((compId) =>
          buildReversedBlock(
            compId,
            'recurring_completion',
            blockOf(compId) ??
              (isRecord(blocksBefore[compId]) ? blocksBefore[compId] : null) ??
              wasChildById.get(compId) ??
              null,
            fieldsBefore[compId],
          ),
        )
        const wasTaskBlock = buildReversedBlock(
          taskId,
          'recurring_task',
          nowRaw,
          fieldsBefore[taskId],
        )
        wasFields = evalRecurringFields(
          taskId,
          parentId,
          wasTaskBlock,
          wasCompBlocks,
        )
      }
      if (nowFields) {
        for (const [k, val] of Object.entries(nowFields)) {
          const prevVal = wasFields ? wasFields[k] : undefined
          const changed =
            taskTouched &&
            (wasFields === null ||
              JSON.stringify(prevVal) !== JSON.stringify(val))
          setSynth(
            taskId,
            k,
            val,
            changed ? { changed: true, old: prevVal ?? null } : null,
          )
        }
      }
    }

    const field = (block: string, name: string): unknown =>
      blockOf(block)?.[name] ?? null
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
    const stored = slots.map((slot) => {
      if (slot.block) {
        const synth = synthesized.get(`${slot.block}|${slot.name}`)
        if (synth) {
          return {
            block: slot.block,
            property: slot.name,
            value: synth.value,
            ...(synth.changed ? { changed: true, old: synth.old } : {}),
          }
        }
        return {
          block: slot.block,
          property: slot.name,
          value: field(slot.block, slot.name),
          ...((onPage && changedBefore(slot)) || {}),
        }
      }
      return {
        ...(slot.document ? { document: slot.document } : {}),
        property: slot.name,
        value: read.get(slot.document ?? pageId)?.[slot.name] ?? null,
        ...((slot.document ?? pageId).trim().toLowerCase() ===
          changed.document.trim().toLowerCase() &&
        Object.hasOwn(before, slot.name)
          ? { changed: true, old: before[slot.name] ?? null }
          : {}),
      }
    })
    if (isAborted()) return
    const report = JSON.parse(
      runAutomation(
        JSON.stringify(definition),
        JSON.stringify(stored),
        JSON.stringify(members),
        JSON.stringify(membersBefore),
        JSON.stringify({ kind: 'changed' }),
        Date.now(),
        pageId,
        JSON.stringify(handles),
        JSON.stringify(labels),
        JSON.stringify(automationUserNames()),
        JSON.stringify(automationGroupMembers()),
      ),
    ) as RunAutomationReport
    if (isAborted() || (owningDocId !== null && isDocumentTrashed(owningDocId)))
      return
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
    const orderedEntries: Array<[string, Write[]]> = [
      ...[...byDocument.entries()].filter(([doc]) => doc !== pageId),
      ...(byDocument.has(pageId)
        ? [[pageId, byDocument.get(pageId) as Write[]] as [string, Write[]]]
        : []),
    ]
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
    if (isAborted() || (owningDocId !== null && isDocumentTrashed(owningDocId)))
      return
    if (!traceRecorded && !owningWriteSkipped && report.trace) {
      await persistClientTrace(pageId, automationId, report.trace, isAborted)
    }
    if (
      report.outcome === 'rules' &&
      report.notifications?.length &&
      (owningDocId === null || !isDocumentTrashed(owningDocId))
    ) {
      recordOfflineAutomationNotifications(pageId, name, report.notifications)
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

export function runAutomationsWatching(
  document: string,
  changes: LocalChanges,
): void {
  const pageId = routingState.selectedId
  if (!pageId || isDocumentTrashed(pageId)) return
  const changedDocId = tryDocumentId(document)
  if (changedDocId && isDocumentTrashed(changedDocId)) return
  const fired =
    document.trim().toLowerCase() === pageId.trim().toLowerCase()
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
    const key = `${pageId}:${item.id}`
    const generation = ++nextAbortGeneration
    abortGeneration.set(key, generation)
    track(
      run(
        pageId,
        item.id,
        item.automation,
        { document, changes },
        () => abortGeneration.get(key) !== generation,
      ).finally(() => {
        if (abortGeneration.get(key) === generation) {
          abortGeneration.delete(key)
        }
      }),
    )
  }

  if (singleFired.length > 0) {
    const next = singleQueue.then(async () => {
      for (const { id, automation } of singleFired) {
        await run(pageId, id, automation, { document, changes })
      }
    })
    const settled = next.catch(() => undefined)
    singleQueue = settled
    track(settled)
  }
}

let singleQueue: Promise<void> = Promise.resolve()

let nextAbortGeneration = 0

const abortGeneration = new Map<string, number>()

const inFlight = new Set<Promise<void>>()

export async function automationRunsSettled(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.all([...inFlight])
  }
}

onLocalChanges(runAutomationsWatching)
