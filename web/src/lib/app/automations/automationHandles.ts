import { untrack } from 'svelte'
import { SvelteMap } from 'svelte/reactivity'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import {
  automationOtherPages,
  readBlock,
  resolveAutomation,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  type Automation,
  type AutomationHandle,
  automationLabels,
  hasRules,
} from '@/lib/models/automations/automations'
import type { DocumentId } from '@/lib/models/ids'
import { canReadReference } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import {
  automationGroupMembers,
  automationUserNames,
} from '@/lib/app/core/automationUsers'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { pageExpressionValues } from './automationValues'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'

function named(
  handles: Record<string, AutomationHandle>,
): Record<string, AutomationHandle> {
  const crdt = pageDocumentState.crdt
  const { values, variables } = pageExpressionValues(null)
  const result: Record<string, AutomationHandle> = {}
  for (const [name, handle] of Object.entries(handles)) {
    if (handle.kind === 'list') {
      const block = handle.block.trim()
      const found = values.find(
        (value) =>
          value.node === 'value' &&
          value.attrs.block === block &&
          !value.attrs.field &&
          !value.attrs.row,
      )
      const isTable =
        handle.source?.kind === 'table' ||
        found?.type === 'table' ||
        (handle.source?.kind !== 'checklist' &&
          found?.type !== 'checklist' &&
          crdt !== null &&
          readBlock(crdt, block)?.type === 'table')
      if (isTable) {
        const label = found?.name ?? (handle.source?.label?.trim() || 'Table')
        const fields: Record<string, string> = {}
        const columns: Record<string, string> = {}
        for (const [field, slot] of Object.entries(handle.fields)) {
          const colId = handle.source?.columns?.[field] ?? slot.name
          const colLabel = handle.source?.fields?.[field]?.trim() || 'Column'
          fields[field] = colLabel
          columns[field] = colId
        }
        result[name] = {
          ...handle,
          source: { kind: 'table', label, block, fields, columns },
        }
        continue
      }
      const isComments =
        handle.source?.kind === 'comments' ||
        found?.type === 'comments' ||
        (handle.source?.kind !== 'checklist' &&
          found?.type !== 'checklist' &&
          crdt !== null &&
          readBlock(crdt, block)?.type === 'comments')
      if (isComments) {
        const label =
          found?.name ?? (handle.source?.label?.trim() || 'Comments')
        result[name] = {
          ...handle,
          source: {
            kind: 'comments',
            label,
            block,
            ...(handle.source?.fields ? { fields: handle.source.fields } : {}),
          },
        }
        continue
      }
      const isRecurring =
        handle.source?.kind === 'recurring' ||
        found?.type === 'recurring' ||
        (handle.source?.kind !== 'checklist' &&
          found?.type !== 'checklist' &&
          crdt !== null &&
          readBlock(crdt, block)?.type === 'recurring')
      if (isRecurring) {
        const label =
          found?.name ?? (handle.source?.label?.trim() || 'Recurring tasks')
        result[name] = {
          ...handle,
          source: {
            kind: 'recurring',
            label,
            block,
            ...(handle.source?.fields ? { fields: handle.source.fields } : {}),
          },
        }
        continue
      }
      const label = found?.name ?? handle.source?.label
      result[name] = label
        ? {
            ...handle,
            source: {
              kind: 'checklist',
              label,
              block,
              ...(handle.source?.fields
                ? { fields: handle.source.fields }
                : {}),
            },
          }
        : handle
      continue
    }
    if (handle.kind === 'object' && handle.source?.kind === 'poll') {
      const pollBlock =
        handle.source.block ?? Object.values(handle.fields)[0]?.block
      const pollVar = pollBlock
        ? variables.find(
            (entry) =>
              entry.place?.block === pollBlock &&
              !entry.place?.field &&
              !entry.place?.row &&
              !entry.place?.entry,
          )
        : undefined
      result[name] = {
        ...handle,
        source: {
          ...handle.source,
          label: pollVar?.label || handle.source.label || 'Poll',
        },
      }
      continue
    }
    if (
      handle.kind === 'property' &&
      handle.block &&
      handle.source?.kind === 'poll_field'
    ) {
      const pollFieldVar = variables.find(
        (entry) =>
          entry.place?.block === handle.block &&
          entry.place?.field === handle.name,
      )
      result[name] = {
        ...handle,
        source: {
          kind: 'poll_field',
          label:
            pollFieldVar?.label || handle.source.label?.trim() || handle.name,
          block: handle.block,
        },
      }
      continue
    }
    if (handle.kind === 'object' && handle.source?.kind === 'recurring_task') {
      const taskBlock =
        handle.source.block ?? Object.values(handle.fields)[0]?.block
      const taskVar = taskBlock
        ? variables.find(
            (entry) => entry.place?.entry === taskBlock && !entry.place?.field,
          )
        : undefined
      result[name] = {
        ...handle,
        source: {
          ...handle.source,
          label: taskVar?.label || handle.source.label || 'Recurring task',
        },
      }
      continue
    }
    if (
      handle.kind === 'property' &&
      handle.block &&
      handle.source?.kind === 'recurring_task_field'
    ) {
      const fieldKey =
        handle.name === '_task_id'
          ? 'id'
          : handle.name === '_recurring_block_id'
            ? 'block_id'
            : handle.name
      const taskFieldVar = variables.find(
        (entry) =>
          entry.place?.entry === handle.block &&
          entry.place?.field === fieldKey,
      )
      result[name] = {
        ...handle,
        source: {
          kind: 'recurring_task_field',
          label:
            taskFieldVar?.label || handle.source.label?.trim() || fieldKey,
          block: handle.block,
        },
      }
      continue
    }
    if (handle.kind === 'object' && handle.source?.kind === 'row') {
      const rowId = Object.values(handle.fields)[0]?.block
      const rowVar = rowId
        ? variables.find(
            (entry) => entry.place?.row === rowId && !entry.place?.column,
          )
        : undefined
      const fields: Record<string, string> = {}
      for (const field of Object.keys(handle.fields)) {
        fields[field] = handle.source.fields?.[field]?.trim() || 'Column'
      }
      result[name] = {
        ...handle,
        source: {
          ...handle.source,
          label: rowVar?.label || handle.source.label || 'Row',
          fields,
        },
      }
      continue
    }
    if (
      handle.kind === 'property' &&
      handle.block &&
      (handle.source?.kind === 'cell' || handle.typed)
    ) {
      const cellVar = variables.find(
        (entry) =>
          entry.place?.row === handle.block &&
          entry.place?.column === handle.name,
      )
      const label = cellVar?.label || handle.source?.label?.trim() || 'Column'
      result[name] = {
        ...handle,
        source: {
          kind: 'cell',
          label,
          ...(cellVar?.place?.block ? { block: cellVar.place.block } : {}),
        },
      }
      continue
    }
    result[name] = handle
  }
  return result
}

