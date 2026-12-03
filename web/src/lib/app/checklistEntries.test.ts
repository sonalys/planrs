import { beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import type { ChecklistItemState } from '@/lib/models/checklist'
import type { ReferenceAnnotation } from '@/lib/models/types'

/*
 * Requirements: Enter in the empty new-entry row at the end of a checklist
 * block leaves the list for a new line of text below it (FR-CHECK-055). The
 * end is the end of that block's own list: the page's other checklists, and
 * the page-level list, do not decide it. Enter in a row with text shows the
 * entry at once, from what the device wrote, before the server has it
 * (FR-CHECK-056), and a refused entry is named (FR-CHECK-057).
 */

const blocks = vi.hoisted(() => ({
  lists: new Map<string, ReferenceAnnotation[]>(),
}))
const unsynced = vi.hoisted(() => new Set<string>())
vi.mock('@/lib/api/offline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/offline')>()),
  isUnsyncedDocument: (id: string) => unsynced.has(id),
}))

const sections = vi.hoisted(() => ({
  added: [] as string[],
  blocks: [] as unknown[],
}))

/*
 * The device's replicas (DR-0051), without a server: a write applies to the
 * list held here at once, and its outcome is what the test says.
 */
const replicas = vi.hoisted(() => ({
  lists: new Map<string, string>(),
  writes: [] as Array<{ id: string; requires?: readonly string[] }>,
  outcome: 'stored' as 'stored' | 'refused',
  created: [] as Array<{
    id: string | undefined
    properties: Record<string, unknown>
    content: Record<string, unknown>
  }>,
}))

vi.mock('@/lib/api/replicas', () => ({
  setCreationFlush: () => {},
  openReplica: (id: string) => ({
    id,
    ready: Promise.resolve(),
    current: () => null,
    subscribe: () => () => {},
    release: () => {},
    write: async (
      change: (document: unknown) => unknown,
      options?: { requires?: readonly string[] },
    ) => {
      change({
        getSection: () => replicas.lists.get(id) ?? '[]',
        setSection: (_section: string, json: string) => {
          replicas.lists.set(id, json)
          return new Uint8Array([1])
        },
      })
      replicas.writes.push({ id, requires: options?.requires })
      return { key: `key-${replicas.writes.length}`, outcome: Promise.resolve(replicas.outcome) }
    },
  }),
  createLocalDocument: (
    properties: Record<string, unknown>,
    content: (document: unknown) => unknown,
    id?: string,
  ) => {
    const written: Record<string, unknown> = {}
    content({
      setProperty: (name: string, json: string) => {
        written[name] = JSON.parse(json)
        return new Uint8Array([1])
      },
    })
    replicas.created.push({ id, properties, content: written })
    // Never settles: the row must not wait for the device's own storage.
    return new Promise(() => {})
  },
}))

// The block's other subscriptions read entries the test does not need.
vi.mock('@/lib/api/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/socket')>()),
  DocumentSocket: class {
    connect(): void {}
    close(): void {}
  },
}))
// An entry's own document is written through a one-off socket; the test
// holds that write open (`gate`) or fails it (`fail`).
const entryWrites = vi.hoisted(() => ({
  gate: Promise.resolve() as Promise<void>,
  fail: false,
  count: 0,
}))
vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: () => Promise.reject(new Error('no server in this test')),
  withDocumentSocket: async (
    _id: string,
    action: (document: unknown, socket: unknown) => unknown,
  ) => {
    await entryWrites.gate
    if (entryWrites.fail) throw new Error('not written')
    entryWrites.count += 1
    await action(
      {
        setProperty: () => new Uint8Array([1]),
        setSection: () => new Uint8Array([1]),
      },
      { sendUpdate: () => {} },
    )
  },
}))

// An entry is a part of its list (DR-0023); the app reads it as readable
// through the list, which this test has no access snapshot for.
vi.mock('@/lib/models/referenceAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/models/referenceAccess')>()),
  referenceAccessKind: () => 'readable',
}))

vi.mock('./blockChecklists.svelte', async (importOriginal) => {
  const original = await importOriginal<typeof import('./blockChecklists.svelte')>()
  return {
    ...original,
    // A list the test pins, or the block's own list.
    checklistListFor: (sectionId?: string) =>
      blocks.lists.get(sectionId ?? '') ?? original.checklistListFor(sectionId),
  }
})

