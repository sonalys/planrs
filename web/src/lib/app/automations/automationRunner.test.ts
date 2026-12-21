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
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import type {
  Automation,
  AutomationHandle,
} from '@/lib/models/automations/automations'
import {
  type DocumentId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

const elsewhere = vi.hoisted(() => ({
  documents: new Map<string, unknown>(),
  sent: [] as string[],
  fail: new Set<string>(),
  beforeRead: null as ((id: string) => Promise<void>) | null,
}))
const told = vi.hoisted(() => ({
  notices: [] as string[],
  errors: [] as string[],
}))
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
      action: (
        document: WasmCrdtDocument,
        socket: { sendUpdate: (update: Uint8Array) => void },
      ) => void,
    ) => {
      if (elsewhere.beforeRead) await elsewhere.beforeRead(id)
      if (elsewhere.fail.has(id)) throw new Error('socket offline')
      const document = elsewhere.documents.get(id) as WasmCrdtDocument
      action(document, { sendUpdate: () => elsewhere.sent.push(id) })
    },
  ),
}))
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
  filterReadableDocuments: <T>(docs: T[]) => docs,
}))

vi.mock('@/lib/app/core/notices.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/notices.svelte')>()),
  showNotice: (message: string) => told.notices.push(message),
  showError: (message: string) => told.errors.push(message),
}))