export const OTHER_PAGES_KEPT = 64

const READS_AT_ONCE = 8

const RETRY_BACKOFF_MS = 15_000

interface OtherPage {
  asked: ReadonlySet<string>

  handles: Readonly<Record<string, AutomationHandle>>
}

const otherPages = new SvelteMap<string, OtherPage>()

const recency = new Set<string>()

const reading = new Map<string, Promise<void>>()

const readingNames = new Map<string, Map<string, number>>()

const failedReads = new Map<string, number>()

let backgroundPage = ''
const evictedOnPage = new Set<string>()

let generation = 0

function syncPage(page: string): void {
  if (page && page !== backgroundPage) {
    backgroundPage = page
    evictedOnPage.clear()
  }
}

export function forgetOtherPages(): void {
  generation += 1
  otherPages.clear()
  recency.clear()
  reading.clear()
  readingNames.clear()
  failedReads.clear()
  evictedOnPage.clear()
  backgroundPage = ''
}

function isNameInFlight(other: string, name: string): boolean {
  return (readingNames.get(other)?.get(name) ?? 0) > 0
}

function addInFlight(other: string, names: ReadonlySet<string>): void {
  let counts = readingNames.get(other)
  if (!counts) {
    counts = new Map()
    readingNames.set(other, counts)
  }
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
}

function removeInFlight(other: string, names: ReadonlySet<string>): void {
  const counts = readingNames.get(other)
  if (!counts) return
  for (const name of names) {
    const next = (counts.get(name) ?? 0) - 1
    if (next <= 0) counts.delete(name)
    else counts.set(name, next)
  }
  if (counts.size === 0) readingNames.delete(other)
}

