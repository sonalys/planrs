import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { initWasm, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  documentId,
  isUuidFolderPath,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import {
  type FolderBlock,
  type IndexNode,
  workspaceChildKey,
} from '@/lib/models/workspace/indexTree'
import {
  addFolders,
  addWorkspaceFolders,
  forgetPages,
  moveFolders,
  placePages,
  readIndex,
  removeFolders,
  seedIndex,
  updateFolder,
} from './indexDocument'

/*
 * The workspace index as blocks (DR-0060): a folder is a block, where it
 * lies is its entry in `map:parents`, and folders of one parent are ordered
 * by `list:display-order`; the manual page order is `list:page-order`. Two
 * devices that change the index at once each keep their change.
 */

/** Fixed block ids for the folders of the test index. */
const WORKSPACE = '0190a000-0000-7000-8000-0000000000b1'
const PROJECTS = '0190a000-0000-7000-8000-0000000000b2'
const RESOURCES = '0190a000-0000-7000-8000-0000000000b3'
const X = '0190a000-0000-7000-8000-0000000000a1'
const Y_ID = '0190a000-0000-7000-8000-0000000000a2'
const N = '0190a000-0000-7000-8000-0000000000a3'
const M = '0190a000-0000-7000-8000-0000000000a4'

const PAGE_1 = documentId('0190a000-0000-7000-8000-000000000411')
const PAGE_2 = documentId('0190a000-0000-7000-8000-000000000412')
const PAGE_3 = documentId('0190a000-0000-7000-8000-000000000413')
const PAGE_4 = documentId('0190a000-0000-7000-8000-000000000414')

function folder(id: string, name: string): FolderBlock {
  return {
    id,
    type: 'folder',
    name,
    icon: '📁',
    filter: { folder: `${WORKSPACE_FOLDER_KEY}/${id}` },
  }
}

/** Ids of every folder, depth first. */
function folderIds(nodes: IndexNode[]): string[] {
  return nodes.flatMap((node) => [node.id, ...folderIds(node.children ?? [])])
}

/** Each folder as `Parent/Child`, in tree order. */
function outline(nodes: IndexNode[], prefix = ''): string[] {
  return nodes.flatMap((node) => [
    `${prefix}${node.name}`,
    ...outline(node.children ?? [], `${prefix}${node.name}/`),
  ])
}

/**
 * An index with Workspace, Projects, and Resources under fixed ids and,
 * under Workspace, X and Y.
 */
function seeded(): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  addFolders(document, [
    {
      block: {
        id: WORKSPACE,
        type: 'folder',
        name: 'Workspace',
        icon: '🏠',
        filter: { folder: WORKSPACE_FOLDER_KEY },
      },
      parent: null,
    },
    { block: folder(PROJECTS, 'Projects'), parent: WORKSPACE },
    { block: folder(RESOURCES, 'Resources'), parent: WORKSPACE },
    { block: folder(X, 'X'), parent: WORKSPACE },
    { block: folder(Y_ID, 'Y'), parent: WORKSPACE },
  ])
  placePages(document, [PAGE_1, PAGE_2, PAGE_3, PAGE_4], null)
  return document
}

/** Two replicas of one state. */
function pair(start: () => WasmCrdtDocument = seeded) {
  const a = start()
  const b = new WasmCrdtDocument()
  b.applyUpdate(a.encodeState())
  return { a, b }
}

/** Each replica merges the other's updates; both then read the same index. */
function exchange(
  a: WasmCrdtDocument,
  fromA: Uint8Array[],
  b: WasmCrdtDocument,
  fromB: Uint8Array[],
) {
  for (const update of fromA) b.mergeTrustedUpdate(update)
  for (const update of fromB) a.mergeTrustedUpdate(update)
  const index = readIndex(a)
  expect(readIndex(b)).toEqual(index)
  return index
}

/** The document's state vector: unchanged when nothing was written. */
function stateVectorOf(document: WasmCrdtDocument): Uint8Array {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, document.encodeState())
  return Y.encodeStateVector(doc)
}

/** The roots an update writes to, applied on top of `state`. */
function rootsWritten(state: Uint8Array, updates: Uint8Array[]): string[] {
  const doc = new Y.Doc()
  const roots = new Map<unknown, string>()
  for (const name of [
    'map:blocks',
    'map:parents',
    'map:properties',
    'map:sections',
    'map:shape',
  ]) {
    roots.set(doc.getMap(name), name)
  }
  for (const name of ['list:display-order', 'list:page-order']) {
    roots.set(doc.getArray(name), name)
  }
  Y.applyUpdate(doc, state)
  const written = new Set<string>()
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    for (const type of transaction.changed.keys()) {
      written.add(roots.get(type) ?? 'other')
    }
  })
  for (const update of updates) Y.applyUpdate(doc, update)
  return [...written].sort()
}

