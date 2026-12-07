import { untrack } from 'svelte'
import { SvelteMap } from 'svelte/reactivity'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import {
  automationColumnName,
  automationOtherPages,
  automationTableValues,
  type ExpressionValueRead,
  resolveAutomation,
} from '@/lib/api/wasm'
import {
  type Automation,
  type AutomationHandle,
  automationLabels,
  hasRules,
} from '@/lib/models/automations'
import type { DocumentId } from '@/lib/models/ids'
import { canReadReference } from './access.svelte'
import { pageExpressionValues } from './automationValues.svelte'
import { pageDocumentState } from './pageDocument.svelte'

/**
 * The core resolves a list's handle by its block and names none of it
 * (DR-0074 package P3): it is named as the page's values name it, so the
 * list of automations and every message say `Checklist: Checklist 1`, not
 * its id.
 */
function named(
  handles: Record<string, AutomationHandle>,
): Record<string, AutomationHandle> {
  const values = pageExpressionValues(null).values
  const named: Record<string, AutomationHandle> = {}
  for (const [name, handle] of Object.entries(handles)) {
    if (handle.kind !== 'list' || handle.source?.label) {
      named[name] = handle
      continue
    }
    const label = values.find(
      (value) =>
        value.node === 'value' &&
        value.attrs.block === handle.block &&
        !value.attrs.field,
    )?.name
    named[name] = label
      ? { ...handle, source: { kind: 'checklist', label } }
      : handle
  }
  return named
}

/** Whether a value `#` lists is the node `ids` names (`of` aside). */
function sameIds(listed: Readonly<Record<string, string>>, ids: Record<string, string>): boolean {
  const held = Object.entries(ids).filter(([name]) => name !== 'of')
  return (
    Object.keys(listed).length === held.length &&
    held.every(([name, id]) => listed[name] === id)
  )
}

/**
 * A row's or a table's handle with its fields keyed by their columns
 * (`v_col_<id>`), as the core reads it; `columns` is the table's, each
 * field's column id.
 */
function keyedByColumn(
  handle: AutomationHandle,
  columns: Readonly<Record<string, string>>,
): AutomationHandle {
  if (handle.kind === 'property') return handle
  const key = (field: string): string => {
    const column = columns[field]
    return column ? automationColumnName(column) : field
  }
  const rekeyed = <T>(map: Readonly<Record<string, T>> | undefined): Record<string, T> | undefined =>
    map && Object.fromEntries(Object.entries(map).map(([field, value]) => [key(field), value]))
  const fields: typeof handle.fields = rekeyed(handle.fields) ?? {}
  // The labels and columns kept beside the fields move with them, so the
  // list of automations names a column, not its key.
  const source = handle.source && {
    ...handle.source,
    ...(handle.source.fields ? { fields: rekeyed(handle.source.fields) } : {}),
    ...(handle.source.columns ? { columns: rekeyed(handle.source.columns) } : {}),
  }
  return { ...handle, fields, ...(source ? { source } : {}) }
}

/**
 * DR-0074 package P2b: the handles of the table values (rows, cells) an
 * automation stored with rules names, by their generated names, as the open
 * page resolves them; what is stored beside its rules (`tables`) until
 * DR-0060 stage 3, since the core cannot read a table. A value the page no
 * longer holds is left out, and the core asks for the automation to be
 * saved again.
 */
export function tablesFor(automation: Automation): Record<string, AutomationHandle> {
  if (!hasRules(automation)) return {}
  let listed: ExpressionValueRead[]
  try {
    listed = JSON.parse(automationTableValues(JSON.stringify(automation))) as ExpressionValueRead[]
  } catch {
    return {}
  }
  if (listed.length === 0) return {}
  const values = pageExpressionValues(null)
  const tables: Record<string, AutomationHandle> = {}
  for (const { value, name } of listed) {
    const found = values.values.find((entry) => entry.node === 'value' && sameIds(entry.attrs, value))
    const variable = found?.key
      ? values.variables.find((entry) => entry.key === found.key)
      : undefined
    if (!variable) continue
    // A block is stored only as a table, whole: the core finds a checklist.
    if (!value.row && !(variable.handle.kind === 'list' && variable.handle.source?.kind === 'table'))
      continue
    // A row's handle names no columns: its table's list does.
    const table = values.variables.find(
      (entry) => entry.handle.kind === 'list' && entry.handle.block === value.block,
    )
    tables[name] = keyedByColumn(variable.handle, table?.handle.source?.columns ?? {})
  }
  return tables
}