const { reportLocalChanges } = await import('@/lib/api/automationReports')
const { automationRunsSettled } = await import('./automationRunner')
const { pageDocumentState, refreshSnapshot } = await import(
  '@/lib/app/page/pageDocument.svelte'
)
const { pageSectionsState } = await import('@/lib/app/page/pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { withDocumentSocket } = await import('@/lib/api/documentSockets')
const {
  automationValuesFor,
  forgetOtherPages,
  OTHER_PAGES_KEPT,
  readOtherPages,
} = await import('./automationHandles')
const { reportFor, rulesContext } = await import('./automations.svelte')

const tasks: AutomationHandle = {
  kind: 'list',
  block: 'list',
  in_page: true,
  fields: {
    checked: { name: 'checked', type: 'boolean' },
    label: { name: 'label', type: 'string' },
  },
  source: {
    kind: 'checklist',
    label: 'Tasks',
    block: 'list',
    fields: { checked: 'checked', label: 'label' },
  },
}

function own(id: string, label: string, checked: boolean) {
  const rich = label.startsWith('<')
  return {
    block: { id, type: 'entry', label: rich ? '' : label, checked, indent: 0 },
    parent: 'list',
    ...(rich ? { label: `<rich-text v="1">${label}</rich-text>` } : {}),
  }
}

function pointing(id: string, page: string) {
  return {
    block: {
      id,
      type: 'entry',
      page: { $ref: page, label: 'title', done: 'done' },
      indent: 0,
    },
    parent: 'list',
  }
}

function otherDocument(properties: Record<string, unknown>): DocumentId {
  const id = newDocumentId()
  const document = new WasmCrdtDocument()
  for (const [key, value] of Object.entries(properties))
    document.setProperty(key, JSON.stringify(value))
  document.takeLocalChanges()
  elsewhere.documents.set(id, document)
  return id
}

function openPage(
  entries: unknown[],
  automations: Record<string, unknown>,
): WasmCrdtDocument {
  const page = new WasmCrdtDocument()
  page.setPageBlocks(JSON.stringify([{ id: 'list', type: 'checklist' }]))
  page.addBlocks(JSON.stringify(entries))
  for (const [id, automation] of Object.entries(automations))
    page.setAutomation(id, JSON.stringify(automation))
  page.takeAutomationRuns()
  page.takeLocalChanges()
  routingState.selectedId = newDocumentId()
  pageDocumentState.crdt = page
  pageDocumentState.socket = {
    sendUpdate: vi.fn(),
  } as unknown as DocumentSocket
  refreshSnapshot()
  return page
}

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
  it('never runs again an automation the core ran inside the write', async () => {
    const tally = otherDocument({})
    const page = openPage(
      [own('e1', 'Plan', false), own('e2', 'Build', false)],
      {
        a1: {
          name: 'Progress',
          enabled: true,
          context: {
            tasks,
            progress: { kind: 'property', name: 'Progress', type: 'integer' },
          },
          when: [{ kind: 'changed', handle: 'tasks.checked' }],
          if: [],
          then: [
            {
              kind: 'set',
              handle: 'progress',
              value: 'tasks.count(|t| t.checked) * 100 / tasks.count()',
            },
          ],
        },
        a2: {
          name: 'Tally',
          enabled: true,
          context: {
            tasks,
            ticked: {
              kind: 'property',
              name: 'Ticked',
              document: tally,
              type: 'integer',
            },
          },
          when: [{ kind: 'changed', handle: 'tasks.checked' }],
          if: [],
          then: [
            {
              kind: 'set',
              handle: 'ticked',
              value: 'tasks.count(|t| t.checked)',
            },
          ],
        },
      },
    )

    page.setBlockFields('e1', JSON.stringify({ checked: true }))
    expect(property(page, 'Progress')).toEqual(integer(50))
    await reportPage(page)

    expect(device.runs).toBe(1)
    expect(
      property(elsewhere.documents.get(tally) as WasmCrdtDocument, 'Ticked'),
    ).toEqual(integer(1))
    expect(elsewhere.sent).toEqual([tally])
    expect(told.notices).toEqual(['Automation “Tally” changed Ticked'])
    expect(told.errors).toEqual([])
    page.setProperty('Other', JSON.stringify({ type: 'string', value: 'x' }))
    await reportPage(page)
    expect(device.runs).toBe(1)
  })
  it('runs a checklist on the device with its members before', async () => {
    const other = otherDocument({ title: 'Elsewhere' })
    const page = openPage(
      [
        own('e1', 'Plan', false),
        own('e2', 'Build', false),
        own('e3', '<p>Ship &amp; <b>go</b></p>', false),
      ],
      {
        a1: {
          name: 'Farewell',
          enabled: true,
          context: {
            tasks,
            note: { kind: 'property', name: 'Note', type: 'string' },
            other: {
              kind: 'property',
              name: 'title',
              document: other,
              type: 'string',
            },
          },
          when: [{ kind: 'removed', handle: 'tasks' }],
          if: ['other != ""'],
          then: [
            {
              kind: 'set',
              handle: 'note',
              value:
                '`${trigger.removed[0].label} of ${old.tasks.count()}, ${tasks[0].label} and ${tasks[1].label} left`',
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
    expect(property(page, 'Note')).toEqual({
      type: 'string',
      value: 'Ship & go of 3, Plan and Build left',
    })
    expect(told.notices).toEqual(['Automation “Farewell” changed Note'])
  })
  it('writes each entry in the page and names it by its place', async () => {
    const release = otherDocument({ title: 'Release', done: boolean(false) })
    const other = otherDocument({ title: 'Elsewhere' })
    const page = openPage(
      [
        own('e1', 'Plan', false),
        pointing('e2', release),
        own('e3', 'Ship', true),
      ],
      {
        a1: {
          name: 'Close all',
          enabled: true,
          context: {
            tasks,
            done: { kind: 'property', name: 'Done', type: 'boolean' },
            other: {
              kind: 'property',
              name: 'title',
              document: other,
              type: 'string',
            },
          },
          when: [{ kind: 'changed', handle: 'done' }],
          if: ['done', 'other != ""'],
          then: [
            {
              kind: 'for_each',
              list: 'tasks',
              item: 'task',
              then: [{ kind: 'set', handle: 'task.checked', value: 'true' }],
            },
          ],
        },
      },
    )

    page.setProperty('Done', JSON.stringify(boolean(true)))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(JSON.parse(page.block('e1'))).toMatchObject({ checked: true })
    expect(JSON.parse(page.block('e2'))).toMatchObject({ checked: true })
    expect(JSON.parse(page.block('e2')).page).toBeUndefined()
    expect(
      property(elsewhere.documents.get(release) as WasmCrdtDocument, 'done'),
    ).toEqual(boolean(false))
    expect(elsewhere.sent).toEqual([])
    expect(told.notices).toEqual([
      'Automation “Close all” changed Tasks › Entry 1 › checked, Tasks › Entry 2 › checked',
    ])
  })
  it('fails a run whose list became a view, saying why', async () => {
    const tally = otherDocument({})
    const page = openPage([own('e1', 'Plan', true)], {
      a1: {
        name: 'Tally',
        enabled: true,
        context: {
          tasks,
          done: { kind: 'property', name: 'Done', type: 'boolean' },
          ticked: {
            kind: 'property',
            name: 'Ticked',
            document: tally,
            type: 'integer',
          },
        },
        when: [{ kind: 'changed', handle: 'done' }],
        if: [],
        then: [
          {
            kind: 'set',
            handle: 'ticked',
            value: 'tasks.count(|t| t.checked)',
          },
        ],
      },
    })
    page.setBlock(
      JSON.stringify({
        id: 'list',
        type: 'view',
        view: { $ref: newDocumentId(), block: 'list' },
      }),
    )
    page.takeLocalChanges()

    page.setProperty('Done', JSON.stringify(boolean(true)))
    await reportPage(page)

    expect(told.errors).toEqual([
      'Automation “Tally” failed: its list ‘Tasks’ names no checklist of this page',
    ])
    expect(device.runs).toBe(0)
    expect(
      property(elsewhere.documents.get(tally) as WasmCrdtDocument, 'Ticked'),
    ).toBeUndefined()
    expect(elsewhere.sent).toEqual([])
  })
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
            ticked: {
              kind: 'property',
              name: 'Ticked',
              document: tally,
              type: 'integer',
            },
          },
          when: [{ kind: 'changed', handle: 'done' }],
          if: [],
          then: [
            {
              kind: 'set',
              handle: 'ticked',
              value: 'tasks.count() * 10 + tasks.count(|t| t.checked)',
            },
          ],
        },
      },
    )

    page.setProperty('Done', JSON.stringify(boolean(true)))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(
      property(elsewhere.documents.get(tally) as WasmCrdtDocument, 'Ticked'),
    ).toEqual(integer(21))
  })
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
            other: {
              kind: 'property',
              name: 'title',
              document: other,
              type: 'string',
            },
          },
          when: [{ kind: 'removed', handle: 'tasks' }],
          if: ['other != ""'],
          then: [
            {
              kind: 'set',
              handle: 'note',
              value:
                '`${trigger.removed[0].label} of ${old.tasks.count()}, ${tasks.count()} left`',
            },
          ],
        },
      },
    )

    page.removeBlocks(JSON.stringify(['e3']))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(page, 'Note')).toEqual({
      type: 'string',
      value: 'Ship of 3, 2 left',
    })
  })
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
            other: {
              kind: 'property',
              name: 'title',
              document: other,
              type: 'string',
            },
          },
          when: [{ kind: 'changed', handle: 'done' }],
          if: ['done', 'other != ""'],
          then: [
            {
              kind: 'for_each',
              list: 'tasks',
              item: 'task',
              then: [{ kind: 'set', handle: 'task.checked', value: 'true' }],
            },
          ],
        },
      },
    )

    page.setProperty('Done', JSON.stringify(boolean(true)))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(told.notices).toEqual([
      'Automation “Close all” changed Tasks › Entry 1 › checked, Tasks › Entry 2 › checked',
    ])
    expect(JSON.parse(page.block('x1')).checked).toBeUndefined()
    expect(JSON.parse(page.block('v1')).checked).toBeUndefined()
  })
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
    expect(
      property(elsewhere.documents.get(other) as WasmCrdtDocument, 'Ready'),
    ).toEqual(boolean(true))
    expect(elsewhere.sent).toEqual([other])
    expect(told.notices).toEqual(['Automation “Mark ready” changed Ready'])
  })
  it('leaves a rule naming an unreadable or unwritable page alone without a word', async () => {
    const other = otherPage({ Ready: boolean(true) })
    const page = openPage([], {})
    const pageId = routingState.selectedId ?? ''
    page.setAutomation('r1', JSON.stringify(goWhenReady(page, other)))
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()
    access.canRead = (id) => id !== other
    writePageProperty(page, pageId, 'Go', boolean(true))
    await reportPage(page)
    expect(told.errors).toEqual([])
    expect(told.notices).toEqual([])
    expect(device.runs).toBe(0)
    expect(withDocumentSocket).not.toHaveBeenCalled()
    expect(property(page, 'Note')).toEqual({ type: 'string', value: '' })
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
    expect(
      property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Ready'),
    ).toEqual(boolean(false))
  })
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
    expect(told.errors).toEqual([
      'Automation “Go when ready” failed: socket offline',
    ])
    expect(device.runs).toBe(0)
    expect(property(page, 'Note')).toEqual({ type: 'string', value: '' })
    told.errors = []
    elsewhere.fail.delete(other)
    writePageProperty(page, pageId, 'Go', boolean(false))
    await reportPage(page)
    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(page, 'Note')).toEqual({ type: 'string', value: 'go' })
  })
})

