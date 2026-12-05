import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import type { AutomationHandle } from '@/lib/models/automations'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'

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
const elsewhere = vi.hoisted(() => ({ documents: new Map<string, unknown>(), sent: [] as string[] }))
const told = vi.hoisted(() => ({ notices: [] as string[], errors: [] as string[] }))
const device = vi.hoisted(() => ({ runs: 0 }))

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  withDocumentSocket: vi.fn(
    async (
      id: string,
      action: (document: WasmCrdtDocument, socket: { sendUpdate: (update: Uint8Array) => void }) => void,
    ) => {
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

vi.mock('./access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./access.svelte')>()),
  canReadReference: () => true,
  canWriteLocally: () => true,
}))

vi.mock('./notices.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./notices.svelte')>()),
  showNotice: (message: string) => told.notices.push(message),
  showError: (message: string) => told.errors.push(message),
}))

const { reportLocalChanges } = await import('@/lib/api/automationReports')
const { automationRunsSettled } = await import('./automationRunner')
const { pageDocumentState, refreshSnapshot } = await import('./pageDocument.svelte')
const { routingState } = await import('./routing.svelte')
const { accessState } = await import('./access.svelte')

/** A checklist of the page whole: each entry's `checked` and `label`. */
const tasks: AutomationHandle = {
  kind: 'list',
  block: 'list',
  in_page: true,
  fields: { checked: { name: 'checked', type: 'boolean' }, label: { name: 'label', type: 'string' } },
  source: { kind: 'checklist', label: 'Tasks', block: 'list', fields: { checked: 'checked', label: 'label' } },
}

function own(id: string, label: string, checked: boolean) {
  return { block: { id, type: 'entry', label, checked, indent: 0 }, parent: 'list' }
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
    elsewhere.documents.clear()
    elsewhere.sent = []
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
})