export function otherPagesOf(
  automation: Automation,
  page: string,
): Record<string, string[]> {
  if (!hasRules(automation) || !page) return {}
  try {
    return JSON.parse(
      automationOtherPages(JSON.stringify(automation), page),
    ) as Record<string, string[]>
  } catch {
    return {}
  }
}

function sameHandles(
  a: Readonly<Record<string, AutomationHandle>>,
  b: Readonly<Record<string, AutomationHandle>>,
): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(
    (key) =>
      Object.hasOwn(b, key) &&
      JSON.stringify(a[key]) === JSON.stringify(b[key]),
  )
}

function keep(
  other: string,
  names: ReadonlySet<string>,
  found: Record<string, AutomationHandle>,
): void {
  const kept = otherPages.get(other)
  const handles: Record<string, AutomationHandle> = {}
  for (const [name, handle] of Object.entries(kept?.handles ?? {}))
    if (!names.has(name)) handles[name] = handle
  Object.assign(handles, found)
  const nextAsked = new Set([...(kept?.asked ?? []), ...names])
  recency.delete(other)
  recency.add(other)
  evictedOnPage.delete(other)
  const unchanged =
    kept !== undefined &&
    kept.asked.size === nextAsked.size &&
    sameHandles(kept.handles, handles)
  if (!unchanged) otherPages.set(other, { asked: nextAsked, handles })
  for (const oldest of recency) {
    if (recency.size <= OTHER_PAGES_KEPT) break
    recency.delete(oldest)
    otherPages.delete(oldest)
    evictedOnPage.add(oldest)
  }
}

function asked(other: string, names: Iterable<string>): boolean {
  const kept = otherPages.get(other)
  return !!kept && [...names].every((name) => kept.asked.has(name))
}

interface ReadOptions {
  background?: boolean
  onError?: (other: string, error: unknown) => void
}

function readOtherPage(
  other: string,
  names: ReadonlySet<string>,
  naming: readonly Automation[],
  page: string,
  again: boolean,
  options: ReadOptions = {},
): Promise<void> {
  const gen = generation
  addInFlight(other, names)
  let released = false
  let read!: Promise<void>
  const release = (): void => {
    if (released) return
    released = true
    if (gen === generation) {
      removeInFlight(other, names)
      if (reading.get(other) === read) reading.delete(other)
    }
  }
  read = (reading.get(other) ?? Promise.resolve())
    .then(async () => {
      if (gen !== generation) {
        release()
        return
      }
      if (
        (!again && asked(other, names)) ||
        !canReadReference(other as DocumentId)
      ) {
        release()
        return
      }
      const found: Record<string, AutomationHandle> = {}
      await withDocumentSocket(other as DocumentId, (copy) => {
        for (const automation of naming) {
          const resolved = JSON.parse(
            copy.automationHandles(JSON.stringify(automation), other, page),
          ) as Record<string, AutomationHandle>
          for (const [name, handle] of Object.entries(resolved)) {
            if (names.has(name)) found[name] = handle
          }
        }
      })
      if (gen !== generation) {
        release()
        return
      }
      failedReads.delete(other)
      release()
      keep(other, names, found)
    })
    .catch((error) => {
      release()
      if (gen !== generation) return
      if (options.background)
        failedReads.set(other, Date.now() + RETRY_BACKOFF_MS)
      options.onError?.(other, error)
    })
  reading.set(other, read)
  void read.finally(release)
  return read
}

async function readBatched(
  reads: ReadonlyArray<
    readonly [string, { names: Set<string>; naming: Automation[] }]
  >,
  page: string,
  again: boolean,
  options: ReadOptions = {},
): Promise<void> {
  for (let start = 0; start < reads.length; start += READS_AT_ONCE) {
    await Promise.allSettled(
      reads
        .slice(start, start + READS_AT_ONCE)
        .map(([other, { names, naming }]) =>
          readOtherPage(other, names, naming, page, again, options),
        ),
    )
  }
}