function otherPage(properties: Record<string, unknown>): DocumentId {
  const id = newDocumentId()
  const document = new WasmCrdtDocument()
  declarePage(document, id)
  for (const [name, value] of Object.entries(properties))
    writePageProperty(document, id, name, value)
  document.takeLocalChanges()
  elsewhere.documents.set(id, document)
  return id
}

function propertyId(document: WasmCrdtDocument, name: string): string {
  return propertiesById(document).find((held) => held.name === name)?.id ?? ''
}

function goWhenReady(
  page: WasmCrdtDocument,
  other: string,
  otherProp?: string,
): Automation {
  const pageId = routingState.selectedId ?? ''
  declarePage(page, pageId)
  writePageProperty(page, pageId, 'Go', boolean(false))
  writePageProperty(page, pageId, 'Note', { type: 'string', value: '' })
  const value = (doc: string, property: string) =>
    `<value doc="${doc}" property="${property}"/>`
  const expression = (text: string) => `<expression v="1">${text}</expression>`
  const ready =
    otherProp ??
    propertyId(elsewhere.documents.get(other) as WasmCrdtDocument, 'Ready')
  return {
    name: 'Go when ready',
    enabled: true,
    rules: [
      {
        on: expression(`${value(pageId, propertyId(page, 'Go'))}.changed`),
        if: [expression(`${value(other, ready)} == true`)],
        then: [
          {
            kind: 'set',
            target: {
              value: { doc: pageId, property: propertyId(page, 'Note') },
            },
            value: expression('&quot;go&quot;'),
          },
        ],
      },
    ],
  } as unknown as Automation
}