beforeAll(async () => {
  await initWasm()
})

describe('the index document', () => {
  // FR-INDEX-011, FR-INDEX-018, FR-INDEX-020
  it('starts with the Workspace folder holding Projects and Resources, and the title as a property', () => {
    const document = new WasmCrdtDocument()
    const state = document.encodeState()
    const updates = seedIndex(document)
    // The folders in one update, the title in another.
    expect(updates).toHaveLength(2)
    expect(rootsWritten(state, updates.slice(0, 1))).toEqual([
      'list:display-order',
      'map:blocks',
      'map:parents',
    ])
    const index = readIndex(document)
    expect(outline(index.nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Resources',
    ])
    const [root] = index.nodes
    expect(root?.filter).toEqual({ folder: WORKSPACE_FOLDER_KEY })
    expect(root?.icon).toBe('🏠')
    expect(root?.children?.map((node) => node.icon)).toEqual(['🚀', '🌐'])
    // Every id is generated, the root folder's block id too; only the root
    // folder's key is fixed.
    const ids = folderIds(index.nodes)
    expect(new Set(ids).size).toBe(3)
    expect(ids).not.toContain(WORKSPACE_FOLDER_KEY)
    for (const id of ids) expect(isUuidFolderPath(id)).toBe(true)
    for (const child of root?.children ?? []) {
      expect(child.filter.folder).toMatch(`${WORKSPACE_FOLDER_KEY}/`)
      expect(child.filter.folder.endsWith(child.id)).toBe(false)
    }
    expect(index.pageOrder).toEqual([])
    const snapshot = parseSnapshot(document)
    expect(snapshot.properties.title).toBe('planrs')
    expect(snapshot.sections).toEqual({})
    expect(snapshot.shape).toBeNull()

    // Seeding again writes nothing.
    expect(seedIndex(document)).toEqual([])
  })

  // FR-INDEX-018
  it('never seeds an index that shows a folder', () => {
    const document = new WasmCrdtDocument()
    seedIndex(document)
    const projects = readIndex(document).nodes[0]?.children?.[0]?.id ?? ''
    removeFolders(document, [projects])
    const before = stateVectorOf(document)
    expect(seedIndex(document)).toEqual([])
    expect(stateVectorOf(document)).toEqual(before)
    expect(outline(readIndex(document).nodes)).toEqual([
      'Workspace',
      'Workspace/Resources',
    ])
  })

  // FR-SEED-001
  it('adds inside the Workspace folder only the named folders it lacks, in one update', () => {
    const document = new WasmCrdtDocument()
    seedIndex(document)
    const tree = readIndex(document)
    const resources = workspaceChildKey(tree, 'Resources')
    removeFolders(document, [tree.nodes[0]?.children?.[0]?.id ?? ''])
    const updates = addWorkspaceFolders(document, [
      { name: 'Projects', icon: '🚀' },
      { name: 'Resources', icon: '🌐' },
    ])
    expect(updates).toHaveLength(1)
    const after = readIndex(document)
    expect(outline(after.nodes)).toEqual([
      'Workspace',
      'Workspace/Resources',
      'Workspace/Projects',
    ])
    expect(workspaceChildKey(after, 'Resources')).toBe(resources)
    expect(workspaceChildKey(after, 'Projects')).not.toBeNull()
    expect(
      addWorkspaceFolders(document, [{ name: 'Projects', icon: '🚀' }]),
    ).toEqual([])
    expect(
      addWorkspaceFolders(new WasmCrdtDocument(), [
        { name: 'Projects', icon: '🚀' },
      ]),
    ).toEqual([])
  })

  // FR-INDEX-016: each operation is one update; a move writes where the
  // folder lies, its place, or both.
  it('writes each operation to its own roots only', () => {
    const document = seeded()
    const write = (operation: () => Uint8Array[]) => {
      const state = document.encodeState()
      const updates = operation()
      expect(updates).toHaveLength(1)
      return rootsWritten(state, updates)
    }

    expect(
      write(() => addFolders(document, [{ block: folder(N, 'N'), parent: X }])),
    ).toEqual(['list:display-order', 'map:blocks', 'map:parents'])
    expect(write(() => updateFolder(document, N, { name: 'Renamed' }))).toEqual(
      ['map:blocks'],
    )
    expect(write(() => updateFolder(document, N, { icon: '🧪' }))).toEqual([
      'map:blocks',
    ])
    // Last already: only where it lies changes.
    expect(write(() => moveFolders(document, [N], Y_ID, null))).toEqual([
      'map:parents',
    ])
    expect(write(() => moveFolders(document, [N], null, X))).toEqual([
      'list:display-order',
      'map:parents',
    ])
    expect(write(() => placePages(document, [PAGE_4], PAGE_1))).toEqual([
      'list:page-order',
    ])
    expect(write(() => removeFolders(document, [N]))).toEqual([
      'list:display-order',
      'map:blocks',
    ])
  })

  // FR-INDEX-016
  it('removes a folder with every folder inside it in one update', () => {
    const document = seeded()
    addFolders(document, [
      { block: folder(N, 'N'), parent: X },
      { block: folder(Y_ID, 'Y'), parent: N },
    ])
    const updates = removeFolders(document, [X])
    expect(updates).toHaveLength(1)
    expect(outline(readIndex(document).nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Resources',
    ])
  })

  // FR-INDEX-016
  it('moves nothing into itself or a folder inside it, and nothing it does not show', () => {
    const document = seeded()
    addFolders(document, [{ block: folder(N, 'N'), parent: X }])
    const before = readIndex(document)
    expect(moveFolders(document, [X], N, null)).toEqual([])
    expect(moveFolders(document, [X], X, null)).toEqual([])
    expect(moveFolders(document, ['missing'], null, null)).toEqual([])
    expect(readIndex(document)).toEqual(before)
  })

  // FR-INDEX-013, FR-INDEX-016
  it('reorders folders among their siblings and nests one last inside another', () => {
    const document = seeded()
    moveFolders(document, [Y_ID], WORKSPACE, PROJECTS)
    expect(outline(readIndex(document).nodes)).toEqual([
      'Workspace',
      'Workspace/Y',
      'Workspace/Projects',
      'Workspace/Resources',
      'Workspace/X',
    ])
    moveFolders(document, [X, Y_ID], RESOURCES, null)
    expect(outline(readIndex(document).nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Resources',
      'Workspace/Resources/X',
      'Workspace/Resources/Y',
    ])
    moveFolders(document, [Y_ID], null, null)
    expect(outline(readIndex(document).nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Resources',
      'Workspace/Resources/X',
      'Y',
    ])
  })

  // FR-INDEX-017
  it('writes nothing to rename a folder it no longer shows', () => {
    const document = seeded()
    removeFolders(document, [X])
    expect(updateFolder(document, X, { name: 'Back' })).toEqual([])
    expect(outline(readIndex(document).nodes)).not.toContain('Workspace/Back')
  })

  // FR-INDEX-019
  it('sends nothing for a rename of a folder the index no longer shows', () => {
    const document = seeded()
    removeFolders(document, [X])
    const before = stateVectorOf(document)
    expect(updateFolder(document, X, { name: 'Renamed' })).toEqual([])
    expect(stateVectorOf(document)).toEqual(before)
    expect(outline(readIndex(document).nodes)).not.toContain('Workspace/X')
  })

  // FR-INDEX-019
  it('writes nothing to add or move into a folder the index no longer shows', () => {
    const document = seeded()
    removeFolders(document, [X])
    const shown = readIndex(document)
    const before = stateVectorOf(document)
    expect(
      addFolders(document, [
        { block: folder(N, 'N'), parent: X },
        { block: folder(M, 'M'), parent: N },
      ]),
    ).toEqual([])
    expect(moveFolders(document, [Y_ID], X, null)).toEqual([])
    expect(stateVectorOf(document)).toEqual(before)
    expect(readIndex(document)).toEqual(shown)
  })

  // FR-INDEX-021
  it('writes nothing to place pages already where they go', () => {
    const document = seeded()
    expect(placePages(document, [PAGE_3, PAGE_4], null)).toEqual([])
    expect(placePages(document, [], null)).toEqual([])
  })

  // FR-INDEX-021
  it('takes pages out of the page order, and writes nothing for pages it does not list', () => {
    const document = seeded()
    const state = document.encodeState()
    const updates = forgetPages(document, [PAGE_2, PAGE_4])
    expect(updates).toHaveLength(2)
    expect(rootsWritten(state, updates)).toEqual(['list:page-order'])
    expect(readIndex(document).pageOrder).toEqual([PAGE_1, PAGE_3])
    const before = stateVectorOf(document)
    expect(forgetPages(document, [PAGE_2, PAGE_4])).toEqual([])
    expect(forgetPages(document, [])).toEqual([])
    expect(stateVectorOf(document)).toEqual(before)
  })
})

