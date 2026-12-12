import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import {
  declarePage,
  initWasm,
  parseSnapshot,
  propertiesById,
  readAutomationTraces,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { authState } from '@/lib/app/core/auth.svelte'
import type { Automation, AutomationHandle } from '@/lib/models/automations/automations'
import {
  type DocumentId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * FR-AUTO-044, FR-AUTO-086, FR-AUTO-090 (DR-0066): the device runs, beside
 * a write of the open page, only what the core left to it (an automation
 * the core ran inside the write never runs again), with a checklist's
 * members now and as they were, each where its values are; a list whose
 * checklist is no checklist of the page fails the run with why. The page
 * is a real copy of the core; other documents, access, and notices are
 * faked.
 */

// Documents other than the open page, as their own copies see them.
const elsewhere = vi.hoisted(() => ({
  documents: new Map<string, unknown>(),
  sent: [] as string[],
  fail: new Set<string>(),
  beforeRead: null as ((id: string) => Promise<void>) | null,
}))
const told = vi.hoisted(() => ({ notices: [] as string[], errors: [] as string[] }))
const device = vi.hoisted(() => ({ runs: 0 }))
const access = vi.hoisted(() => ({
  state: {
    pageCanWrite: true,
    pageSchemaBlocked: false,
    accessRelations: [] as unknown[],
    accessControl: null,
    hydratedDocuments: {} as Record<string, unknown>,
    deniedReferenceIds: {} as Record<string, true>,
    pageAccessCache: {} as Record<string, { read: boolean; write: boolean }>,
  },
  canRead: (_id?: string | null): boolean => true,
  canWrite: (_id?: string | null): boolean => true,
}))

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  withDocumentSocket: vi.fn(
    async (
      id: string,
      action: (document: WasmCrdtDocument, socket: { sendUpdate: (update: Uint8Array) => void }) => void,
    ) => {
      if (elsewhere.beforeRead) await elsewhere.beforeRead(id)
      if (elsewhere.fail.has(id)) throw new Error('socket offline')
      const document = elsewhere.documents.get(id) as WasmCrdtDocument
      action(document, { sendUpdate: () => elsewhere.sent.push(id) })
    },
  ),
}))

// Every run the device makes goes through the core's runAutomation.
vi.mock('@/lib/api/wasm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/wasm')>()
  return {
    ...actual,
    runAutomation: (...args: Parameters<typeof actual.runAutomation>) => {
      device.runs += 1
      return actual.runAutomation(...args)
    },
  }
})

// Mocked without importOriginal: access.svelte transitively imports
// automationHandles via routing -> automations, so importOriginal would bind
// automationHandles to the real unmocked access module.
vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: access.state,
  failedDocumentRequests: new Map(),
  canReadReference: (id?: string | null) => access.canRead(id),
  canWriteLocally: (id?: string | null) => access.canWrite(id),
  canWriteReference: (id?: string | null) => access.canWrite(id),
  cachedWriteAccess: (id?: string) => access.canWrite(id),
  requireLocalWrite: (id?: string | null) => access.canWrite(id),
  requirePageWrite: () => access.state.pageCanWrite,
  createAccessControl: () => null,
  rebuildAccessControl: () => {},
  refreshAccessRelations: async () => {},
  syncReferenceTargets: () => {},
  ensureReferenceMetadata: () => {},
  referenceAccess: () => 'readable',
  referenceVisible: () => ({ visible: true, request: false, offline: false }),
  referenceOfflineUnavailable: () => false,
  referenceReadState: () => 'readable',
  filterReadableDocuments: <T,>(docs: T[]) => docs,
}))

vi.mock('@/lib/app/core/notices.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/notices.svelte')>()),
  showNotice: (message: string) => told.notices.push(message),
  showError: (message: string) => told.errors.push(message),
}))