/** `automation` with the handles of its table values stored beside its rules (`tablesFor`). */
export function withTables(automation: Automation): Automation {
  const tables = tablesFor(automation)
  return Object.keys(tables).length > 0 ? { ...automation, tables } : automation
}

/** The most other pages whose values are kept; the one read longest ago goes first. */
export const OTHER_PAGES_KEPT = 64

/** How many other pages are read side by side. */
const READS_AT_ONCE = 8

/** How long a background read waits before retrying a page whose last read failed. */
const RETRY_BACKOFF_MS = 15_000

/** What another page resolved for the values automations read of it. */
interface OtherPage {
  /** Every value's generated name asked of it, found or not. */
  asked: ReadonlySet<string>
  /** The handles it resolved, by generated name. */
  handles: Readonly<Record<string, AutomationHandle>>
}

/**
 * DR-0074 package P2d (FR-AUTO-222): what other pages resolve for the
 * values the automations stored with rules read of them, by page, each
 * read from that page's own document (`readOtherPages`): kept at most
 * `OTHER_PAGES_KEPT` pages.
 */
const otherPages = new SvelteMap<string, OtherPage>()

/**
 * Plain insertion-ordered recency set (oldest first) kept beside `otherPages`
 * so refreshing a page whose resolved handles did not change updates LRU
 * order without triggering Svelte reactive invalidations.
 */
const recency = new Set<string>()

/** The read of each other page in flight, which the next one waits for. */
const reading = new Map<string, Promise<void>>()

/** Generated names currently queued or in flight per other page (refcounted). */
const readingNames = new Map<string, Map<string, number>>()

/** Temporary backoff (epoch ms) for failed background reads, so renders do not storm. */
const failedReads = new Map<string, number>()

/**
 * Pages evicted while showing `backgroundPage`: background renders do not
 * immediately re-fetch them (avoiding an LRU thrashing loop when one page
 * references more than `OTHER_PAGES_KEPT` other pages), while explicit
 * `readOtherPages` calls and page switches still read them.
 */
let backgroundPage = ''
const evictedOnPage = new Set<string>()

/** Monotonic counter incremented by `forgetOtherPages` so stale in-flight reads drop. */
let generation = 0

function syncPage(page: string): void {
  if (page && page !== backgroundPage) {
    backgroundPage = page
    evictedOnPage.clear()
  }
}

/** Drops every cached other-page lookup (for session resets and tests). */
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

/** The other pages `automation` names properties of, each with those properties' generated names. */
export function otherPagesOf(automation: Automation, page: string): Record<string, string[]> {
  if (!hasRules(automation) || !page) return {}
  try {
    return JSON.parse(automationOtherPages(JSON.stringify(automation), page)) as Record<
      string,
      string[]
    >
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
    (key) => Object.hasOwn(b, key) && JSON.stringify(a[key]) === JSON.stringify(b[key]),
  )
}

/** Keeps what `other` resolved for `names` (`found`), over what it resolved for them before. */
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

/** Whether every one of `names` was asked of `other`. */
function asked(other: string, names: Iterable<string>): boolean {
  const kept = otherPages.get(other)
  return !!kept && [...names].every((name) => kept.asked.has(name))
}

interface ReadOptions {
  background?: boolean
  onError?: (other: string, error: unknown) => void
}