export async function readOtherPages(
  automations: readonly Automation[],
  page: string,
  again = false,
  onError?: (other: string, error: unknown) => void,
): Promise<void> {
  syncPage(page)
  const wanted = new Map<string, { names: Set<string>; naming: Automation[] }>()
  for (const automation of automations) {
    for (const [other, names] of Object.entries(
      otherPagesOf(automation, page),
    )) {
      const entry = wanted.get(other) ?? {
        names: new Set<string>(),
        naming: [],
      }
      for (const name of names) entry.names.add(name)
      entry.naming.push(automation)
      wanted.set(other, entry)
    }
  }
  const reads = [...wanted].filter(
    ([other, { names }]) => again || !asked(other, names),
  )
  await readBatched(reads, page, again, { onError })
}

function fromOtherPages(
  automation: Automation,
  page: string,
  background = true,
): {
  handles: Record<string, AutomationHandle>
  checked: string[]
  unloaded: string[]
} {
  syncPage(page)
  const pages = otherPagesOf(automation, page)
  const handles: Record<string, AutomationHandle> = {}
  const checked: string[] = []
  const unloaded: string[] = []
  const now = Date.now()
  const backgroundReads: Array<
    [string, { names: Set<string>; naming: Automation[] }]
  > = []
  for (const [other, names] of Object.entries(pages)) {
    if (!canReadReference(other as DocumentId)) {
      unloaded.push(...names)
      continue
    }
    const kept = otherPages.get(other)
    const missingNames = new Set<string>()
    for (const name of names) {
      if (kept?.asked.has(name)) {
        checked.push(name)
        const handle = kept.handles[name]
        if (handle) handles[name] = handle
      } else {
        unloaded.push(name)
        if (!isNameInFlight(other, name)) missingNames.add(name)
      }
    }
    if (
      background &&
      missingNames.size > 0 &&
      !evictedOnPage.has(other) &&
      (failedReads.get(other) ?? 0) <= now
    ) {
      backgroundReads.push([
        other,
        { names: missingNames, naming: [automation] },
      ])
    }
  }
  if (backgroundReads.length > 0) {
    untrack(() => {
      void readBatched(backgroundReads, page, false, { background: true })
    })
  }
  return { handles, checked, unloaded }
}

export function automationValuesFor(
  automation: Automation,
  page: string,
  background = true,
  ownerCrdt?: WasmCrdtDocument | null,
): {
  handles: Record<string, AutomationHandle>
  labels: Record<string, string>
  checked: string[]
  unloaded: string[]
} {
  const crdt = ownerCrdt === undefined ? pageDocumentState.crdt : ownerCrdt
  if (!hasRules(automation) || !crdt || !page)
    return { handles: {}, labels: {}, checked: [], unloaded: [] }
  try {
    const other = fromOtherPages(automation, page, background)
    const handles = named({
      ...other.handles,
      ...(JSON.parse(
        crdt.automationHandles(JSON.stringify(automation), page, page),
      ) as Record<string, AutomationHandle>),
    })
    return {
      handles,
      labels: automationLabels(handles),
      checked: other.checked,
      unloaded: other.unloaded,
    }
  } catch {
    return { handles: {}, labels: {}, checked: [], unloaded: [] }
  }
}

export function resolvedForRun(
  automation: Automation,
  page: string,
  handles: Record<string, AutomationHandle>,
): Automation {
  if (!hasRules(automation)) return automation
  return JSON.parse(
    resolveAutomation(
      JSON.stringify(automation),
      page,
      JSON.stringify(handles),
    ),
  ) as Automation
}

export function tellAutomationValues(
  automations: readonly Automation[],
  page: string,
  resolvedValues?: ReadonlyArray<{ labels: Record<string, string> }>,
): void {
  const crdt = pageDocumentState.crdt
  if (!crdt || !page || !automations.some(hasRules)) return
  const labels: Record<string, string> = {}
  if (resolvedValues) {
    for (const resolved of resolvedValues) {
      Object.assign(labels, resolved.labels)
    }
  } else {
    for (const automation of automations) {
      Object.assign(labels, automationValuesFor(automation, page).labels)
    }
  }
  crdt.setPageId(page)
  crdt.setActorId?.(
    authState.session?.user_id ?? authState.currentUserSummary?.id ?? null,
  )
  crdt.setDocumentWriters?.(
    documentsState.pageWriters
      ? JSON.stringify(documentsState.pageWriters)
      : null,
  )
  crdt.setAutomationUsers?.(JSON.stringify(automationUserNames()))
  crdt.setAutomationGroups?.(JSON.stringify(automationGroupMembers()))
  crdt.setAutomationLabels(JSON.stringify(labels))
}