describe('the index changed on two devices at once', () => {
  // FR-INDEX-017, FR-INDEX-019
  it('keeps both a rename and a move of one folder', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      updateFolder(a, X, { name: 'Renamed' }),
      b,
      moveFolders(b, [X], PROJECTS, null),
    )
    expect(outline(index.nodes)).toContain('Workspace/Projects/Renamed')
    expect(outline(index.nodes)).not.toContain('Workspace/X')
  })

  // FR-INDEX-017
  it('keeps a folder deleted when it was renamed at the same time', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      updateFolder(a, X, { name: 'Renamed' }),
      b,
      removeFolders(b, [X]),
    )
    const names = outline(index.nodes)
    expect(names).not.toContain('Workspace/Renamed')
    expect(names).not.toContain('Workspace/X')
  })

  // FR-INDEX-017
  it('keeps a folder deleted when it was moved at the same time', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      moveFolders(a, [X], PROJECTS, null),
      b,
      removeFolders(b, [X]),
    )
    const names = outline(index.nodes)
    expect(names).not.toContain('Workspace/Projects/X')
    expect(names).not.toContain('Workspace/X')
  })

  // FR-INDEX-017
  it('shows again a folder deleted on one device that the other renamed and moved', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      [
        ...updateFolder(a, X, { name: 'Renamed' }),
        ...moveFolders(a, [X], PROJECTS, null),
      ],
      b,
      removeFolders(b, [X]),
    )
    // The exception of FR-INDEX-017: the rename writes the folder's block
    // and the move its place again, after the delete removed both, so the
    // folder is shown as the device that renamed and moved it left it.
    expect(outline(index.nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Projects/Renamed',
      'Workspace/Resources',
      'Workspace/Y',
    ])
  })

  // FR-INDEX-017
  it('keeps a folder added while another was deleted', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      addFolders(a, [{ block: folder(N, 'N'), parent: X }]),
      b,
      removeFolders(b, [Y_ID]),
    )
    expect(outline(index.nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Resources',
      'Workspace/X',
      'Workspace/X/N',
    ])
  })

  // FR-INDEX-012, FR-INDEX-017
  it('shows at the top a folder added inside a folder deleted at the same time', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      addFolders(a, [{ block: folder(N, 'N'), parent: X }]),
      b,
      removeFolders(b, [X]),
    )
    expect(outline(index.nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Resources',
      'Workspace/Y',
      'N',
    ])
  })

  // FR-INDEX-011, FR-INDEX-017
  it('shows a folder two devices moved at once in one place, once', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      moveFolders(a, [X], PROJECTS, null),
      b,
      moveFolders(b, [X], RESOURCES, null),
    )
    const placed = outline(index.nodes).filter((name) => name.endsWith('/X'))
    expect(placed).toHaveLength(1)
    expect(['Workspace/Projects/X', 'Workspace/Resources/X']).toContain(
      placed[0],
    )
  })

  // FR-INDEX-014, FR-INDEX-017
  it('opens a loop of two folders moved into each other at the smallest id', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      moveFolders(a, [X], Y_ID, null),
      b,
      moveFolders(b, [Y_ID], X, null),
    )
    // X's id is the smaller: X lies where it is, at the top, Y inside it.
    expect(X < Y_ID).toBe(true)
    expect(outline(index.nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Resources',
      'X',
      'X/Y',
    ])
  })

  // FR-INDEX-017, FR-INDEX-021
  it('lists each page once when two devices reorder pages of one folder', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      placePages(a, [PAGE_4], PAGE_1),
      b,
      placePages(b, [PAGE_1], null),
    )
    expect(index.pageOrder).toHaveLength(4)
    expect(new Set(index.pageOrder)).toEqual(
      new Set([PAGE_1, PAGE_2, PAGE_3, PAGE_4]),
    )
  })

  // FR-INDEX-017, FR-INDEX-021
  it('keeps both reorders of pages of two folders', () => {
    const { a, b } = pair()
    // PAGE_1 and PAGE_2 are in one folder, PAGE_3 and PAGE_4 in another.
    const index = exchange(
      a,
      placePages(a, [PAGE_2], PAGE_1),
      b,
      placePages(b, [PAGE_4], PAGE_3),
    )
    expect(index.pageOrder).toEqual([PAGE_2, PAGE_1, PAGE_4, PAGE_3])
  })

  // FR-INDEX-017
  it('keeps both a page reorder and a folder rename', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      placePages(a, [PAGE_3], PAGE_1),
      b,
      updateFolder(b, X, { name: 'Renamed' }),
    )
    expect(index.pageOrder).toEqual([PAGE_3, PAGE_1, PAGE_2, PAGE_4])
    expect(outline(index.nodes)).toContain('Workspace/Renamed')
  })

  // FR-INDEX-019
  it('renames the folder it names when another was added before it', () => {
    const { a, b } = pair()
    const index = exchange(
      a,
      addFolders(a, [{ block: folder(N, 'N'), parent: WORKSPACE, before: X }]),
      b,
      updateFolder(b, X, { name: 'Renamed' }),
    )
    expect(outline(index.nodes)).toEqual([
      'Workspace',
      'Workspace/Projects',
      'Workspace/Resources',
      'Workspace/N',
      'Workspace/Renamed',
      'Workspace/Y',
    ])
  })
})