vi.mock('./pageSections.svelte', async (importOriginal) => {
  const original = await importOriginal<typeof import('./pageSections.svelte')>()
  return {
    ...original,
    // The page's blocks, and the same walked with the canvases' block
    // objects, of which this test has none (DR-0057).
    pageSectionsState: new Proxy(original.pageSectionsState, {
      get: (target, property) =>
        property === 'pageSections' || property === 'pageAndCanvasSections'
          ? sections.blocks
          : Reflect.get(target, property),
    }),
    addSectionAfter: async (id: string) => {
      sections.added.push(id)
    },
  }
})

const { checklistEntriesState, handleChecklistDraftEnter } = await import(
  './checklistEntries.svelte'
)
const { blockChecklistItems, primeBlockChecklist, setChecklistList } = await import(
  './blockChecklists.svelte'
)
const { clearNotices, noticesState } = await import('./notices.svelte')
const { stepPageHistory } = await import('./pageHistory')
const { toggleChecklist } = await import('./checklistItems.svelte')
const { accessState } = await import('./access.svelte')
const { PAGE_CONTENT_TYPE } = await import('./documents.svelte')

const SECTION = '0190a000-0000-7000-8000-000000000e01'
const ALPHA = documentId('0190a000-0000-7000-8000-000000000e11')
const BETA = documentId('0190a000-0000-7000-8000-000000000e12')
const CHILD = documentId('0190a000-0000-7000-8000-000000000e13')

function entry($ref: string, indent = 0): ReferenceAnnotation {
  return { $ref, indent } as ReferenceAnnotation
}

function draftAfter(afterTargetId: ReturnType<typeof documentId> | null): void {
  checklistEntriesState.checklistDraft = {
    key: 'draft',
    label: '',
    creating: false,
    afterTargetId,
    indent: 0,
    sectionId: SECTION,
  }
}

beforeEach(() => {
  blocks.lists.clear()
  sections.added = []
  sections.blocks = []
  replicas.lists.clear()
  replicas.writes = []
  replicas.created = []
  replicas.outcome = 'stored'
  unsynced.clear()
  entryWrites.gate = Promise.resolve()
  entryWrites.fail = false
  entryWrites.count = 0
  accessState.accessControl = null
  clearNotices()
  checklistEntriesState.checklistDraft = null
})

describe('Enter in an empty new-entry row', () => {
  // FR-CHECK-055
  it('adds a text block below the checklist from the row after its last entry', () => {
    blocks.lists.set(SECTION, [entry(ALPHA), entry(BETA)])
    draftAfter(BETA)

    expect(handleChecklistDraftEnter(SECTION, '<p></p>')).toBeUndefined()

    expect(checklistEntriesState.checklistDraft).toBeNull()
    expect(sections.added).toEqual([SECTION])
  })

  // FR-CHECK-055: the last entry's indented entries belong to it.
  it('counts the indented entries under the last entry as its own', () => {
    blocks.lists.set(SECTION, [entry(ALPHA), entry(BETA), entry(CHILD, 1)])
    draftAfter(BETA)
    handleChecklistDraftEnter(SECTION, '')
    expect(sections.added).toEqual([SECTION])
  })

  // FR-CHECK-055: a row between entries is not the end of the list.
  it('only closes a row that is not at the end', () => {
    blocks.lists.set(SECTION, [entry(ALPHA), entry(BETA)])
    draftAfter(ALPHA)
    handleChecklistDraftEnter(SECTION, '<p></p>')
    expect(checklistEntriesState.checklistDraft).toBeNull()
    expect(sections.added).toEqual([])
  })

  // FR-CHECK-027: a row with text adds that entry and stays.
  it('keeps the row for the next entry when it has text', () => {
    blocks.lists.set(SECTION, [entry(ALPHA)])
    draftAfter(ALPHA)
    // The entry is created in the background; this test does not await it.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(handleChecklistDraftEnter(SECTION, '<p>beta</p>')).toBe('clear')
    expect(checklistEntriesState.checklistDraft).not.toBeNull()
    expect(sections.added).toEqual([])
  })
})

