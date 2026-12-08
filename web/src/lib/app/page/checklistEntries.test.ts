import { beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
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
vi.mock('@/lib/models/page/referenceAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/models/page/referenceAccess')>()),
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
const { clearNotices } = await import('@/lib/app/core/notices.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')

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