const { reportLocalChanges } = await import('@/lib/api/automationReports')
const { automationRunsSettled } = await import('./automationRunner')
const { pageDocumentState, refreshSnapshot } = await import('@/lib/app/page/pageDocument.svelte')
const { pageSectionsState } = await import('@/lib/app/page/pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { withDocumentSocket } = await import('@/lib/api/documentSockets')
const { automationValuesFor, forgetOtherPages, OTHER_PAGES_KEPT, readOtherPages } = await import(
  './automationHandles'
)
const { reportFor, rulesContext } = await import('./automations.svelte')

/** A checklist of the page whole: each entry's `checked` and `label`. */
const tasks: AutomationHandle = {
  kind: 'list',
  block: 'list',
  in_page: true,
  fields: { checked: { name: 'checked', type: 'boolean' }, label: { name: 'label', type: 'string' } },
  source: { kind: 'checklist', label: 'Tasks', block: 'list', fields: { checked: 'checked', label: 'label' } },
}

/**
 * An entry of the checklist `list`, its label in `text:labels`: rich text
 * when `label` is markup in the format's names, plain text otherwise
 * (DR-0068 (d)).
 */
function own(id: string, label: string, checked: boolean) {
  const rich = label.startsWith('<')
  return {
    block: { id, type: 'entry', label: rich ? '' : label, checked, indent: 0 },
    parent: 'list',
    ...(rich ? { label: `<rich-text v="1">${label}</rich-text>` } : {}),
  }
}

function pointing(id: string, page: string) {
  return { block: { id, type: 'entry', page: { $ref: page, label: 'title', done: 'done' }, indent: 0 }, parent: 'list' }
}

/** Another document holding `properties`, as its own copy reads it. */
function otherDocument(properties: Record<string, unknown>): DocumentId {
  const id = newDocumentId()
  const document = new WasmCrdtDocument()
  for (const [key, value] of Object.entries(properties)) document.setProperty(key, JSON.stringify(value))
  document.takeLocalChanges()
  elsewhere.documents.set(id, document)
  return id
}

/** Opens a page with the checklist `list` of `entries` and `automations`. */
function openPage(entries: unknown[], automations: Record<string, unknown>): WasmCrdtDocument {
  const page = new WasmCrdtDocument()
  page.setPageBlocks(JSON.stringify([{ id: 'list', type: 'checklist' }]))
  page.addBlocks(JSON.stringify(entries))
  for (const [id, automation] of Object.entries(automations)) page.setAutomation(id, JSON.stringify(automation))
  page.takeAutomationRuns()
  page.takeLocalChanges()
  routingState.selectedId = newDocumentId()
  pageDocumentState.crdt = page
  pageDocumentState.socket = { sendUpdate: vi.fn() } as unknown as DocumentSocket
  refreshSnapshot()
  return page
}

/** Hands on what the page's last write changed, as the page's writer does, and waits for the runs. */
async function reportPage(page: WasmCrdtDocument): Promise<void> {
  reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
  await automationRunsSettled()
}

function property(document: WasmCrdtDocument, name: string): unknown {
  return parseSnapshot(document).properties[name]
}

const boolean = (value: boolean) => ({ type: 'boolean', value })
const integer = (value: number) => ({ type: 'integer', value })

describe('the automations the device runs beside a write', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    accessState.pageCanWrite = true
    accessState.pageSchemaBlocked = false
    access.canRead = () => true
    access.canWrite = () => true
    elsewhere.documents.clear()
    elsewhere.sent = []
    elsewhere.fail.clear()
    elsewhere.beforeRead = null
    forgetOtherPages()
    vi.mocked(withDocumentSocket).mockClear()
    told.notices = []
    told.errors = []
    device.runs = 0
  })

  // FR-AUTO-010, FR-AUTO-044 (DR-0066): the core runs the automation that
  // uses only the page inside the tick and leaves the one that writes
  // another document to the device, which runs that one alone, once.
  it('never runs again an automation the core ran inside the write', async () => {
    const tally = otherDocument({})
    const page = openPage([own('e1', 'Plan', false), own('e2', 'Build', false)], {
      a1: {
        name: 'Progress',
        enabled: true,
        context: { tasks, progress: { kind: 'property', name: 'Progress', type: 'integer' } },
        when: [{ kind: 'changed', handle: 'tasks.checked' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
        then: [{ kind: 'set', handle: 'progress', value: 'tasks.count(|t| t.checked) * 100 / tasks.count()' }],
      },
      a2: {
        name: 'Tally',
        enabled: true,
        context: { tasks, ticked: { kind: 'property', name: 'Ticked', document: tally, type: 'integer' } },
        when: [{ kind: 'changed', handle: 'tasks.checked' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
        then: [{ kind: 'set', handle: 'ticked', value: 'tasks.count(|t| t.checked)' }],
      },
    })

    page.setBlockFields('e1', JSON.stringify({ checked: true }))
    expect(property(page, 'Progress')).toEqual(integer(50))
    await reportPage(page)

    expect(device.runs).toBe(1)
    expect(property(elsewhere.documents.get(tally) as WasmCrdtDocument, 'Ticked')).toEqual(integer(1))
    expect(elsewhere.sent).toEqual([tally])
    expect(told.notices).toEqual(['Automation “Tally” changed Ticked'])
    expect(told.errors).toEqual([])
    // A change that fires nothing the core leaves runs nothing here.
    page.setProperty('Other', JSON.stringify({ type: 'string', value: 'x' }))
    await reportPage(page)
    expect(device.runs).toBe(1)
  })

  // FR-AUTO-044, FR-AUTO-086, FR-AUTO-040 (DR-0066): an automation over a
  // checklist that also reads another document is left to the device, which
  // runs it with the members it held before the change: a removed entry is
  // told as it was, its label as the text it showed.
  it('runs a checklist on the device with its members before', async () => {
    const other = otherDocument({ title: 'Elsewhere' })
    const page = openPage(
      [own('e1', 'Plan', false), own('e2', 'Build', false), own('e3', '<p>Ship &amp; <b>go</b></p>', false)],
      {
        a1: {
          name: 'Farewell',
          enabled: true,
          context: {
            tasks,
            note: { kind: 'property', name: 'Note', type: 'string' },
            other: { kind: 'property', name: 'title', document: other, type: 'string' },
          },
          when: [{ kind: 'removed', handle: 'tasks' }],
          if: ['other != ""'],
          // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
          then: [
            {
              kind: 'set',
              handle: 'note',
              // biome-ignore lint/suspicious/noTemplateCurlyInString: a Rhai template, not a JavaScript one.
              value: '`${trigger.removed[0].label} of ${old.tasks.count()}, ${tasks[0].label} and ${tasks[1].label} left`',
            },
          ],
        },
      },
    )

    page.removeBlocks(JSON.stringify(['e3']))
    expect(property(page, 'Note')).toBeUndefined()
    await reportPage(page)

    expect(device.runs).toBe(1)
    expect(told.errors).toEqual([])
    expect(property(page, 'Note')).toEqual({ type: 'string', value: 'Ship & go of 3, Plan and Build left' })
    expect(told.notices).toEqual(['Automation “Farewell” changed Note'])
  })

  // FR-AUTO-083, FR-AUTO-054, FR-CHECK-092 (DR-0066, DR-0068): For each
  // over such a checklist writes every entry in the page, one stored
  // pointing at a page included, and leaves that page alone; the notice
  // names each by its place.
  it('writes each entry in the page and names it by its place', async () => {
    const release = otherDocument({ title: 'Release', done: boolean(false) })
    const other = otherDocument({ title: 'Elsewhere' })
    const page = openPage([own('e1', 'Plan', false), pointing('e2', release), own('e3', 'Ship', true)], {
      a1: {
        name: 'Close all',
        enabled: true,
        context: {
          tasks,
          done: { kind: 'property', name: 'Done', type: 'boolean' },
          other: { kind: 'property', name: 'title', document: other, type: 'string' },
        },
        when: [{ kind: 'changed', handle: 'done' }],
        if: ['done', 'other != ""'],
        // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
        then: [
          {
            kind: 'for_each',
            list: 'tasks',
            item: 'task',
            // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
            then: [{ kind: 'set', handle: 'task.checked', value: 'true' }],
          },
        ],
      },
    })

    page.setProperty('Done', JSON.stringify(boolean(true)))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(JSON.parse(page.block('e1'))).toMatchObject({ checked: true })
    expect(JSON.parse(page.block('e2'))).toMatchObject({ checked: true })
    expect(JSON.parse(page.block('e2')).page).toBeUndefined()
    // The page the entry pointed at is not written.
    expect(property(elsewhere.documents.get(release) as WasmCrdtDocument, 'done')).toEqual(boolean(false))
    expect(elsewhere.sent).toEqual([])
    // Ship was ticked already: only what changed is told.
    expect(told.notices).toEqual(['Automation “Close all” changed Tasks › Entry 1 › checked, Tasks › Entry 2 › checked'])
  })

  // FR-AUTO-090 (DR-0066): a list whose checklist is now a view of another
  // page's names no checklist of the page: the run fails with why and
  // reads and writes nothing through it.
  it('fails a run whose list became a view, saying why', async () => {
    const tally = otherDocument({})
    const page = openPage([own('e1', 'Plan', true)], {
      a1: {
        name: 'Tally',
        enabled: true,
        context: {
          tasks,
          done: { kind: 'property', name: 'Done', type: 'boolean' },
          ticked: { kind: 'property', name: 'Ticked', document: tally, type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'done' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
        then: [{ kind: 'set', handle: 'ticked', value: 'tasks.count(|t| t.checked)' }],
      },
    })
    page.setBlock(JSON.stringify({ id: 'list', type: 'view', view: { $ref: newDocumentId(), block: 'list' } }))
    page.takeLocalChanges()

    page.setProperty('Done', JSON.stringify(boolean(true)))
    await reportPage(page)

    expect(told.errors).toEqual(['Automation “Tally” failed: its list ‘Tasks’ names no checklist of this page'])
    expect(device.runs).toBe(0)
    expect(property(elsewhere.documents.get(tally) as WasmCrdtDocument, 'Ticked')).toBeUndefined()
    expect(elsewhere.sent).toEqual([])
  })

  // FR-AUTO-091, FR-CHECK-074 (DR-0067): a block inside the checklist that
  // is no entry is no member of its list on the device either.
  it('counts no block inside the checklist that is no entry among its members', async () => {
    const tally = otherDocument({})
    const page = openPage(
      [
        own('e1', 'Plan', true),
        { block: { id: 'v1', type: 'view', checked: true }, parent: 'list' },
        { block: { id: 'x1', type: 'poll' }, parent: 'list' },
        own('e2', 'Ship', false),
      ],
      {
        a1: {
          name: 'Tally',
          enabled: true,
          context: {
            tasks,
            done: { kind: 'property', name: 'Done', type: 'boolean' },
            ticked: { kind: 'property', name: 'Ticked', document: tally, type: 'integer' },
          },
          when: [{ kind: 'changed', handle: 'done' }],
          if: [],
          // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
          then: [{ kind: 'set', handle: 'ticked', value: 'tasks.count() * 10 + tasks.count(|t| t.checked)' }],
        },
      },
    )

    page.setProperty('Done', JSON.stringify(boolean(true)))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(elsewhere.documents.get(tally) as WasmCrdtDocument, 'Ticked')).toEqual(integer(21))
  })

  // FR-AUTO-091, FR-AUTO-092 (DR-0067): the core names each block a
  // checklist held before with its type then; only one that was an entry
  // was a member, as the core reads it.
  it('counts no block that was no entry among the members before', async () => {
    const other = otherDocument({ title: 'Elsewhere' })
    const page = openPage(
      [
        { block: { id: 'x1', type: 'poll' }, parent: 'list' },
        own('e1', 'Plan', false),
        { block: { id: 'v1', type: 'view', checked: true }, parent: 'list' },
        own('e2', 'Build', false),
        own('e3', 'Ship', false),
      ],
      {
        a1: {
          name: 'Farewell',
          enabled: true,
          context: {
            tasks,
            note: { kind: 'property', name: 'Note', type: 'string' },
            other: { kind: 'property', name: 'title', document: other, type: 'string' },
          },
          when: [{ kind: 'removed', handle: 'tasks' }],
          if: ['other != ""'],
          // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
          then: [
            {
              kind: 'set',
              handle: 'note',
              // biome-ignore lint/suspicious/noTemplateCurlyInString: a Rhai template, not a JavaScript one.
              value: '`${trigger.removed[0].label} of ${old.tasks.count()}, ${tasks.count()} left`',
            },
          ],
        },
      },
    )

    page.removeBlocks(JSON.stringify(['e3']))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(page, 'Note')).toEqual({ type: 'string', value: 'Ship of 3, 2 left' })
  })

  // FR-AUTO-054, FR-AUTO-091 (DR-0067): a notice names an entry by its
  // place among the checklist's entries, as the picker numbers them: a
  // block inside it that is no entry takes no number and is not written.
  it('numbers only entries in the notice of a write', async () => {
    const other = otherDocument({ title: 'Elsewhere' })
    const page = openPage(
      [
        { block: { id: 'x1', type: 'poll' }, parent: 'list' },
        own('e1', 'Plan', false),
        { block: { id: 'v1', type: 'view' }, parent: 'list' },
        own('e2', 'Build', false),
        own('e3', 'Ship', true),
      ],
      {
        a1: {
          name: 'Close all',
          enabled: true,
          context: {
            tasks,
            done: { kind: 'property', name: 'Done', type: 'boolean' },
            other: { kind: 'property', name: 'title', document: other, type: 'string' },
          },
          when: [{ kind: 'changed', handle: 'done' }],
          if: ['done', 'other != ""'],
          // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
          then: [
            {
              kind: 'for_each',
              list: 'tasks',
              item: 'task',
              // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
              then: [{ kind: 'set', handle: 'task.checked', value: 'true' }],
            },
          ],
        },
      },
    )

    page.setProperty('Done', JSON.stringify(boolean(true)))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(told.notices).toEqual(['Automation “Close all” changed Tasks › Entry 1 › checked, Tasks › Entry 2 › checked'])
    expect(JSON.parse(page.block('x1')).checked).toBeUndefined()
    expect(JSON.parse(page.block('v1')).checked).toBeUndefined()
  })

  // FR-AUTO-044, FR-AUTO-222 (DR-0074 package P2d): a rule reading another
  // page's value is left to the device, which resolves that value from
  // that page's own document and reads it there.
  it('runs a rule reading another page’s value from that page', async () => {
    const other = otherPage({ Ready: boolean(true) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    const rule = goWhenReady(page, other)
    page.setAutomation('r1', JSON.stringify(rule))
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()

    writePageProperty(page, pageId, 'Go', boolean(true))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(page, 'Note')).toEqual({ type: 'string', value: 'go' })
    expect(told.notices).toEqual(['Automation “Go when ready” changed Note'])
  })

  // FR-AUTO-044, FR-AUTO-222 (DR-0074 package P2d): a rule writing another
  // page's property resolves it from that page and writes it there.
  it('runs a rule writing another page’s property to that page', async () => {
    const other = otherPage({ Ready: boolean(false) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    const rule = markOtherReady(page, other)
    page.setAutomation('w1', JSON.stringify(rule))
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()

    writePageProperty(page, pageId, 'Go', boolean(true))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(elsewhere.documents.get(other) as WasmCrdtDocument, 'Ready')).toEqual(
      boolean(true),
    )
    expect(elsewhere.sent).toEqual([other])
    expect(told.notices).toEqual(['Automation “Mark ready” changed Ready'])
  })

  // FR-AUTO-044, FR-AUTO-222 (DR-0074 package P2d): a rule naming an
  // unreadable or unwritable page (or a read-only own page) is left alone
  // without opening it or showing an error.
  it('leaves a rule naming an unreadable or unwritable page alone without a word', async () => {
    const other = otherPage({ Ready: boolean(true) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    page.setAutomation('r1', JSON.stringify(goWhenReady(page, other)))
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()

    // Unreadable other page: silent, never opens socket.
    access.canRead = (id) => id !== other
    writePageProperty(page, pageId, 'Go', boolean(true))
    await reportPage(page)
    expect(told.errors).toEqual([])
    expect(told.notices).toEqual([])
    expect(device.runs).toBe(0)
    expect(withDocumentSocket).not.toHaveBeenCalled()
    expect(property(page, 'Note')).toEqual({ type: 'string', value: '' })

    // Read-only own page: silent and never opens other page even if offline.
    access.canRead = () => true
    accessState.pageCanWrite = false
    elsewhere.fail.add(other)
    writePageProperty(page, pageId, 'Go', boolean(false))
    await reportPage(page)
    expect(told.errors).toEqual([])
    expect(told.notices).toEqual([])
    expect(device.runs).toBe(0)
    expect(withDocumentSocket).not.toHaveBeenCalled()
    expect(property(page, 'Note')).toEqual({ type: 'string', value: '' })
    elsewhere.fail.delete(other)

    // Unwritable target on another page: silent, never opens target even if offline.
    accessState.pageCanWrite = true
    const target = otherPage({ Ready: boolean(false) })
    const page2 = openPage([], {})
    const page2Id = routingState.selectedId ?? ''
    page2.setAutomation('w1', JSON.stringify(markOtherReady(page2, target)))
    page2.takeAutomationRuns()
    page2.takeLocalChanges()
    refreshSnapshot()
    access.canWrite = (id) => id !== target
    elsewhere.fail.add(target)
    writePageProperty(page2, page2Id, 'Go', boolean(true))
    await reportPage(page2)
    expect(told.errors).toEqual([])
    expect(told.notices).toEqual([])
    expect(device.runs).toBe(0)
    expect(withDocumentSocket).not.toHaveBeenCalled()
    expect(elsewhere.sent).toEqual([])
    expect(property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Ready')).toEqual(
      boolean(false),
    )
  })

  // FR-AUTO-044, FR-AUTO-222: a failed read of another page during a run
  // reports the read failure (not a missing variable) and retries next time.
  it('reports a failed read of another page during a run and retries next time', async () => {
    const other = otherPage({ Ready: boolean(true) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    page.setAutomation('r1', JSON.stringify(goWhenReady(page, other)))
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()

    elsewhere.fail.add(other)
    writePageProperty(page, pageId, 'Go', boolean(true))
    await reportPage(page)
    expect(told.errors).toEqual(['Automation “Go when ready” failed: socket offline'])
    expect(device.runs).toBe(0)
    expect(property(page, 'Note')).toEqual({ type: 'string', value: '' })

    // Once reachable again, the next change resolves and runs cleanly.
    told.errors = []
    elsewhere.fail.delete(other)
    writePageProperty(page, pageId, 'Go', boolean(false))
    await reportPage(page)
    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(page, 'Note')).toEqual({ type: 'string', value: 'go' })
  })
})

/** Another page holding `properties`, each by an id of its own, as its own copy reads it. */
function otherPage(properties: Record<string, unknown>): DocumentId {
  const id = newDocumentId()
  const document = new WasmCrdtDocument()
  declarePage(document, id)
  for (const [name, value] of Object.entries(properties)) writePageProperty(document, id, name, value)
  document.takeLocalChanges()
  elsewhere.documents.set(id, document)
  return id
}

/** The id of the property `name` of `document`. */
function propertyId(document: WasmCrdtDocument, name: string): string {
  return propertiesById(document).find((held) => held.name === name)?.id ?? ''
}

/**
 * A rule of the open page `page`: when its Go changes, and the page
 * `other`'s property `otherProp` (default `Ready`) is true, its Note is `go`.
 * Gives the page its Go and Note.
 */
function goWhenReady(page: WasmCrdtDocument, other: string, otherProp?: string): Automation {
  const pageId = routingState.selectedId ?? ''
  declarePage(page, pageId)
  writePageProperty(page, pageId, 'Go', boolean(false))
  writePageProperty(page, pageId, 'Note', { type: 'string', value: '' })
  const value = (doc: string, property: string) => `<value doc="${doc}" property="${property}"/>`
  const expression = (text: string) => `<expression v="1">${text}</expression>`
  const ready =
    otherProp ?? propertyId(elsewhere.documents.get(other) as WasmCrdtDocument, 'Ready')
  return {
    name: 'Go when ready',
    enabled: true,
    rules: [
      {
        on: expression(`${value(pageId, propertyId(page, 'Go'))}.changed`),
        if: [expression(`${value(other, ready)} == true`)],
        // biome-ignore lint/suspicious/noThenProperty: a rule's stored THEN list (DR-0071); an array is no thenable.
        then: [
          {
            kind: 'set',
            target: { value: { doc: pageId, property: propertyId(page, 'Note') } },
            value: expression('&quot;go&quot;'),
          },
        ],
      },
    ],
  } as unknown as Automation
}

/**
 * A rule of the open page `page`: when its Go changes, sets `other`'s
 * `Ready` property to `true`.
 */
function markOtherReady(page: WasmCrdtDocument, other: string): Automation {
  const pageId = routingState.selectedId ?? ''
  declarePage(page, pageId)
  writePageProperty(page, pageId, 'Go', boolean(false))
  const value = (doc: string, property: string) => `<value doc="${doc}" property="${property}"/>`
  const expression = (text: string) => `<expression v="1">${text}</expression>`
  const ready = propertyId(elsewhere.documents.get(other) as WasmCrdtDocument, 'Ready')
  return {
    name: 'Mark ready',
    enabled: true,
    rules: [
      {
        on: expression(`${value(pageId, propertyId(page, 'Go'))}.changed`),
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: a rule's stored THEN list (DR-0071); an array is no thenable.
        then: [
          {
            kind: 'set',
            target: { value: { doc: other, property: ready } },
            value: expression('true'),
          },
        ],
      },
    ],
  } as unknown as Automation
}

/*
 * FR-AUTO-222 (DR-0074 package P2d): what other pages resolve for the
 * values a page's automations read of them is read once from each, in the
 * background where something shows it, and kept for the most pages; the
 * page read longest ago goes first.
 */
describe('another page’s values an automation reads', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    access.canRead = () => true
    access.canWrite = () => true
    elsewhere.documents.clear()
    elsewhere.fail.clear()
    elsewhere.beforeRead = null
    forgetOtherPages()
    vi.mocked(withDocumentSocket).mockClear()
  })

  it('reads each page once and keeps what it found', async () => {
    const other = otherPage({ Ready: boolean(true), Count: integer(3) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    const rule = goWhenReady(page, other)
    const countId = propertyId(elsewhere.documents.get(other) as WasmCrdtDocument, 'Count')
    const countRule = goWhenReady(page, other, countId)
    const named = (handles: Record<string, AutomationHandle>) =>
      Object.values(handles).filter(
        (handle) => handle.kind === 'property' && handle.document === other,
      )

    // Not read yet: nothing resolved until readOtherPages completes.
    await readOtherPages([rule], pageId)
    expect(named(automationValuesFor(rule, pageId).handles)).toEqual([
      { kind: 'property', name: 'Ready', document: other, type: 'boolean' },
    ])
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    // Asked already: not read again, unless a run asks for it as it is now.
    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    // Another automation reading a different property of the same page merges it in.
    await readOtherPages([countRule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(2)
    expect(named(automationValuesFor(countRule, pageId).handles)).toEqual([
      { kind: 'property', name: 'Count', document: other, type: 'integer' },
    ])
    // Refreshing one automation's property preserves other cached properties of that page.
    await readOtherPages([rule], pageId, true)
    expect(withDocumentSocket).toHaveBeenCalledTimes(3)
    expect(named(automationValuesFor(countRule, pageId).handles)).toEqual([
      { kind: 'property', name: 'Count', document: other, type: 'integer' },
    ])
  })

  it('hides cached handles when read access is revoked and never reads unreadable pages', async () => {
    const other = otherPage({ Ready: boolean(true) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    const rule = goWhenReady(page, other)

    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    expect(
      Object.values(automationValuesFor(rule, pageId).handles).some(
        (handle) => handle.kind === 'property' && handle.document === other,
      ),
    ).toBe(true)

    // Revoke read access: cached handle is no longer exposed and refresh skips the page.
    access.canRead = (id) => id !== other
    const afterRevoke = automationValuesFor(rule, pageId)
    expect(
      Object.values(afterRevoke.handles).filter(
        (handle) => handle.kind === 'property' && handle.document === other,
      ),
    ).toEqual([])
    expect(afterRevoke.checked).toEqual([])
    expect(afterRevoke.unloaded).toHaveLength(1)
    await readOtherPages([rule], pageId, true)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
  })

  it('caches a missing property on a loaded page, reports it on analysis, and refreshes when asked again', async () => {
    const other = otherPage({ Ready: boolean(true) })
    const missingProp = newDocumentId()
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    const rule = goWhenReady(page, other, missingProp)

    // Before reading `other`, unloaded other-page property produces no false error
    // and rulesContext types it as `any`.
    // Prevent background fetch while asserting the pre-read state.
    elsewhere.fail.add(other)
    const before = reportFor(rule)
    expect(before.problems).toEqual([])
    expect(before.analysis?.documents).toContain(other)
    const missingName = `v_${other.replaceAll('-', '_')}_prop_${missingProp.replaceAll('-', '_')}`
    const draft = {
      id: 'd1',
      name: 'Go when ready',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" property="${propertyId(page, 'Go')}"/>.changed</expression>`,
          if: [`<expression v="1"><value doc="${other}" property="${missingProp}"/> == true</expression>`],
          actions: [
            {
              kind: 'set' as const,
              target: { doc: pageId, property: propertyId(page, 'Note') },
              value: '<expression v="1">&quot;go&quot;</expression>',
            },
          ],
        },
      ],
    }
    expect(rulesContext(draft).env[missingName]).toEqual({ type: 'any' })
    elsewhere.fail.delete(other)
    vi.mocked(withDocumentSocket).mockClear()

    // Once read, the missing property is remembered as asked (not re-fetched)
    // and both analysis and rulesContext treat it as missing (FR-AUTO-123).
    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    const afterMissing = reportFor(rule)
    expect(afterMissing.problems.length).toBeGreaterThan(0)
    expect(
      afterMissing.problems.some((problem) => problem.message.includes('This value is missing')),
    ).toBe(true)
    expect(rulesContext(draft).env[missingName]).toBeUndefined()

    // A previously found property that is later deleted drops on refresh (`again = true`),
    // and reappears if restored and refreshed again.
    const foundRule = goWhenReady(page, other)
    const otherDoc = elsewhere.documents.get(other) as WasmCrdtDocument
    const snapshotWithReady = otherDoc.encodeState()
    await readOtherPages([foundRule], pageId)
    expect(reportFor(foundRule).problems).toEqual([])
    otherDoc.removePropertyById(propertyId(otherDoc, 'Ready'))
    await readOtherPages([foundRule], pageId, true)
    expect(
      Object.values(automationValuesFor(foundRule, pageId).handles).filter(
        (handle) => handle.kind === 'property' && handle.document === other,
      ),
    ).toEqual([])
    expect(
      reportFor(foundRule).problems.some((problem) =>
        problem.message.includes('This value is missing'),
      ),
    ).toBe(true)
    const restored = new WasmCrdtDocument()
    restored.loadSnapshot(snapshotWithReady)
    declarePage(restored, other)
    elsewhere.documents.set(other, restored)
    await readOtherPages([foundRule], pageId, true)
    expect(reportFor(foundRule).problems).toEqual([])
  })

  it('retries a failed other-page read on the next explicit request', async () => {
    const other = otherPage({ Ready: boolean(true) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    const rule = goWhenReady(page, other)

    elsewhere.fail.add(other)
    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    expect(automationValuesFor(rule, pageId).checked).toEqual([])

    elsewhere.fail.delete(other)
    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(2)
    expect(
      Object.values(automationValuesFor(rule, pageId).handles).filter(
        (handle) => handle.kind === 'property' && handle.document === other,
      ),
    ).toEqual([{ kind: 'property', name: 'Ready', document: other, type: 'boolean' }])
  })

  it('serializes concurrent reads of the same page without duplicate fetches', async () => {
    const other = otherPage({ Ready: boolean(true), Count: integer(2) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    const readyRule = goWhenReady(page, other)
    const countRule = goWhenReady(
      page,
      other,
      propertyId(elsewhere.documents.get(other) as WasmCrdtDocument, 'Count'),
    )

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    elsewhere.beforeRead = async () => {
      await gate
    }

    const first = readOtherPages([readyRule], pageId)
    const duplicate = readOtherPages([readyRule], pageId)
    const secondProp = readOtherPages([countRule], pageId)
    release()
    await Promise.all([first, duplicate, secondProp])

    // Duplicate read for `Ready` saw it cached after the first finished; `Count` did 1 read.
    expect(withDocumentSocket).toHaveBeenCalledTimes(2)
    expect(
      Object.values(automationValuesFor(readyRule, pageId).handles).some(
        (handle) => handle.kind === 'property' && handle.name === 'Ready',
      ),
    ).toBe(true)
    expect(
      Object.values(automationValuesFor(countRule, pageId).handles).some(
        (handle) => handle.kind === 'property' && handle.name === 'Count',
      ),
    ).toBe(true)
  })

  it('drops the page read longest ago past the most it keeps', async () => {
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    const rules = Array.from({ length: OTHER_PAGES_KEPT + 1 }, () =>
      goWhenReady(page, otherPage({ Ready: boolean(true) })),
    )
    for (const rule of rules) await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(OTHER_PAGES_KEPT + 1)
    const reads = (rule: Automation) =>
      Object.values(automationValuesFor(rule, pageId).handles).filter(
        (handle) => handle.kind === 'property' && handle.name === 'Ready',
      ).length
    expect(reads(rules[OTHER_PAGES_KEPT] as Automation)).toBe(1)
    expect(reads(rules[1] as Automation)).toBe(1)
    // The first was dropped: shown as not read, without triggering an LRU thrash loop.
    expect(reads(rules[0] as Automation)).toBe(0)
    await Promise.resolve()
    expect(withDocumentSocket).toHaveBeenCalledTimes(OTHER_PAGES_KEPT + 1)
    // Explicit read fetches it again cleanly.
    await readOtherPages([rules[0] as Automation], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(OTHER_PAGES_KEPT + 2)
    expect(reads(rules[0] as Automation)).toBe(1)
  })
})

/*
 * DR-0060 stage 3 (FR-AUTO-223–227): own-page table automations resolve and
 * run natively inside the Rust CRDT write (never triggering the device runner);
 * cross-page rules combining an own-page table with another page's property
 * run cleanly on the device, validating table/row membership, filtering only
 * `row` blocks (never `column` or foreign blocks), and naming rows and columns
 * by place and display label.
 */
describe('table block automations in-write and on the device (FR-AUTO-223–227)', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    accessState.pageCanWrite = true
    accessState.pageSchemaBlocked = false
    access.canRead = () => true
    access.canWrite = () => true
    elsewhere.documents.clear()
    elsewhere.sent = []
    elsewhere.fail.clear()
    elsewhere.beforeRead = null
    forgetOtherPages()
    vi.mocked(withDocumentSocket).mockClear()
    told.notices = []
    told.errors = []
    device.runs = 0
    pageSectionsState.pageSections = []
  })

  function openTablePage() {
    const pageId = newDocumentId()
    const headingId = newSectionId()
    const tableId = newSectionId()
    const colAmount = newColumnId()
    const colStatus = newColumnId()
    const row1 = newRowId()
    const row2 = newRowId()

    const page = new WasmCrdtDocument()
    declarePage(page, pageId)
    writePageProperty(page, pageId, 'Total', integer(0))
    writePageProperty(page, pageId, 'Note', { type: 'string', value: '' })
    page.setPageBlocks(
      JSON.stringify([
        { id: headingId, type: 'heading', level: 2, value: '<p>Budget</p>' },
        { id: tableId, type: 'table' },
      ]),
    )
    page.addBlocks(
      JSON.stringify([
        { block: { id: colAmount, type: 'column', name: 'Amount', columnType: 'integer' }, parent: tableId },
        { block: { id: colStatus, type: 'column', name: 'Status', columnType: 'string' }, parent: tableId },
        {
          block: {
            id: row1,
            type: 'row',
            [colAmount]: integer(10),
            [colStatus]: { type: 'string', value: 'Open' },
          },
          parent: tableId,
        },
        {
          block: {
            id: row2,
            type: 'row',
            [colAmount]: integer(25),
            [colStatus]: { type: 'string', value: 'Open' },
          },
          parent: tableId,
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    pageDocumentState.socket = { sendUpdate: vi.fn() } as unknown as DocumentSocket
    refreshSnapshot()
    pageSectionsState.pageSections = [
      { id: headingId, type: 'heading', level: 2, value: '<p>Budget</p>' },
      { id: tableId, type: 'table' },
    ] as PageSectionEntry[]

    return { page, pageId, tableId, colAmount, colStatus, row1, row2 }
  }

  // FR-AUTO-223, FR-AUTO-226, FR-AUTO-227: own-page table rule with column
  // trigger (`#Table.#Col.changed`) and column projection (`#Table.#Col.sum()`)
  // runs natively inside the write and never runs on the device runner.
  it('runs an own-page table rule natively inside the write without invoking the device runner', async () => {
    const { page, pageId, tableId, colAmount, row1 } = openTablePage()
    const totalId = propertyId(page, 'Total')
    const rule = {
      name: 'Sum budget',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.changed</expression>`,
          if: [],
          // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list (DR-0071).
          then: [
            {
              kind: 'set',
              target: { value: { doc: pageId, property: totalId } },
              value: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.sum()</expression>`,
            },
          ],
        },
      ],
    }
    page.setAutomation('t1', JSON.stringify(rule))
    page.takeAutomationRuns()
    page.takeLocalChanges()

    page.setBlockFields(row1, JSON.stringify({ [colAmount]: integer(30) }))
    expect(property(page, 'Total')).toEqual(integer(55))
    await reportPage(page)

    expect(device.runs).toBe(0)
    expect(told.errors).toEqual([])
  })

  // FR-AUTO-223, FR-AUTO-224, FR-AUTO-225: a rule combining an own-page table
  // with another page's property runs on the device, writes other-page and
  // own-page row cells (via For each), handles removed rows via inside-before,
  // and names writes with Row N + column display names (never column UUIDs).
  it('runs a cross-page rule combining an own-page table with another page on the device', async () => {
    const other = otherPage({ Active: boolean(true), Summary: integer(0) })
    const otherDoc = elsewhere.documents.get(other) as WasmCrdtDocument
    const activeId = propertyId(otherDoc, 'Active')
    const summaryId = propertyId(otherDoc, 'Summary')
    const { page, pageId, tableId, colAmount, colStatus, row1, row2 } = openTablePage()
    const noteId = propertyId(page, 'Note')

    const syncRule = {
      name: 'Review budget',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.changed</expression>`,
          if: [`<expression v="1"><value doc="${other}" property="${activeId}"/> == true</expression>`],
          // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list (DR-0071).
          then: [
            {
              kind: 'set',
              target: { value: { doc: other, property: summaryId } },
              value: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.sum()</expression>`,
            },
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${pageId}" block="${tableId}"/></expression>`,
              item: 'r',
              // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list (DR-0071).
              then: [
                {
                  kind: 'set',
                  target: { item: { column: colStatus } },
                  value: '<expression v="1">&quot;Reviewed&quot;</expression>',
                },
              ],
            },
          ],
        },
        {
          on: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.removed</expression>`,
          if: [`<expression v="1"><value doc="${other}" property="${activeId}"/> == true</expression>`],
          // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list (DR-0071).
          then: [
            {
              kind: 'set',
              target: { value: { doc: pageId, property: noteId } },
              value: `<expression v="1">&quot;removed &quot; + <value doc="${pageId}" block="${tableId}" of="removed"/>.<column id="${colAmount}"/>.sum().to_string()</expression>`,
            },
          ],
        },
      ],
    }
    page.setAutomation('t2', JSON.stringify(syncRule))
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()

    // Cell edit triggers the cross-page rule on the device.
    page.setBlockFields(row1, JSON.stringify({ [colAmount]: integer(40) }))
    expect(property(otherDoc, 'Summary')).toEqual(integer(0))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(otherDoc, 'Summary')).toEqual(integer(65))
    expect(JSON.parse(page.block(row1))[colStatus]).toEqual({ type: 'string', value: 'Reviewed' })
    expect(JSON.parse(page.block(row2))[colStatus]).toEqual({ type: 'string', value: 'Reviewed' })
    expect(told.notices).toEqual([
      'Automation “Review budget” changed Summary, Table: Budget › Row 1 › Status, Table: Budget › Row 2 › Status',
    ])
    expect(told.notices[0]).not.toContain(colStatus)

    // Row removal passes prior `row` blocks (ignoring `column` blocks) to `removed(#Table)`.
    told.notices = []
    page.removeBlockTrees(JSON.stringify([row2]))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(2)
    expect(property(page, 'Note')).toEqual({ type: 'string', value: 'removed 25' })

    // A read-only own page silently skips a rule writing own-page table rows/item columns
    // without opening the other page.
    accessState.pageCanWrite = false
    elsewhere.fail.add(other)
    vi.mocked(withDocumentSocket).mockClear()
    page.setBlockFields(row1, JSON.stringify({ [colAmount]: integer(99) }))
    await reportPage(page)
    expect(told.errors).toEqual([])
    expect(device.runs).toBe(2)
    expect(withDocumentSocket).not.toHaveBeenCalled()
  })

  // FR-AUTO-090, FR-AUTO-223, FR-AUTO-224: a device run whose table list became
  // a view (or whose target row is no longer a row of a table) fails with why.
  it('fails a device run whose table list became a view or whose row is misnamed, saying why', async () => {
    const other = otherDocument({})
    const { page, pageId, tableId, colAmount, row1 } = openTablePage()
    const tableHandle: AutomationHandle = {
      kind: 'list',
      block: tableId,
      in_page: true,
      fields: { amount: { name: colAmount, type: 'integer', typed: true } },
      source: { kind: 'table', label: 'Budget', block: tableId, fields: { amount: 'Amount' } },
    }
    page.setAutomation(
      't3',
      JSON.stringify({
        name: 'Table tally',
        enabled: true,
        context: {
          budget: tableHandle,
          done: { kind: 'property', name: 'Done', type: 'boolean' },
          total: { kind: 'property', name: 'Total', document: other, type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'done' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
        then: [{ kind: 'set', handle: 'total', value: 'budget.count()' }],
      }),
    )
    page.setBlock(
      JSON.stringify({ id: tableId, type: 'view', view: { $ref: newDocumentId(), block: tableId } }),
    )
    page.takeLocalChanges()

    writePageProperty(page, pageId, 'Done', boolean(true))
    await reportPage(page)

    expect(told.errors).toEqual([
      'Automation “Table tally” failed: its list ‘Budget’ names no table of this page',
    ])
    expect(device.runs).toBe(0)

    // Direct row cell handle whose row block is inside a non-table fails with why.
    told.errors = []
    page.removeAutomation('t3')
    page.setAutomation(
      't4',
      JSON.stringify({
        name: 'Cell copy',
        enabled: true,
        context: {
          cell: {
            kind: 'property',
            block: row1,
            name: colAmount,
            type: 'integer',
            typed: true,
            source: { kind: 'cell', label: 'Budget › Row 1 › Amount', block: tableId },
          },
          done: { kind: 'property', name: 'Done', type: 'boolean' },
          total: { kind: 'property', name: 'Total', document: other, type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'done' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
        then: [{ kind: 'set', handle: 'total', value: 'cell' }],
      }),
    )
    page.takeLocalChanges()

    writePageProperty(page, pageId, 'Done', boolean(false))
    await reportPage(page)

    expect(told.errors).toEqual([
      'Automation “Cell copy” failed: its row ‘Budget › Row 1 › Amount’ names no row of a table of this page',
    ])
    expect(device.runs).toBe(0)
  })

  // FR-AUTO-274 (DR-0091): default `'single'` concurrency queues overlapping
  // local async runs FIFO so at most one executes at a time.
  it('queues overlapping runs sequentially FIFO when concurrency is single (default)', async () => {
    const remote = otherDocument({ Bonus: integer(10) })
    const page = openPage([], {
      a1: {
        name: 'Mirror',
        enabled: true,
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: { kind: 'property', name: 'Bonus', document: remote, type: 'integer' },
          out: { kind: 'property', name: 'Out', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
        then: [{ kind: 'set', handle: 'out', value: 'input + bonus' }],
      },
    })

    const gates: Array<() => void> = []
    let activeReads = 0
    let maxConcurrentReads = 0
    elsewhere.beforeRead = async (id: string) => {
      if (id !== remote) return
      activeReads += 1
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads)
      await new Promise<void>((resolve) => {
        gates.push(resolve)
      })
      activeReads -= 1
    }

    page.setProperty('Input', JSON.stringify(integer(1)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await vi.waitFor(() => expect(gates.length).toBe(1))

    // Trigger a second overlapping run while the first is still awaiting remote read.
    page.setProperty('Input', JSON.stringify(integer(2)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await Promise.resolve()
    await Promise.resolve()

    // Still only 1 active read — second run is queued FIFO behind the first.
    expect(gates.length).toBe(1)
    expect(maxConcurrentReads).toBe(1)

    // Release first run -> second run starts immediately after.
    gates[0]()
    await vi.waitFor(() => expect(gates.length).toBe(2))
    expect(maxConcurrentReads).toBe(1)

    gates[1]()
    await automationRunsSettled()

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(2)
    expect(property(page, 'Out')).toEqual(integer(12))
  })

  // FR-AUTO-274 (DR-0091): `'parallel'` concurrency allows overlapping runs
  // of the same automation to execute concurrently without waiting.
  it('runs overlapping triggers concurrently when concurrency is parallel', async () => {
    const remote = otherDocument({ Bonus: integer(5) })
    const page = openPage([], {
      a1: {
        name: 'Parallel Mirror',
        enabled: true,
        concurrency: 'parallel',
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: { kind: 'property', name: 'Bonus', document: remote, type: 'integer' },
          out: { kind: 'property', name: 'Out', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
        then: [{ kind: 'set', handle: 'out', value: 'input + bonus' }],
      },
    })

    const gates: Array<() => void> = []
    let activeReads = 0
    let maxConcurrentReads = 0
    elsewhere.beforeRead = async (id: string) => {
      if (id !== remote) return
      activeReads += 1
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads)
      await new Promise<void>((resolve) => {
        gates.push(resolve)
      })
      activeReads -= 1
    }

    page.setProperty('Input', JSON.stringify(integer(10)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await vi.waitFor(() => expect(gates.length).toBe(1))

    page.setProperty('Input', JSON.stringify(integer(20)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await vi.waitFor(() => expect(gates.length).toBe(2))

    expect(maxConcurrentReads).toBe(2)

    // Release both runs and confirm both complete cleanly.
    gates[0]()
    gates[1]()
    await automationRunsSettled()

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(2)
    expect(property(page, 'Out')).toEqual(integer(25))
  })

  // FR-AUTO-274 (DR-0091): `'abort_previous'` immediately cancels an in-flight
  // run so stale evaluations, writes, and notices never land when a newer run starts.
  it('aborts an in-flight run and prevents stale writes when concurrency is abort_previous', async () => {
    const remote = otherDocument({ Bonus: integer(1) })
    const target = otherDocument({})
    const page = openPage([], {
      a1: {
        name: 'Latest Only',
        enabled: true,
        concurrency: 'abort_previous',
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: { kind: 'property', name: 'Bonus', document: remote, type: 'integer' },
          result: { kind: 'property', name: 'Result', document: target, type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
        then: [{ kind: 'set', handle: 'result', value: 'input + bonus' }],
      },
    })

    let firstReadGate: (() => void) | null = null
    let readCall = 0
    elsewhere.beforeRead = async (id: string) => {
      if (id !== remote) return
      readCall += 1
      if (readCall === 1) {
        // Hold the first run's remote read while the second run overtakes it.
        await new Promise<void>((resolve) => {
          firstReadGate = resolve
        })
      }
    }

    page.setProperty('Input', JSON.stringify(integer(100)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await vi.waitFor(() => expect(firstReadGate).not.toBeNull())

    // Start the second run with a newer value; it must abort run 1 and write 201.
    page.setProperty('Input', JSON.stringify(integer(200)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await vi.waitFor(() =>
      expect(property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Result')).toEqual(
        integer(201),
      ),
    )

    // Now release the stalled first run; it must NOT overwrite Result with 101 or emit a second notice.
    const releaseFirst = firstReadGate as (() => void) | null
    releaseFirst?.()
    await automationRunsSettled()

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Result')).toEqual(
      integer(201),
    )
    expect(elsewhere.sent).toEqual([target])
    expect(told.notices).toEqual(['Automation “Latest Only” changed Result'])
    // FR-AUTO-274, FR-AUTO-286: aborted run records NO trace — only the winning run is recorded.
    const abortSummary = readAutomationTraces(page).a1
    expect(abortSummary?.traces).toHaveLength(1)
    expect(abortSummary?.last_status).toBe('ran')
    expect(abortSummary?.traces[0]?.origin).toBe('client')
  })

  // FR-AUTO-284, FR-AUTO-286, NFR-AUTO-003 (DR-0096): client runner records
  // `origin: "client"` traces for cross-document ran (atomic on own page),
  // skipped, failed (read/write/runtime), caps ledger at 10, and never records
  // when the owning page is not writable.
  it('records atomic client traces for cross-document ran/skipped/failed runs, caps at 10, and skips unwritable pages (FR-AUTO-284, FR-AUTO-286, NFR-AUTO-003)', async () => {
    const remote = otherDocument({ Bonus: integer(5) })
    const target = otherDocument({})
    const page = openPage([], {
      a_own: {
        name: 'Own write with remote read',
        enabled: true,
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: { kind: 'property', name: 'Bonus', document: remote, type: 'integer' },
          out: { kind: 'property', name: 'Out', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: ['input > 0'],
        // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
        then: [{ kind: 'set', handle: 'out', value: 'input + bonus' }],
      },
      a_remote: {
        name: 'Remote write only',
        enabled: true,
        context: {
          flag: { kind: 'property', name: 'Flag', type: 'boolean' },
          out: { kind: 'property', name: 'Result', document: target, type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'flag' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
        then: [{ kind: 'set', handle: 'out', value: 'if flag { 1 } else { 1 / 0 }' }],
      },
    })

    const socket = pageDocumentState.socket
    if (!socket) throw new Error('expected connected document socket')
    const sendSpy = vi.mocked(socket.sendUpdate)
    sendSpy.mockClear()

    // 1. Atomic own-page write + client trace in ONE single CRDT update!
    page.setProperty('Input', JSON.stringify(integer(10)))
    await reportPage(page)
    expect(property(page, 'Out')).toEqual(integer(15))
    expect(sendSpy).toHaveBeenCalledTimes(1)
    const ownSummary1 = readAutomationTraces(page).a_own
    expect(ownSummary1).toMatchObject({
      last_status: 'ran',
      last_run_errored: false,
      last_error: null,
    })
    expect(ownSummary1.traces).toHaveLength(1)
    expect(ownSummary1.traces[0]?.origin).toBe('client')

    // 2. Skipped run records a `status: 'skipped'` trace.
    page.setProperty('Input', JSON.stringify(integer(0)))
    await reportPage(page)
    const ownSummary2 = readAutomationTraces(page).a_own
    expect(ownSummary2.last_status).toBe('skipped')
    expect(ownSummary2.last_run_errored).toBe(false)
    expect(ownSummary2.traces).toHaveLength(2)

    // 3. Other-doc-only write records a `status: 'ran'` trace on the owning page.
    page.setProperty('Flag', JSON.stringify(boolean(true)))
    await reportPage(page)
    expect(readAutomationTraces(page).a_remote).toMatchObject({
      last_status: 'ran',
      last_run_errored: false,
    })

    // 4. Runtime failure records a `status: 'failed'` trace with `last_run_errored: true`.
    page.setProperty('Flag', JSON.stringify(boolean(false)))
    await reportPage(page)
    expect(readAutomationTraces(page).a_remote).toMatchObject({
      last_status: 'failed',
      last_run_errored: true,
    })
    expect(readAutomationTraces(page).a_remote.last_error).toBeTruthy()

    // 5. Write error to remote target records a `status: 'failed'` trace.
    elsewhere.fail.add(target)
    page.setProperty('Flag', JSON.stringify(boolean(true)))
    await reportPage(page)
    const failedWriteTraces = readAutomationTraces(page).a_remote.traces
    expect(failedWriteTraces[0]).toMatchObject({
      origin: 'client',
      status: 'failed',
      error: 'socket offline',
    })
    elsewhere.fail.delete(target)

    // 6. Unwritable owning page records NO trace (`FR-AUTO-286`).
    const beforeCount = readAutomationTraces(page).a_remote.traces.length
    accessState.pageCanWrite = false
    page.setProperty('Flag', JSON.stringify(boolean(false)))
    await reportPage(page)
    expect(readAutomationTraces(page).a_remote.traces).toHaveLength(beforeCount)
    accessState.pageCanWrite = true

    // 7. Cap at 10 newest traces (`FR-AUTO-284`, `NFR-AUTO-003`).
    for (let i = 1; i <= 12; i += 1) {
      page.setProperty('Input', JSON.stringify(integer(100 + i)))
      await reportPage(page)
    }
    const capped = readAutomationTraces(page).a_own
    expect(capped.traces).toHaveLength(10)
    expect(capped.last_status).toBe('ran')
  })

  it('commits owning-page writes + trace atomically via withDocumentSocket when navigating away mid-run, and skips trace when closed page is unwritable (FR-AUTO-286)', async () => {
    const remote = otherDocument({ Bonus: integer(7) })
    const page = openPage([], {
      a_nav: {
        name: 'Nav away write',
        enabled: true,
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: { kind: 'property', name: 'Bonus', document: remote, type: 'integer' },
          out: { kind: 'property', name: 'Out', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: ['input > 0'],
        // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
        then: [{ kind: 'set', handle: 'out', value: 'input + bonus' }],
      },
    })
    const pageId = routingState.selectedId
    if (!pageId) throw new Error('expected open page id')
    const otherPageId = newDocumentId()
    // Register the owning page copy so `withDocumentSocket(pageId)` can write after navigation.
    elsewhere.documents.set(pageId, page)

    // 1. Navigating away mid-run while writable applies owning-page writes + client trace atomically via `withDocumentSocket(pageId)`.
    elsewhere.beforeRead = async (docId) => {
      if (docId === remote) {
        routingState.selectedId = otherPageId
      }
    }
    elsewhere.sent.length = 0
    page.setProperty('Input', JSON.stringify(integer(10)))
    await reportPage(page)
    elsewhere.beforeRead = null

    expect(property(page, 'Out')).toEqual(integer(17))
    expect(elsewhere.sent.filter((id) => id === pageId)).toHaveLength(1)
    const afterWritableNav = readAutomationTraces(page).a_nav
    expect(afterWritableNav).toMatchObject({
      last_status: 'ran',
      last_run_errored: false,
    })
    expect(afterWritableNav.traces).toHaveLength(1)
    expect(afterWritableNav.traces[0]?.origin).toBe('client')

    // 2. Navigating away mid-run on a skipped run persists the skipped trace via `withDocumentSocket(pageId)`.
    routingState.selectedId = pageId
    elsewhere.beforeRead = async (docId) => {
      if (docId === remote) {
        routingState.selectedId = otherPageId
      }
    }
    elsewhere.sent.length = 0
    page.setProperty('Input', JSON.stringify(integer(0)))
    await reportPage(page)
    elsewhere.beforeRead = null

    expect(elsewhere.sent.filter((id) => id === pageId)).toHaveLength(1)
    const afterSkippedNav = readAutomationTraces(page).a_nav
    expect(afterSkippedNav.last_status).toBe('skipped')
    expect(afterSkippedNav.traces).toHaveLength(2)

    // 3. Navigating away mid-run when the closed page is NOT writable skips owning-page writes AND does NOT record a bogus `status: 'ran'` trace.
    routingState.selectedId = pageId
    elsewhere.beforeRead = async (docId) => {
      if (docId === remote) {
        routingState.selectedId = otherPageId
        access.canWrite = (id) => id !== pageId
      }
    }
    elsewhere.sent.length = 0
    page.setProperty('Input', JSON.stringify(integer(20)))
    await reportPage(page)
    elsewhere.beforeRead = null
    access.canWrite = () => true

    expect(property(page, 'Out')).toEqual(integer(17))
    expect(elsewhere.sent.filter((id) => id === pageId)).toHaveLength(0)
    expect(readAutomationTraces(page).a_nav.traces).toHaveLength(2)
    expect(readAutomationTraces(page).a_nav.last_status).toBe('skipped')
  })

  // FR-AUTO-300, FR-AUTO-304, FR-AUTO-305: device runner handles cross-page
  // poll-closure automations, synthesizes poll snapshots from `LocalChanges.blocks`,
  // and posts comments via `append_comment` attributed to the signed-in actor.
  it('runs a cross-page poll-closure automation on the device and posts a comment', async () => {
    const pageId = newDocumentId()
    const remoteId = newDocumentId()
    const commentsId = newSectionId()
    const pollId = newSectionId()
    const actorId = '99999999-9999-4999-8999-999999999999'

    const remote = new WasmCrdtDocument()
    declarePage(remote, remoteId)
    writePageProperty(remote, remoteId, 'Tag', { type: 'string', value: 'Q4' })
    remote.takeLocalChanges()
    elsewhere.documents.set(remoteId, remote)
    const remoteTagId = propertyId(remote, 'Tag')

    const page = new WasmCrdtDocument()
    declarePage(page, pageId)
    page.setPageId(pageId)
    page.setActorId(actorId)
    page.setPageBlocks(
      JSON.stringify([
        { id: commentsId, type: 'comments', comments: { title: 'Summary' } },
        {
          id: pollId,
          type: 'poll',
          poll: { question: 'Go live?', multiple: false, closed: false },
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    const prevSession = authState.session
    authState.session = {
      user_id: actorId as import('@/lib/models/ids').UserId,
      username: 'alice',
      groups: [],
    }
    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    pageDocumentState.socket = { sendUpdate: vi.fn() } as unknown as DocumentSocket
    refreshSnapshot()
    pageSectionsState.pageSections = [
      { id: commentsId, type: 'comments', comments: { title: 'Summary' } },
      {
        id: pollId,
        type: 'poll',
        poll: { question: 'Go live?', multiple: false, closed: false },
      },
    ] as PageSectionEntry[]

    try {
      const rule = {
        name: 'Post poll closed comment',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${pageId}" block="${pollId}"/>.closed</expression>`,
            if: [],
            // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list (DR-0071).
            then: [
              {
                kind: 'append',
                target: { value: { doc: pageId, block: commentsId } },
                value: `<expression v="1"><template>Closed for <value doc="${remoteId}" property="${remoteTagId}"/></template></expression>`,
              },
            ],
          },
        ],
      }
      page.setAutomation('a_poll_comment', JSON.stringify(rule))
      page.takeAutomationRuns()
      page.takeLocalChanges()

      page.setPageBlocks(
        JSON.stringify([
          { id: commentsId, type: 'comments', comments: { title: 'Summary' } },
          {
            id: pollId,
            type: 'poll',
            poll: { question: 'Go live?', multiple: false, closed: true },
          },
        ]),
      )
      await reportPage(page)

      const posted = readBlocksInside(page, commentsId).filter(
        (b) => b.type === 'comment',
      )
      expect(posted).toHaveLength(1)
      expect(posted[0]?.author).toBe(actorId)
      expect(String(posted[0]?.body ?? '')).toContain('Closed for Q4')
      expect(told.errors).toEqual([])
    } finally {
      authState.session = prevSession
    }
  })

  // FR-AUTO-303, FR-AUTO-306: editing a referenced cross-page deadline
  // property propagates old and new UTC deadlines to open-page `#Poll ›
  // Deadline` watchers on the device runner.
  it('propagates cross-page referenced deadline changes to #Poll › Deadline watchers', async () => {
    const pageId = newDocumentId()
    const sourceId = newDocumentId()
    const pollId = newSectionId()

    const source = new WasmCrdtDocument()
    declarePage(source, sourceId)
    writePageProperty(source, sourceId, 'Launch', {
      type: 'date',
      value: '2030-07-10',
    })
    source.takeLocalChanges()
    elsewhere.documents.set(sourceId, source)

    const page = new WasmCrdtDocument()
    declarePage(page, pageId)
    page.setPageId(pageId)
    writePageProperty(page, pageId, 'Audit', { type: 'string', value: '' })
    const auditId = propertyId(page, 'Audit')
    page.setPageBlocks(
      JSON.stringify([
        {
          id: pollId,
          type: 'poll',
          poll: {
            question: 'Ship date?',
            multiple: false,
            closed: false,
            deadlineRef: { $ref: sourceId, property: 'Launch' },
          },
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    pageDocumentState.socket = { sendUpdate: vi.fn() } as unknown as DocumentSocket
    refreshSnapshot()
    pageSectionsState.pageSections = [
      {
        id: pollId,
        type: 'poll',
        poll: {
          question: 'Ship date?',
          multiple: false,
          closed: false,
          deadlineRef: { $ref: sourceId, property: 'Launch' },
        },
      },
    ] as unknown as PageSectionEntry[]

    const dlChip = `<value doc="${pageId}" block="${pollId}" field="deadline"/>`
    const dlOldChip = `<value doc="${pageId}" block="${pollId}" field="deadline" of="old"/>`
    const rule = {
      name: 'Track Linked Poll Deadline',
      enabled: true,
      rules: [
        {
          on: `<expression v="1">${dlChip}.changed</expression>`,
          if: [],
          // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list (DR-0071).
          then: [
            {
              kind: 'set',
              target: { value: { doc: pageId, property: auditId } },
              value: `<expression v="1">${dlOldChip} + "-&gt;" + ${dlChip}</expression>`,
            },
          ],
        },
      ],
    }
    page.setAutomation('a_track_ref_dl', JSON.stringify(rule))
    page.takeAutomationRuns()
    page.takeLocalChanges()

    // Edit the referenced property on `sourceId` and report its local changes.
    writePageProperty(source, sourceId, 'Launch', {
      type: 'date',
      value: '2030-07-15',
    })
    reportLocalChanges(sourceId, source.takeLocalChanges())
    await automationRunsSettled()

    expect(told.errors).toEqual([])
    expect(property(page, 'Audit')).toEqual({
      type: 'string',
      value: '2030-07-11T00:00:00.000Z->2030-07-16T00:00:00.000Z',
    })

    // Space-separated offset datetime (`2030-08-01 12:00+02:00` -> `10:00Z`) resolves cleanly
    // while invalid calendar dates (`2026-02-30T10:00:00Z`) and non-ISO strings (`March 1, 2026`)
    // resolve to null (`capture-location-agnostic-data`, `FR-AUTO-306`).
    writePageProperty(source, sourceId, 'Launch', {
      type: 'string',
      value: '2030-08-01 12:00+02:00',
    })
    reportLocalChanges(sourceId, source.takeLocalChanges())
    await automationRunsSettled()
    expect(property(page, 'Audit')).toEqual({
      type: 'string',
      value: '2030-07-16T00:00:00.000Z->2030-08-01T10:00:00.000Z',
    })

    writePageProperty(source, sourceId, 'Launch', {
      type: 'string',
      value: '2026-02-30T10:00:00Z',
    })
    reportLocalChanges(sourceId, source.takeLocalChanges())
    await automationRunsSettled()
    // Invalid calendar date must clear deadline to empty/null, never roll over to March 2!
    expect(JSON.stringify(property(page, 'Audit'))).not.toContain('2026-03-02')

    // Invalid `deadlineRef` (`$ref: "not-a-uuid"`) falls back to static `deadline` matching Rust.
    const fallbackPollId = newSectionId()
    page.setPageBlocks(
      JSON.stringify([
        {
          id: fallbackPollId,
          type: 'poll',
          poll: {
            question: 'Fallback?',
            multiple: false,
            closed: false,
            deadline: '2030-09-01',
            deadlineRef: { $ref: 'not-a-uuid', property: 'Launch' },
          },
        },
      ]),
    )
    page.takeLocalChanges()
    const fbChip = `<value doc="${pageId}" block="${fallbackPollId}" field="deadline"/>`
    const fbRule = {
      name: 'Fallback Deadline Read',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" block="${fallbackPollId}"/>.closed</expression>`,
          if: [],
          // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list (DR-0071).
          then: [
            {
              kind: 'set',
              target: { value: { doc: pageId, property: auditId } },
              value: `<expression v="1">${fbChip}</expression>`,
            },
          ],
        },
      ],
    }
    page.setAutomation('a_fb_dl', JSON.stringify(fbRule))
    page.takeLocalChanges()
    page.setPageBlocks(
      JSON.stringify([
        {
          id: fallbackPollId,
          type: 'poll',
          poll: {
            question: 'Fallback?',
            multiple: false,
            closed: true,
            deadline: '2030-09-01',
            deadlineRef: { $ref: 'not-a-uuid', property: 'Launch' },
          },
        },
      ]),
    )
    await reportPage(page)
    expect(property(page, 'Audit')).toEqual({
      type: 'string',
      value: '2030-09-02T00:00:00.000Z',
    })
  })
})