function markOtherReady(page: WasmCrdtDocument, other: string): Automation {
  const pageId = routingState.selectedId ?? ''
  declarePage(page, pageId)
  writePageProperty(page, pageId, 'Go', boolean(false))
  const value = (doc: string, property: string) =>
    `<value doc="${doc}" property="${property}"/>`
  const expression = (text: string) => `<expression v="1">${text}</expression>`
  const ready = propertyId(
    elsewhere.documents.get(other) as WasmCrdtDocument,
    'Ready',
  )
  return {
    name: 'Mark ready',
    enabled: true,
    rules: [
      {
        on: expression(`${value(pageId, propertyId(page, 'Go'))}.changed`),
        if: [],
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
    const countId = propertyId(
      elsewhere.documents.get(other) as WasmCrdtDocument,
      'Count',
    )
    const countRule = goWhenReady(page, other, countId)
    const named = (handles: Record<string, AutomationHandle>) =>
      Object.values(handles).filter(
        (handle) => handle.kind === 'property' && handle.document === other,
      )
    await readOtherPages([rule], pageId)
    expect(named(automationValuesFor(rule, pageId).handles)).toEqual([
      { kind: 'property', name: 'Ready', document: other, type: 'boolean' },
    ])
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    await readOtherPages([countRule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(2)
    expect(named(automationValuesFor(countRule, pageId).handles)).toEqual([
      { kind: 'property', name: 'Count', document: other, type: 'integer' },
    ])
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
          if: [
            `<expression v="1"><value doc="${other}" property="${missingProp}"/> == true</expression>`,
          ],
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
    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    await readOtherPages([rule], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    const afterMissing = reportFor(rule)
    expect(afterMissing.problems.length).toBeGreaterThan(0)
    expect(
      afterMissing.problems.some((problem) =>
        problem.message.includes('This value is missing'),
      ),
    ).toBe(true)
    expect(rulesContext(draft).env[missingName]).toBeUndefined()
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
    ).toEqual([
      { kind: 'property', name: 'Ready', document: other, type: 'boolean' },
    ])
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
    expect(reads(rules[0] as Automation)).toBe(0)
    await Promise.resolve()
    expect(withDocumentSocket).toHaveBeenCalledTimes(OTHER_PAGES_KEPT + 1)
    await readOtherPages([rules[0] as Automation], pageId)
    expect(withDocumentSocket).toHaveBeenCalledTimes(OTHER_PAGES_KEPT + 2)
    expect(reads(rules[0] as Automation)).toBe(1)
  })
})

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
        {
          block: {
            id: colAmount,
            type: 'column',
            name: 'Amount',
            columnType: 'integer',
          },
          parent: tableId,
        },
        {
          block: {
            id: colStatus,
            type: 'column',
            name: 'Status',
            columnType: 'string',
          },
          parent: tableId,
        },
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
    pageDocumentState.socket = {
      sendUpdate: vi.fn(),
    } as unknown as DocumentSocket
    refreshSnapshot()
    pageSectionsState.pageSections = [
      { id: headingId, type: 'heading', level: 2, value: '<p>Budget</p>' },
      { id: tableId, type: 'table' },
    ] as PageSectionEntry[]

    return { page, pageId, tableId, colAmount, colStatus, row1, row2 }
  }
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
  it('runs a cross-page rule combining an own-page table with another page on the device', async () => {
    const other = otherPage({ Active: boolean(true), Summary: integer(0) })
    const otherDoc = elsewhere.documents.get(other) as WasmCrdtDocument
    const activeId = propertyId(otherDoc, 'Active')
    const summaryId = propertyId(otherDoc, 'Summary')
    const { page, pageId, tableId, colAmount, colStatus, row1, row2 } =
      openTablePage()
    const noteId = propertyId(page, 'Note')

    const syncRule = {
      name: 'Review budget',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${other}" property="${activeId}"/> == true</expression>`,
          ],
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
          if: [
            `<expression v="1"><value doc="${other}" property="${activeId}"/> == true</expression>`,
          ],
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
    page.setBlockFields(row1, JSON.stringify({ [colAmount]: integer(40) }))
    expect(property(otherDoc, 'Summary')).toEqual(integer(0))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(property(otherDoc, 'Summary')).toEqual(integer(65))
    expect(JSON.parse(page.block(row1))[colStatus]).toEqual({
      type: 'string',
      value: 'Reviewed',
    })
    expect(JSON.parse(page.block(row2))[colStatus]).toEqual({
      type: 'string',
      value: 'Reviewed',
    })
    expect(told.notices).toEqual([
      'Automation “Review budget” changed Summary, Table: Budget › Row 1 › Status, Table: Budget › Row 2 › Status',
    ])
    expect(told.notices[0]).not.toContain(colStatus)
    told.notices = []
    page.removeBlockTrees(JSON.stringify([row2]))
    await reportPage(page)

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(2)
    expect(property(page, 'Note')).toEqual({
      type: 'string',
      value: 'removed 25',
    })
    accessState.pageCanWrite = false
    elsewhere.fail.add(other)
    vi.mocked(withDocumentSocket).mockClear()
    page.setBlockFields(row1, JSON.stringify({ [colAmount]: integer(99) }))
    await reportPage(page)
    expect(told.errors).toEqual([])
    expect(device.runs).toBe(2)
    expect(withDocumentSocket).not.toHaveBeenCalled()
  })
  it('fails a device run whose table list became a view or whose row is misnamed, saying why', async () => {
    const other = otherDocument({})
    const { page, pageId, tableId, colAmount, row1 } = openTablePage()
    const tableHandle: AutomationHandle = {
      kind: 'list',
      block: tableId,
      in_page: true,
      fields: { amount: { name: colAmount, type: 'integer', typed: true } },
      source: {
        kind: 'table',
        label: 'Budget',
        block: tableId,
        fields: { amount: 'Amount' },
      },
    }
    page.setAutomation(
      't3',
      JSON.stringify({
        name: 'Table tally',
        enabled: true,
        context: {
          budget: tableHandle,
          done: { kind: 'property', name: 'Done', type: 'boolean' },
          total: {
            kind: 'property',
            name: 'Total',
            document: other,
            type: 'integer',
          },
        },
        when: [{ kind: 'changed', handle: 'done' }],
        if: [],
        then: [{ kind: 'set', handle: 'total', value: 'budget.count()' }],
      }),
    )
    page.setBlock(
      JSON.stringify({
        id: tableId,
        type: 'view',
        view: { $ref: newDocumentId(), block: tableId },
      }),
    )
    page.takeLocalChanges()

    writePageProperty(page, pageId, 'Done', boolean(true))
    await reportPage(page)

    expect(told.errors).toEqual([
      'Automation “Table tally” failed: its list ‘Budget’ names no table of this page',
    ])
    expect(device.runs).toBe(0)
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
            source: {
              kind: 'cell',
              label: 'Budget › Row 1 › Amount',
              block: tableId,
            },
          },
          done: { kind: 'property', name: 'Done', type: 'boolean' },
          total: {
            kind: 'property',
            name: 'Total',
            document: other,
            type: 'integer',
          },
        },
        when: [{ kind: 'changed', handle: 'done' }],
        if: [],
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
  it('queues overlapping runs sequentially FIFO when concurrency is single (default)', async () => {
    const remote = otherDocument({ Bonus: integer(10) })
    const page = openPage([], {
      a1: {
        name: 'Mirror',
        enabled: true,
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: {
            kind: 'property',
            name: 'Bonus',
            document: remote,
            type: 'integer',
          },
          out: { kind: 'property', name: 'Out', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: [],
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
    page.setProperty('Input', JSON.stringify(integer(2)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await Promise.resolve()
    await Promise.resolve()
    expect(gates.length).toBe(1)
    expect(maxConcurrentReads).toBe(1)
    gates[0]()
    await vi.waitFor(() => expect(gates.length).toBe(2))
    expect(maxConcurrentReads).toBe(1)

    gates[1]()
    await automationRunsSettled()

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(2)
    expect(property(page, 'Out')).toEqual(integer(12))
  })
  it('runs overlapping triggers concurrently when concurrency is parallel', async () => {
    const remote = otherDocument({ Bonus: integer(5) })
    const page = openPage([], {
      a1: {
        name: 'Parallel Mirror',
        enabled: true,
        concurrency: 'parallel',
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: {
            kind: 'property',
            name: 'Bonus',
            document: remote,
            type: 'integer',
          },
          out: { kind: 'property', name: 'Out', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: [],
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
    gates[0]()
    gates[1]()
    await automationRunsSettled()

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(2)
    expect(property(page, 'Out')).toEqual(integer(25))
  })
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
          bonus: {
            kind: 'property',
            name: 'Bonus',
            document: remote,
            type: 'integer',
          },
          result: {
            kind: 'property',
            name: 'Result',
            document: target,
            type: 'integer',
          },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: [],
        then: [{ kind: 'set', handle: 'result', value: 'input + bonus' }],
      },
    })

    let firstReadGate: (() => void) | null = null
    let readCall = 0
    elsewhere.beforeRead = async (id: string) => {
      if (id !== remote) return
      readCall += 1
      if (readCall === 1) {
        await new Promise<void>((resolve) => {
          firstReadGate = resolve
        })
      }
    }

    page.setProperty('Input', JSON.stringify(integer(100)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await vi.waitFor(() => expect(firstReadGate).not.toBeNull())
    page.setProperty('Input', JSON.stringify(integer(200)))
    reportLocalChanges(routingState.selectedId ?? '', page.takeLocalChanges())
    await vi.waitFor(() =>
      expect(
        property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Result'),
      ).toEqual(integer(201)),
    )
    const releaseFirst = firstReadGate as (() => void) | null
    releaseFirst?.()
    await automationRunsSettled()

    expect(told.errors).toEqual([])
    expect(device.runs).toBe(1)
    expect(
      property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Result'),
    ).toEqual(integer(201))
    expect(elsewhere.sent).toEqual([target])
    expect(told.notices).toEqual(['Automation “Latest Only” changed Result'])
    const abortSummary = readAutomationTraces(page).a1
    expect(abortSummary?.traces).toHaveLength(1)
    expect(abortSummary?.last_status).toBe('ran')
    expect(abortSummary?.traces[0]?.origin).toBe('client')
  })
  it('records atomic client traces for cross-document ran/skipped/failed runs, caps at 10, and skips unwritable pages (FR-AUTO-284, FR-AUTO-286, NFR-AUTO-003)', async () => {
    const remote = otherDocument({ Bonus: integer(5) })
    const target = otherDocument({})
    const page = openPage([], {
      a_own: {
        name: 'Own write with remote read',
        enabled: true,
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: {
            kind: 'property',
            name: 'Bonus',
            document: remote,
            type: 'integer',
          },
          out: { kind: 'property', name: 'Out', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: ['input > 0'],
        then: [{ kind: 'set', handle: 'out', value: 'input + bonus' }],
      },
      a_remote: {
        name: 'Remote write only',
        enabled: true,
        context: {
          flag: { kind: 'property', name: 'Flag', type: 'boolean' },
          out: {
            kind: 'property',
            name: 'Result',
            document: target,
            type: 'integer',
          },
        },
        when: [{ kind: 'changed', handle: 'flag' }],
        if: [],
        then: [
          { kind: 'set', handle: 'out', value: 'if flag { 1 } else { 1 / 0 }' },
        ],
      },
    })

    const socket = pageDocumentState.socket
    if (!socket) throw new Error('expected connected document socket')
    const sendSpy = vi.mocked(socket.sendUpdate)
    sendSpy.mockClear()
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
    page.setProperty('Input', JSON.stringify(integer(0)))
    await reportPage(page)
    const ownSummary2 = readAutomationTraces(page).a_own
    expect(ownSummary2.last_status).toBe('skipped')
    expect(ownSummary2.last_run_errored).toBe(false)
    expect(ownSummary2.traces).toHaveLength(2)
    page.setProperty('Flag', JSON.stringify(boolean(true)))
    await reportPage(page)
    expect(readAutomationTraces(page).a_remote).toMatchObject({
      last_status: 'ran',
      last_run_errored: false,
    })
    page.setProperty('Flag', JSON.stringify(boolean(false)))
    await reportPage(page)
    expect(readAutomationTraces(page).a_remote).toMatchObject({
      last_status: 'failed',
      last_run_errored: true,
    })
    expect(readAutomationTraces(page).a_remote.last_error).toBeTruthy()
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
    const beforeCount = readAutomationTraces(page).a_remote.traces.length
    accessState.pageCanWrite = false
    page.setProperty('Flag', JSON.stringify(boolean(false)))
    await reportPage(page)
    expect(readAutomationTraces(page).a_remote.traces).toHaveLength(beforeCount)
    accessState.pageCanWrite = true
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
          bonus: {
            kind: 'property',
            name: 'Bonus',
            document: remote,
            type: 'integer',
          },
          out: { kind: 'property', name: 'Out', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: ['input > 0'],
        then: [{ kind: 'set', handle: 'out', value: 'input + bonus' }],
      },
    })
    const pageId = routingState.selectedId
    if (!pageId) throw new Error('expected open page id')
    const otherPageId = newDocumentId()
    elsewhere.documents.set(pageId, page)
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
    pageDocumentState.socket = {
      sendUpdate: vi.fn(),
    } as unknown as DocumentSocket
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
    pageDocumentState.socket = {
      sendUpdate: vi.fn(),
    } as unknown as DocumentSocket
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
    expect(JSON.stringify(property(page, 'Audit'))).not.toContain('2026-03-02')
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

  it('resolves template users to rich mentions in comments and usernames in plain properties', async () => {
    const pageId = newDocumentId()
    const remoteId = newDocumentId()
    const commentsId = newSectionId()
    const checklistId = newSectionId()
    const actorId = '99999999-9999-4999-8999-999999999999'
    const bobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    const remote = new WasmCrdtDocument()
    declarePage(remote, remoteId)
    writePageProperty(remote, remoteId, 'Owner', {
      type: 'user',
      value: { $user: bobId },
    })
    remote.takeLocalChanges()
    elsewhere.documents.set(remoteId, remote)
    const remoteOwnerId = propertyId(remote, 'Owner')

    const page = new WasmCrdtDocument()
    declarePage(page, pageId)
    page.setPageId(pageId)
    page.setActorId(actorId)
    writePageProperty(page, pageId, 'Trigger', { type: 'string', value: 'off' })
    writePageProperty(page, pageId, 'Summary', { type: 'string', value: '' })
    const triggerId = propertyId(page, 'Trigger')
    const summaryId = propertyId(page, 'Summary')
    page.setPageBlocks(
      JSON.stringify([
        { id: commentsId, type: 'comments', comments: { title: 'Notes' } },
        { id: checklistId, type: 'checklist' },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    const prevSession = authState.session
    const prevDir = coreLifecycle.getUserDirectory
    authState.session = {
      user_id: actorId as import('@/lib/models/ids').UserId,
      username: 'alice',
      groups: [],
    }
    coreLifecycle.getUserDirectory = () => [
      {
        id: actorId as import('@/lib/models/ids').UserId,
        username: 'alice',
        first_name: null,
        last_name: null,
      },
      {
        id: bobId as import('@/lib/models/ids').UserId,
        username: 'bob',
        first_name: null,
        last_name: null,
      },
    ]
    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    pageDocumentState.socket = {
      sendUpdate: vi.fn(),
    } as unknown as DocumentSocket
    refreshSnapshot()
    pageSectionsState.pageSections = [
      { id: commentsId, type: 'comments', comments: { title: 'Notes' } },
      { id: checklistId, type: 'checklist' },
    ] as PageSectionEntry[]

    try {
      const rule = {
        name: 'Mention owner everywhere',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${pageId}" property="${triggerId}"/>.changed</expression>`,
            if: [],
            then: [
              {
                kind: 'let',
                as: '_msg',
                value: `<expression v="1"><template>Assigned to <value doc="${remoteId}" property="${remoteOwnerId}"/></template></expression>`,
              },
              {
                kind: 'set',
                target: { value: { doc: pageId, property: summaryId } },
                value: '<expression v="1">_msg</expression>',
              },
              {
                kind: 'append',
                target: { value: { doc: pageId, block: commentsId } },
                value: '<expression v="1">_msg</expression>',
              },
              {
                kind: 'append',
                target: { value: { doc: pageId, block: checklistId } },
                value:
                  '<expression v="1">#{ label: _msg, checked: false }</expression>',
              },
            ],
          },
        ],
      }
      page.setAutomation('a_tpl_user', JSON.stringify(rule))
      page.takeAutomationRuns()
      page.takeLocalChanges()

      writePageProperty(page, pageId, 'Trigger', { type: 'string', value: 'go' })
      await reportPage(page)

      expect(property(page, 'Summary')).toEqual({
        type: 'string',
        value: 'Assigned to bob',
      })
      const posted = readBlocksInside(page, commentsId).filter(
        (b) => b.type === 'comment',
      )
      expect(posted).toHaveLength(1)
      expect(posted[0]?.body).toBe(
        `<p>Assigned to <span class="user-mention" data-user-id="${bobId}">@bob</span></p>`,
      )
      const entries = readBlocksInside(page, checklistId).filter(
        (b) => b.type === 'entry',
      )
      expect(entries).toHaveLength(1)
      expect(entries[0]?.label).toBe('Assigned to @bob')
      expect(told.errors).toEqual([])
    } finally {
      authState.session = prevSession
      coreLifecycle.getUserDirectory = prevDir
    }
  })

  it('matches cross-document ids case-insensitively when watching remote property edits', async () => {
    const remote = otherDocument({ Flag: { type: 'string', value: 'off' } })
    const page = openPage([], {
      a_case: {
        name: 'Case watch',
        enabled: true,
        context: {
          flag: {
            kind: 'property',
            name: 'Flag',
            document: remote,
            type: 'string',
          },
          out: { kind: 'property', name: 'Out', type: 'string' },
        },
        when: [{ kind: 'changed', handle: 'flag' }],
        if: [],
        then: [{ kind: 'set', handle: 'out', value: 'flag' }],
      },
    })
    const remoteDoc = elsewhere.documents.get(remote) as
      | WasmCrdtDocument
      | undefined
    if (!remoteDoc) throw new Error('missing remote')
    remoteDoc.setProperty(
      'Flag',
      JSON.stringify({ type: 'string', value: 'on' }),
    )
    reportLocalChanges(remote.toUpperCase(), remoteDoc.takeLocalChanges())
    await automationRunsSettled()
    expect(property(page, 'Out')).toEqual({ type: 'string', value: 'on' })
  })

  it('reads owning page state via withDocumentSocket when pageDocumentState switches mid-run', async () => {
    const remote = otherPage({ Bonus: integer(5) })
    const remoteBonusId = propertyId(
      elsewhere.documents.get(remote) as WasmCrdtDocument,
      'Bonus',
    )
    const page = openPage([], {})
    const pageId = routingState.selectedId
    if (!pageId) throw new Error('missing pageId')
    declarePage(page, pageId)
    writePageProperty(page, pageId, 'Input', integer(0))
    writePageProperty(page, pageId, 'Out', integer(0))
    const inputId = propertyId(page, 'Input')
    const outId = propertyId(page, 'Out')
    page.setAutomation(
      'a_swap',
      JSON.stringify({
        name: 'Swap doc mid-run',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${pageId}" property="${inputId}"/>.changed</expression>`,
            if: [
              `<expression v="1"><value doc="${pageId}" property="${inputId}"/> &gt; 0</expression>`,
            ],
            then: [
              {
                kind: 'set',
                target: { value: { doc: pageId, property: outId } },
                value: `<expression v="1"><value doc="${pageId}" property="${inputId}"/> + <value doc="${remote}" property="${remoteBonusId}"/></expression>`,
              },
            ],
          },
        ],
      }),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()

    const wrongPage = new WasmCrdtDocument()
    const wrongPageId = newDocumentId()
    declarePage(wrongPage, wrongPageId)
    writePageProperty(wrongPage, wrongPageId, 'Input', integer(999))
    elsewhere.documents.set(pageId, page)
    elsewhere.beforeRead = async (docId) => {
      if (docId === remote) {
        routingState.selectedId = wrongPageId
        pageDocumentState.crdt = wrongPage
      }
    }
    writePageProperty(page, pageId, 'Input', integer(12))
    await reportPage(page)
    elsewhere.beforeRead = null
    wrongPage.free()
    expect(
      vi.mocked(withDocumentSocket).mock.calls.map(([id]) => id),
    ).toContain(pageId)
    expect(property(page, 'Out')).toEqual(integer(17))
  })

  it('catches withDocumentSocket errors when re-reading owning page without poisoning singleQueue', async () => {
    const remote = otherPage({ Bonus: integer(5) })
    const remoteBonusId = propertyId(
      elsewhere.documents.get(remote) as WasmCrdtDocument,
      'Bonus',
    )
    const page = openPage([], {})
    const pageId = routingState.selectedId
    if (!pageId) throw new Error('missing pageId')
    declarePage(page, pageId)
    writePageProperty(page, pageId, 'Input', integer(0))
    writePageProperty(page, pageId, 'Out', integer(0))
    const inputId = propertyId(page, 'Input')
    const outId = propertyId(page, 'Out')
    page.setAutomation(
      'a_fail_owner',
      JSON.stringify({
        name: 'Fail owner read',
        enabled: true,
        concurrency: 'single',
        rules: [
          {
            on: `<expression v="1"><value doc="${pageId}" property="${inputId}"/>.changed</expression>`,
            if: [],
            then: [
              {
                kind: 'set',
                target: { value: { doc: pageId, property: outId } },
                value: `<expression v="1"><value doc="${pageId}" property="${inputId}"/> + <value doc="${remote}" property="${remoteBonusId}"/></expression>`,
              },
            ],
          },
        ],
      }),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()

    const wrongPage = new WasmCrdtDocument()
    const wrongPageId = newDocumentId()
    declarePage(wrongPage, wrongPageId)
    elsewhere.documents.set(pageId, page)
    elsewhere.fail.add(pageId)
    elsewhere.beforeRead = async (docId) => {
      if (docId === remote) {
        routingState.selectedId = wrongPageId
        pageDocumentState.crdt = wrongPage
      }
    }
    writePageProperty(page, pageId, 'Input', integer(3))
    await reportPage(page)
    expect(told.errors).toEqual([
      'Automation “Fail owner read” failed: socket offline',
    ])

    told.errors = []
    elsewhere.fail.delete(pageId)
    elsewhere.beforeRead = null
    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    refreshSnapshot()
    writePageProperty(page, pageId, 'Input', integer(10))
    await reportPage(page)
    wrongPage.free()
    expect(told.errors).toEqual([])
    expect(property(page, 'Out')).toEqual(integer(15))
  })

  it('prevents abortGeneration ABA race when a superseded run wakes after a newer run settled and a third started', async () => {
    const remote = otherDocument({ Bonus: integer(1) })
    const target = otherDocument({})
    const page = openPage([], {
      a_aba: {
        name: 'ABA guard',
        enabled: true,
        concurrency: 'abort_previous',
        context: {
          input: { kind: 'property', name: 'Input', type: 'integer' },
          bonus: {
            kind: 'property',
            name: 'Bonus',
            document: remote,
            type: 'integer',
          },
          out: {
            kind: 'property',
            name: 'Out',
            document: target,
            type: 'integer',
          },
        },
        when: [{ kind: 'changed', handle: 'input' }],
        if: [],
        then: [{ kind: 'set', handle: 'out', value: 'input + bonus' }],
      },
    })
    const pageId = routingState.selectedId ?? ''
    const remoteGates: Array<() => void> = []
    let readCount = 0
    elsewhere.beforeRead = async (docId) => {
      if (docId !== remote) return
      readCount += 1
      if (readCount === 1 || readCount === 3) {
        await new Promise<void>((resolve) => {
          remoteGates.push(resolve)
        })
      }
    }

    page.setProperty('Input', JSON.stringify(integer(10)))
    reportLocalChanges(pageId, page.takeLocalChanges())
    await vi.waitFor(() => expect(remoteGates).toHaveLength(1))

    page.setProperty('Input', JSON.stringify(integer(20)))
    reportLocalChanges(pageId, page.takeLocalChanges())
    await vi.waitFor(() =>
      expect(
        property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Out'),
      ).toEqual(integer(21)),
    )

    page.setProperty('Input', JSON.stringify(integer(30)))
    reportLocalChanges(pageId, page.takeLocalChanges())
    await vi.waitFor(() => expect(remoteGates).toHaveLength(2))

    remoteGates[0]()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(
      property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Out'),
    ).toEqual(integer(21))

    remoteGates[1]()
    await automationRunsSettled()
    expect(
      property(elsewhere.documents.get(target) as WasmCrdtDocument, 'Out'),
    ).toEqual(integer(31))
  })

  it('validates entry parent against owner crdt in misnamedBlock and reads member & recurring child blocks when switched mid-run', async () => {
    const remote = otherPage({ Tag: { type: 'string', value: 'ok' } })
    const remoteTagId = propertyId(
      elsewhere.documents.get(remote) as WasmCrdtDocument,
      'Tag',
    )
    const checklistId = newSectionId()
    const entryId = newSectionId()
    const entryId2 = newSectionId()
    const recurringId = newSectionId()
    const taskId = newSectionId()
    const compId = newSectionId()
    const actorId = '99999999-9999-4999-8999-999999999999'

    const page = new WasmCrdtDocument()
    const pageId = newDocumentId()
    declarePage(page, pageId)
    page.setPageId(pageId)
    page.setPageBlocks(
      JSON.stringify([
        { id: checklistId, type: 'checklist' },
        { id: recurringId, type: 'recurring', recurring: { title: 'Chores' } },
      ]),
    )
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: entryId,
            type: 'entry',
            label: 'Ship',
            checked: true,
            indent: 0,
          },
          parent: checklistId,
        },
        {
          block: {
            id: entryId2,
            type: 'entry',
            label: 'Verify',
            checked: true,
            indent: 0,
          },
          parent: checklistId,
        },
        {
          block: {
            id: taskId,
            type: 'recurring_task',
            title: 'Standup',
            schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
            scheduleMode: 'fixed',
            rotationMode: 'unassigned',
            poolMode: 'include',
            assignees: [],
            rotateAfter: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          parent: recurringId,
        },
        {
          block: {
            id: compId,
            type: 'recurring_completion',
            count: 1,
            completedBy: actorId,
            completedAt: '2026-01-02T09:00:00.000Z',
          },
          parent: taskId,
        },
      ]),
    )
    writePageProperty(page, pageId, 'Go', integer(0))
    writePageProperty(page, pageId, 'Out', { type: 'string', value: '' })
    const goId = propertyId(page, 'Go')
    const outId = propertyId(page, 'Out')
    page.setAutomation(
      'a_owner_blocks',
      JSON.stringify({
        name: 'Owner blocks mid-run',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${pageId}" property="${goId}"/>.changed</expression>`,
            if: [],
            then: [
              {
                kind: 'set',
                target: { value: { doc: pageId, property: outId } },
                value: `<expression v="1">\`\${<value doc="${pageId}" block="${entryId}" field="label"/>}:\${<value doc="${pageId}" block="${taskId}" field="completed_count"/>}:\${<value doc="${pageId}" block="${checklistId}"/>.filter(|x| x.checked).count()}:\${<value doc="${remote}" property="${remoteTagId}"/>}\`</expression>`,
              },
            ],
          },
        ],
      }),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()
    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    pageDocumentState.socket = {
      sendUpdate: vi.fn(),
    } as unknown as DocumentSocket
    refreshSnapshot()

    const wrongPage = new WasmCrdtDocument()
    const wrongPageId = newDocumentId()
    declarePage(wrongPage, wrongPageId)
    elsewhere.documents.set(pageId, page)
    elsewhere.beforeRead = async (docId) => {
      if (docId === remote) {
        routingState.selectedId = wrongPageId
        pageDocumentState.crdt = wrongPage
      }
    }
    writePageProperty(page, pageId, 'Go', integer(1))
    await reportPage(page)
    elsewhere.beforeRead = null
    wrongPage.free()
    expect(told.errors).toEqual([])
    expect(
      vi.mocked(withDocumentSocket).mock.calls.map(([id]) => id),
    ).toContain(pageId)
    expect(property(page, 'Out')).toEqual({
      type: 'string',
      value: 'Ship:1:2:ok',
    })
  })

  it('uses canWriteLocally(pageId) rather than selected page pageCanWrite when navigated away mid-run', async () => {
    const remote = otherPage({ Bonus: integer(5) })
    const remoteBonusId = propertyId(
      elsewhere.documents.get(remote) as WasmCrdtDocument,
      'Bonus',
    )
    const page = openPage([], {})
    const pageId = routingState.selectedId
    if (!pageId) throw new Error('missing pageId')
    declarePage(page, pageId)
    writePageProperty(page, pageId, 'Input', integer(0))
    writePageProperty(page, pageId, 'Out', integer(0))
    const inputId = propertyId(page, 'Input')
    const outId = propertyId(page, 'Out')
    page.setAutomation(
      'a_authz',
      JSON.stringify({
        name: 'Authz mid-run',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${pageId}" property="${inputId}"/>.changed</expression>`,
            if: [],
            then: [
              {
                kind: 'set',
                target: { value: { doc: pageId, property: outId } },
                value: `<expression v="1"><value doc="${pageId}" property="${inputId}"/> + <value doc="${remote}" property="${remoteBonusId}"/></expression>`,
              },
            ],
          },
        ],
      }),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()
    refreshSnapshot()

    const wrongPage = new WasmCrdtDocument()
    const wrongPageId = newDocumentId()
    declarePage(wrongPage, wrongPageId)
    elsewhere.documents.set(pageId, page)

    elsewhere.beforeRead = async (docId) => {
      if (docId === remote) {
        routingState.selectedId = wrongPageId
        pageDocumentState.crdt = wrongPage
        accessState.pageCanWrite = false
        access.canWrite = (id) => id === pageId
      }
    }
    writePageProperty(page, pageId, 'Input', integer(4))
    await reportPage(page)
    expect(property(page, 'Out')).toEqual(integer(9))

    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    accessState.pageCanWrite = true
    access.canWrite = () => true
    refreshSnapshot()
    elsewhere.beforeRead = async (docId) => {
      if (docId === remote) {
        routingState.selectedId = wrongPageId
        pageDocumentState.crdt = wrongPage
        accessState.pageCanWrite = true
        access.canWrite = (id) => id !== pageId
      }
    }
    writePageProperty(page, pageId, 'Input', integer(50))
    await reportPage(page)
    elsewhere.beforeRead = null
    access.canWrite = () => true
    accessState.pageCanWrite = true
    wrongPage.free()
    expect(property(page, 'Out')).toEqual(integer(9))
  })

  it('derives prior soft-deleted comment state from fieldsBefore/crdt and prefers blocksBefore for deleted poll options and recurring completions', async () => {
    const commentsId = newSectionId()
    const pollId = newSectionId()
    const recurringId = newSectionId()
    const taskId = newSectionId()
    const opt1 = newSectionId()
    const comp1 = newSectionId()
    const actorId = '99999999-9999-4999-8999-999999999999'

    const page = new WasmCrdtDocument()
    const pageId = newDocumentId()
    declarePage(page, pageId)
    page.setPageId(pageId)
    page.setPageBlocks(
      JSON.stringify([
        { id: commentsId, type: 'comments', comments: { title: 'Thread' } },
        {
          id: pollId,
          type: 'poll',
          poll: { question: 'Pick?', multiple: false, closed: false },
        },
        { id: recurringId, type: 'recurring', recurring: { title: 'Tasks' } },
      ]),
    )
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: 'c_old_del',
            type: 'comment',
            author: actorId,
            body: '<p>gone</p>',
            deleted: true,
          },
          parent: commentsId,
        },
        {
          block: {
            id: 'c_just_del',
            type: 'comment',
            author: actorId,
            body: '<p>just deleted</p>',
            deleted: true,
          },
          parent: commentsId,
        },
        {
          block: {
            id: 'c_live',
            type: 'comment',
            author: actorId,
            body: '<p>hi</p>',
          },
          parent: commentsId,
        },
        {
          block: {
            id: taskId,
            type: 'recurring_task',
            title: 'Standup',
            schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
            scheduleMode: 'fixed',
            rotationMode: 'unassigned',
            poolMode: 'include',
            assignees: [],
            rotateAfter: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          parent: recurringId,
        },
      ]),
    )
    page.setAutomation(
      'a_prior_state',
      JSON.stringify({
        name: 'Prior state check',
        enabled: true,
        context: {
          comments: {
            kind: 'list',
            block: commentsId,
            in_page: true,
            fields: { body: { name: 'body', type: 'string' } },
            source: {
              kind: 'comments',
              label: 'Thread',
              block: commentsId,
              fields: { body: 'body' },
            },
          },
          poll_votes: {
            kind: 'property',
            block: pollId,
            name: 'total_votes',
            type: 'integer',
            source: { kind: 'poll_field', label: 'Votes' },
          },
          task_count: {
            kind: 'property',
            block: taskId,
            name: 'completed_count',
            type: 'integer',
            source: { kind: 'recurring_task_field', label: 'Done count' },
          },
          out: { kind: 'property', name: 'Out', type: 'string' },
        },
        when: [{ kind: 'changed', handle: 'poll_votes' }],
        if: [],
        then: [
          {
            kind: 'set',
            handle: 'out',
            value:
              '`${comments.count()}:${old.comments.count()}:${old.poll_votes}:${old.task_count}`',
          },
        ],
      }),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()
    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    pageDocumentState.socket = {
      sendUpdate: vi.fn(),
    } as unknown as DocumentSocket
    refreshSnapshot()

    reportLocalChanges(
      pageId,
      JSON.stringify({
        properties: {},
        fields: {
          c_just_del: { deleted: null },
        },
        labels: {},
        inside: {
          [commentsId]: [
            { id: 'c_old_del', type: 'comment' },
            { id: 'c_just_del', type: 'comment' },
            { id: 'c_live', type: 'comment' },
          ],
          [pollId]: [{ id: opt1, type: 'poll_option' }],
          [taskId]: [{ id: comp1, type: 'recurring_completion' }],
        },
        blocks: {
          [opt1]: {
            id: opt1,
            type: 'poll_option',
            label: 'Yes',
            [`vote:${actorId}`]: true,
          },
          [comp1]: {
            id: comp1,
            type: 'recurring_completion',
            count: 1,
            completedBy: actorId,
            completedAt: '2026-01-02T09:00:00.000Z',
          },
        },
        automations: ['a_prior_state'],
      }),
    )
    await automationRunsSettled()
    expect(told.errors).toEqual([])
    expect(property(page, 'Out')).toEqual({ type: 'string', value: '1:2:1:1' })
  })

  it('does not run client-side automations when the open page or watched source page is soft-deleted', async () => {
    const remote = otherDocument({ Flag: { type: 'string', value: 'off' } })
    const page = openPage([], {
      watch_remote: {
        name: 'Watch remote',
        enabled: true,
        context: {
          flag: {
            kind: 'property',
            name: 'Flag',
            document: remote,
            type: 'string',
          },
          out: { kind: 'property', name: 'Out', type: 'string' },
        },
        when: [{ kind: 'changed', handle: 'flag' }],
        if: [],
        then: [{ kind: 'set', handle: 'out', value: 'flag' }],
      },
    })
    const pageId = routingState.selectedId as DocumentId
    const remoteDoc = elsewhere.documents.get(remote) as WasmCrdtDocument

    documentsState.documentDeletedAt = {
      [pageId]: '2026-12-21T10:00:00.000Z',
    }
    remoteDoc.setProperty(
      'Flag',
      JSON.stringify({ type: 'string', value: 'while-page-trashed' }),
    )
    reportLocalChanges(remote, remoteDoc.takeLocalChanges())
    await automationRunsSettled()
    expect(device.runs).toBe(0)
    expect(property(page, 'Out')).toBeUndefined()

    documentsState.documentDeletedAt = {
      [remote]: '2026-12-21T10:00:00.000Z',
    }
    remoteDoc.setProperty(
      'Flag',
      JSON.stringify({ type: 'string', value: 'while-remote-trashed' }),
    )
    reportLocalChanges(remote, remoteDoc.takeLocalChanges())
    await automationRunsSettled()
    expect(device.runs).toBe(0)
    expect(property(page, 'Out')).toBeUndefined()

    documentsState.documentDeletedAt = {}
    remoteDoc.setProperty(
      'Flag',
      JSON.stringify({ type: 'string', value: 'live-now' }),
    )
    reportLocalChanges(remote, remoteDoc.takeLocalChanges())
    await automationRunsSettled()
    expect(device.runs).toBe(1)
    expect(property(page, 'Out')).toEqual({ type: 'string', value: 'live-now' })
  })
})