/**
 * Reads `other` for what `naming` read of it (`names`), after the read of
 * it in flight; none when the member cannot read it, or, unless `again`,
 * when every name was asked of it already.
 */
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
      if ((!again && asked(other, names)) || !canReadReference(other as DocumentId)) {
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
      // Release in-flight state before mutating reactive `otherPages` so any
      // Svelte flush scheduled by `keep()` sees accurate in-flight status.
      release()
      keep(other, names, found)
    })
    // A page that cannot be read now is asked again next time.
    .catch((error) => {
      release()
      if (gen !== generation) return
      if (options.background) failedReads.set(other, Date.now() + RETRY_BACKOFF_MS)
      options.onError?.(other, error)
    })
  reading.set(other, read)
  void read.finally(release)
  return read
}

async function readBatched(
  reads: ReadonlyArray<readonly [string, { names: Set<string>; naming: Automation[] }]>,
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

/**
 * Reads, from each other page `automations` of the page `page` name
 * properties of, the handles that page resolves for them (DR-0074 package
 * P2d, FR-AUTO-222), a few pages side by side; `again` reads each as it
 * is now, as a run does. Only those values are read again: what other
 * automations read of the page stays. A page the member cannot read, or
 * whose read fails, is left as it was.
 */
export async function readOtherPages(
  automations: readonly Automation[],
  page: string,
  again = false,
  onError?: (other: string, error: unknown) => void,
): Promise<void> {
  syncPage(page)
  const wanted = new Map<string, { names: Set<string>; naming: Automation[] }>()
  for (const automation of automations) {
    for (const [other, names] of Object.entries(otherPagesOf(automation, page))) {
      const entry = wanted.get(other) ?? { names: new Set<string>(), naming: [] }
      for (const name of names) entry.names.add(name)
      entry.naming.push(automation)
      wanted.set(other, entry)
    }
  }
  const reads = [...wanted].filter(([other, { names }]) => again || !asked(other, names))
  await readBatched(reads, page, again, { onError })
}

/**
 * The handles other pages resolved for the properties `automation` names of
 * them, the generated names already asked of readable pages (`checked`), and
 * those not yet loaded or unreadable (`unloaded`); a readable value not asked
 * of its page yet is read in the background, and whatever shows it follows
 * once it is.
 */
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
  const backgroundReads: Array<[string, { names: Set<string>; naming: Automation[] }]> = []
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
      backgroundReads.push([other, { names: missingNames, naming: [automation] }])
    }
  }
  if (backgroundReads.length > 0) {
    untrack(() => {
      void readBatched(backgroundReads, page, false, { background: true })
    })
  }
  return { handles, checked, unloaded }
}

/**
 * What the core reads an automation stored with rules by on this device
 * (DR-0074 package E4a): its page, the handles the page's document
 * resolves for its values by their generated names, with those other pages
 * resolve for the values it reads of them (package P2d), the names the
 * app knows them by, the other-page names already checked, and those still
 * unloaded. None for one stored with WHEN, IF, and THEN, or when the page
 * is not loaded. Pass `background = false` when checking or running without
 * scheduling background reads.
 */
export function automationValuesFor(
  automation: Automation,
  page: string,
  background = true,
): {
  handles: Record<string, AutomationHandle>
  labels: Record<string, string>
  checked: string[]
  unloaded: string[]
} {
  const crdt = pageDocumentState.crdt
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

/**
 * An automation as a device's run gathers its values: one stored with
 * rules with its values and WHEN derived (`resolveAutomation`), in the
 * shape of one stored with WHEN, IF, and THEN; any other as it is.
 */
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

/**
 * Tells the page's document which page it is and the names the app knows
 * the values of `automations` by, so a run inside a write reads its own
 * page's values and names them as the app does (DR-0074 decision 9).
 */
export function tellAutomationValues(
  automations: readonly Automation[],
  page: string,
): void {
  const crdt = pageDocumentState.crdt
  if (!crdt || !page || !automations.some(hasRules)) return
  const labels: Record<string, string> = {}
  for (const automation of automations) {
    Object.assign(labels, automationValuesFor(automation, page).labels)
  }
  crdt.setPageId(page)
  crdt.setAutomationLabels(JSON.stringify(labels))
}