describe('Enter in a new-entry row with text', () => {
  const LIST = documentId('0190a000-0000-7000-8000-000000000e21')

  /** A checklist block whose list holds ALPHA, with the row after ALPHA. */
  function blockWithAlpha(): void {
    sections.blocks = [{ id: SECTION, type: 'checklist', checklist: { $ref: LIST } }]
    replicas.lists.set(LIST, JSON.stringify([entry(ALPHA)]))
    primeBlockChecklist(LIST, 'checklist', SECTION, [entry(ALPHA)], [])
    draftAfter(ALPHA)
  }

  /** The member may write the page and its entries. */
  function grantWrite(): void {
    accessState.pageCanWrite = true
    accessState.accessControl = {
      hasDocument: () => true,
      canReadDocumentById: () => true,
      canWriteDocumentById: () => true,
    } as unknown as typeof accessState.accessControl
  }

  function rowTargets(): string[] {
    return blockChecklistItems(SECTION).map((item) => item.targetId)
  }

  /** The entries whose rows show their label and checked state. */
  function shownTargets(): Set<string> {
    return new Set(
      blockChecklistItems(SECTION)
        .filter((item) => item.loaded)
        .map((item) => item.targetId),
    )
  }

  /** Whether every entry in `shown` still shows its row. */
  function stillShown(shown: Set<string>): boolean {
    const now = shownTargets()
    return [...shown].every((id) => now.has(id))
  }

  // FR-CHECK-056: the entry shows at once, from what the device wrote, while
  // its document is still only queued for creation on the device.
  it('shows the entry with its label at once, before the server has it', async () => {
    blockWithAlpha()

    expect(handleChecklistDraftEnter(SECTION, '<p>beta</p>')).toBe('clear')

    await vi.waitFor(() => expect(rowTargets()).toHaveLength(2))
    const [made] = replicas.created
    expect(made?.properties).toEqual({ content_type: PAGE_CONTENT_TYPE, parent: LIST })
    expect(made?.content).toEqual({
      title: 'beta',
      done: { type: 'boolean', value: false },
    })
    const created = made?.id
    expect(rowTargets()).toEqual([ALPHA, created])
    const row = blockChecklistItems(SECTION)[1]
    expect(row?.loaded).toBe(true)
    expect(row?.label).toContain('beta')
    // The row moved on to the new entry, so the next one follows it.
    expect(checklistEntriesState.checklistDraft?.afterTargetId).toBe(created)
    // FR-SYNC-011, FR-SYNC-038: the list write names the entry it needs.
    expect(replicas.writes).toEqual([{ id: LIST, requires: [created] }])
  })

  // FR-CHECK-027, FR-CHECK-056: entries typed faster than anything is saved
  // land in the order they were entered, each after the one before.
  it('keeps fast entries in the order they were entered', async () => {
    blockWithAlpha()

    handleChecklistDraftEnter(SECTION, '<p>one</p>')
    handleChecklistDraftEnter(SECTION, '<p>two</p>')
    handleChecklistDraftEnter(SECTION, '<p>three</p>')

    await vi.waitFor(() => expect(rowTargets()).toHaveLength(4))
    const ids = replicas.created.map((made) => made.id)
    expect(replicas.created.map((made) => made.content.title)).toEqual([
      'one',
      'two',
      'three',
    ])
    expect(rowTargets()).toEqual([ALPHA, ...ids])
    expect(checklistEntriesState.checklistDraft?.afterTargetId).toBe(ids[2])
  })

  // FR-CHECK-057: a refusal of the entry's place in the list names it.
  it('names an entry the server refused', async () => {
    blockWithAlpha()
    replicas.outcome = 'refused'

    handleChecklistDraftEnter(SECTION, '<p>gamma</p>')

    await vi.waitFor(() => expect(noticesState.editorError).toContain('"gamma"'))
  })

  // FR-CHECK-039, FR-SYNC-038: undo takes the entry out; redo puts it back
  // and, like the first write, needs the entry's document to exist.
  it('redoes an entry with the document it needs', async () => {
    blockWithAlpha()
    handleChecklistDraftEnter(SECTION, '<p>delta</p>')
    await vi.waitFor(() => expect(rowTargets()).toHaveLength(2))
    const created = replicas.created[0]?.id

    const listRefs = () =>
      (JSON.parse(replicas.lists.get(LIST) ?? '[]') as ReferenceAnnotation[]).map(
        (annotation) => annotation.$ref,
      )
    await stepPageHistory('undo')
    expect(listRefs()).toEqual([ALPHA])

    await stepPageHistory('redo')
    expect(replicas.writes.at(-1)).toEqual({ id: LIST, requires: [created] })
    expect(listRefs()).toEqual([ALPHA, created])
  })

  // FR-SYNC-038: an entry refused for good never comes back through another
  // change of the list, such as undoing its removal.
  it('never names an entry the server refused again', async () => {
    blockWithAlpha()
    replicas.outcome = 'refused'
    handleChecklistDraftEnter(SECTION, '<p>zeta</p>')
    await vi.waitFor(() => expect(noticesState.editorError).toContain('"zeta"'))
    const refused = replicas.created[0]?.id
    replicas.outcome = 'stored'

    await setChecklistList(SECTION, [entry(ALPHA), entry(refused ?? '')])

    const refs = (JSON.parse(replicas.lists.get(LIST) ?? '[]') as ReferenceAnnotation[]).map(
      (annotation) => annotation.$ref,
    )
    expect(refs).not.toContain(refused)
  })

  // FR-SYNC-038: an entry put back while its creation is still queued is
  // written with it, so a refusal of the creation takes the write along.
  it('requires an entry it puts back that is still being created', async () => {
    blockWithAlpha()
    handleChecklistDraftEnter(SECTION, '<p>eta</p>')
    await vi.waitFor(() => expect(rowTargets()).toHaveLength(2))
    const created = replicas.created[0]?.id ?? ''
    unsynced.add(created)

    // Removed, then put back by an undo, while still queued for creation.
    await setChecklistList(SECTION, [entry(ALPHA)])
    await setChecklistList(SECTION, [entry(ALPHA), entry(created)])

    expect(replicas.writes.at(-1)).toEqual({ id: LIST, requires: [created] })
  })

  // FR-SYNC-037, FR-CHECK-057: a refused entry is gone for good; its history
  // step writes nothing, and redo never names a document that will not exist.
  it('leaves the list alone when a refused entry is undone or redone', async () => {
    blockWithAlpha()
    replicas.outcome = 'refused'
    handleChecklistDraftEnter(SECTION, '<p>epsilon</p>')
    await vi.waitFor(() => expect(noticesState.editorError).toContain('"epsilon"'))
    const writes = replicas.writes.length

    await stepPageHistory('undo')
    await stepPageHistory('redo')

    expect(replicas.writes).toHaveLength(writes)
  })

  // FR-CHECK-058: marking an entry shows at once, and no row of the
  // checklist turns into a placeholder while the change is saved.
  it('shows a marked entry at once and keeps every row shown while it is saved', async () => {
    blockWithAlpha()
    grantWrite()
    handleChecklistDraftEnter(SECTION, '<p>theta</p>')
    await vi.waitFor(() => expect(rowTargets()).toHaveLength(2))
    const row = () => blockChecklistItems(SECTION)[1]
    // Alpha's subscription never answers in this test, so it stays loading
    // (FR-CHECK-064); no row that is shown may turn into a placeholder.
    const shown = shownTargets()
    const allShown = () => stillShown(shown)
    expect(row()?.loaded).toBe(true)
    expect(row()?.done).toBe(false)
    let release: () => void = () => {}
    entryWrites.gate = new Promise((resolve) => {
      release = resolve
    })

    const marking = toggleChecklist(row() as ChecklistItemState, SECTION)

    expect(row()?.done).toBe(true)
    expect(allShown()).toBe(true)
    release()
    await marking
    expect(entryWrites.count).toBe(1)
    expect(row()?.done).toBe(true)
    expect(row()?.label).toContain('theta')
    expect(allShown()).toBe(true)
  })

  // FR-CHECK-058: a change that could not be written shows what the entry
  // holds again.
  it('shows the entry as it was when marking it could not be written', async () => {
    blockWithAlpha()
    grantWrite()
    handleChecklistDraftEnter(SECTION, '<p>iota</p>')
    await vi.waitFor(() => expect(rowTargets()).toHaveLength(2))
    const row = () => blockChecklistItems(SECTION)[1]
    const shown = shownTargets()
    expect(row()?.loaded).toBe(true)
    entryWrites.fail = true

    await toggleChecklist(row() as ChecklistItemState, SECTION)

    expect(row()?.done).toBe(false)
    expect(stillShown(shown)).toBe(true)
  })
})
