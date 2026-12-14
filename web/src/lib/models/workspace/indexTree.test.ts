import { describe, expect, it } from 'vitest'
import {
  type IndexNode,
  newCollectionBlock,
  newFolderBlock,
  nextFolderKey,
  pageOrderPlacement,
  pathOfFolder,
  readIndexTree,
  treeStructureKey,
  workspaceChildKey,
} from './indexTree'
import {
  accessObjectId,
  documentId,
  folderKey,
  isUuidFolderPath,
  tryFolderKey,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'

describe('folder keys', () => {
  it('roots generated folders at the fixed workspace UUID', () => {
    const key = nextFolderKey({ folder: WORKSPACE_FOLDER_KEY })
    expect(isUuidFolderPath(key)).toBe(true)
    expect(key.startsWith(`${WORKSPACE_FOLDER_KEY}/`)).toBe(true)
  })

  it('creates a UUID path for a top-level folder under the workspace root', () => {
    const key = nextFolderKey({})
    expect(isUuidFolderPath(key)).toBe(true)
    expect(key.startsWith(`${WORKSPACE_FOLDER_KEY}/`)).toBe(true)
  })

  it('does not carry a legacy name parent into a new key', () => {
    const key = nextFolderKey({ folder: 'workspace/projects' })
    expect(isUuidFolderPath(key)).toBe(true)
    expect(key.startsWith(`${WORKSPACE_FOLDER_KEY}/`)).toBe(true)
  })

  it('rejects folder names and partial UUID paths', () => {
    expect(() => folderKey('workspace')).toThrow('Invalid folder key')
    expect(() => folderKey(`${WORKSPACE_FOLDER_KEY}/projects`)).toThrow(
      'Invalid folder key',
    )
    expect(folderKey(`/${WORKSPACE_FOLDER_KEY}/`)).toBe(WORKSPACE_FOLDER_KEY)
    expect(tryFolderKey(`/${WORKSPACE_FOLDER_KEY}/`)).toBe(WORKSPACE_FOLDER_KEY)
  })

  it('passes system relation ids through without treating them as folders', () => {
    expect(accessObjectId('workspace')).toBe('workspace')
    expect(accessObjectId(WORKSPACE_FOLDER_KEY)).toBe(WORKSPACE_FOLDER_KEY)
  })
  it('makes a new folder block with a generated id, inline name, and no separate icon field', () => {
    const block = newFolderBlock({ folder: WORKSPACE_FOLDER_KEY }, '📁 Notes')
    expect(block).toMatchObject({ type: 'folder', name: '📁 Notes' })
    expect(block).not.toHaveProperty('icon')
    expect(isUuidFolderPath(block.filter.folder)).toBe(true)
    expect(isUuidFolderPath(block.id)).toBe(true)
    expect(block.filter.folder.startsWith(`${WORKSPACE_FOLDER_KEY}/`)).toBe(
      true,
    )
    expect(block.filter.folder.endsWith(block.id)).toBe(false)
  })
})

const A = '0190a000-0000-7000-8000-0000000000a1'
const B = '0190a000-0000-7000-8000-0000000000a2'
const C = '0190a000-0000-7000-8000-0000000000a3'
const D = '0190a000-0000-7000-8000-0000000000a4'

function block(id: string, name = id.slice(-2), extra: object = {}) {
  return {
    id,
    type: 'folder',
    name,
    filter: { folder: `${WORKSPACE_FOLDER_KEY}/${id}` },
    ...extra,
  }
}

function outline(nodes: IndexNode[], prefix = ''): string[] {
  return nodes.flatMap((node) => {
    const name = `${prefix}${node.id.slice(-2)}`
    return [name, ...outline(node.children ?? [], `${name}/`)]
  })
}

describe('reading the index document', () => {
  it('nests folders by their parent, keeps siblings in block order, and omits separate icon fields', () => {
    const tree = readIndexTree(
      [
        block(C),
        block(A, ' 🧪 Alpha ', { icon: 'ignored' }),
        block(B),
        block(D),
      ],
      { [B]: A, [D]: A, [C]: 'gone' },
      [],
    )
    expect(outline(tree.nodes)).toEqual(['a3', 'a1', 'a1/a2', 'a1/a4'])
    expect(tree.nodes[1]).toMatchObject({
      id: A,
      name: '🧪 Alpha',
      filter: { folder: `${WORKSPACE_FOLDER_KEY}/${A}` },
    })
    expect(tree.nodes[0]).not.toHaveProperty('icon')
    expect(tree.nodes[1]).not.toHaveProperty('icon')
    expect(tree.nodes[1]).not.toHaveProperty('order')
  })
  it('skips a block that is not a usable folder, without an error', () => {
    const blocks: unknown[] = [
      null,
      'folder',
      [],
      { ...block(A), type: 'text' },
      { ...block(A), id: '' },
      { ...block(A), id: 7 },
      { ...block(A), name: '   ' },
      { ...block(A), filter: undefined },
      { ...block(A), filter: [] },
      { ...block(A), filter: {} },
      { ...block(A), filter: { content_type: 'page' } },
      { ...block(A), filter: { limit: '3' } },
      { ...block(A), filter: { folder: 3 } },
      { ...block(A), filter: { ' ': 'x' } },
      block(B),
      block(B, 'later copy'),
    ]
    const tree = readIndexTree(blocks, { [B]: A }, [])
    expect(outline(tree.nodes)).toEqual(['a2'])
    expect(tree.nodes[0]?.name).toBe('a2')
    expect(readIndexTree(null, null, []).nodes).toEqual([])
  })
  it('opens a loop of parents at its smallest id, the same in any block order', () => {
    const parents = { [A]: C, [B]: A, [C]: B, [D]: B }
    const expected = ['a1', 'a1/a2', 'a1/a2/a3', 'a1/a2/a4']
    expect(
      outline(
        readIndexTree([block(A), block(B), block(C), block(D)], parents, [])
          .nodes,
      ),
    ).toEqual(expected)
    expect(
      outline(
        readIndexTree([block(D), block(C), block(B), block(A)], parents, [])
          .nodes,
      ),
    ).toEqual(['a1', 'a1/a2', 'a1/a2/a4', 'a1/a2/a3'])
    expect(outline(readIndexTree([block(A)], { [A]: A }, []).nodes)).toEqual([
      'a1',
    ])
  })
  it('keeps each page id of the page order once, at its first place', () => {
    const first = documentId('0190a000-0000-7000-8000-000000000411')
    const second = documentId('0190a000-0000-7000-8000-000000000412')
    const tree = readIndexTree([], {}, [second, 'nope', first, second, 4])
    expect(tree.pageOrder).toEqual([second, first])
  })
  it('finds a folder by name directly inside the Workspace folder regardless of leading emoji', () => {
    const root = {
      id: D,
      type: 'folder',
      name: '🏠 Workspace',
      filter: { folder: WORKSPACE_FOLDER_KEY },
    }
    const tree = readIndexTree(
      [
        block(A, 'Top'),
        root,
        block(B, '🚀 Projects'),
        block(C, '🌐 Resources'),
      ],
      { [D]: A, [B]: D, [C]: B },
      [],
    )
    expect(workspaceChildKey(tree, 'Projects')).toBe(
      `${WORKSPACE_FOLDER_KEY}/${B}`,
    )
    expect(workspaceChildKey(tree, '🚀 Projects')).toBe(
      `${WORKSPACE_FOLDER_KEY}/${B}`,
    )
    expect(workspaceChildKey(tree, 'Resources')).toBeNull()
    expect(workspaceChildKey(tree, 'Top')).toBeNull()
    expect(
      workspaceChildKey(
        readIndexTree([block(B, '🚀 Projects')], {}, []),
        'Projects',
      ),
    ).toBeNull()
  })

  it('finds the path of a folder', () => {
    const tree = readIndexTree(
      [block(A), block(B), block(C), block(D)],
      { [B]: A, [C]: B },
      [],
    )
    expect(pathOfFolder(tree.nodes, C)).toBe('0.0.0')
    expect(pathOfFolder(tree.nodes, D)).toBe('1')
    expect(pathOfFolder(tree.nodes, 'missing')).toBeNull()
  })
  it('changes the structure key for ids, nesting, and page order, not for names', () => {
    const page = documentId('0190a000-0000-7000-8000-000000000411')
    const other = documentId('0190a000-0000-7000-8000-000000000412')
    const base = readIndexTree([block(A), block(B)], {}, [page, other])
    const key = treeStructureKey(base)
    expect(
      treeStructureKey(
        readIndexTree([block(A, '🧪 New'), block(B)], {}, [page, other]),
      ),
    ).toBe(key)
    expect(
      treeStructureKey(
        readIndexTree([block(A), block(B)], { [B]: A }, [page, other]),
      ),
    ).not.toBe(key)
    expect(
      treeStructureKey(readIndexTree([block(B), block(A)], {}, [page, other])),
    ).not.toBe(key)
    expect(
      treeStructureKey(readIndexTree([block(A), block(B)], {}, [other, page])),
    ).not.toBe(key)
    const sameKeyOtherId = readIndexTree(
      [{ ...block(C), filter: block(A).filter }, block(B)],
      {},
      [page, other],
    )
    expect(treeStructureKey(sameKeyOtherId)).not.toBe(key)
    expect(treeStructureKey(base.nodes)).toBe(
      treeStructureKey({ nodes: base.nodes, pageOrder: [] }),
    )
  })
})

describe('placing pages in the page order', () => {
  const p = (index: number) =>
    documentId(`0190a000-0000-7000-8000-00000000041${index}`)
  it('places a page dropped among listed pages before the next listed one', () => {
    const pages = [p(1), p(2), p(3), p(4)]
    const order = [p(9), p(1), p(8), p(2)]
    expect(pageOrderPlacement(pages, order, [p(2)], p(1), false)).toEqual({
      ids: [p(2)],
      before: p(1),
    })
    expect(pageOrderPlacement(pages, order, [p(4)], p(1), true)).toEqual({
      ids: [p(4)],
      before: p(2),
    })
    expect(pageOrderPlacement(pages, order, [p(1)], p(2), true)).toEqual({
      ids: [p(1)],
      before: null,
    })
    expect(pageOrderPlacement(pages, order, [p(4)], p(3), false)).toEqual({
      ids: [p(4)],
      before: null,
    })
  })
  it('lists the pages shown above a drop among unlisted pages, then the moved ones', () => {
    const pages = [p(1), p(2), p(3), p(4), p(5)]
    const order = [p(1)]
    expect(pageOrderPlacement(pages, order, [p(2)], p(4), true)).toEqual({
      ids: [p(3), p(4), p(2)],
      before: null,
    })
    expect(pageOrderPlacement(pages, order, [p(5), p(2)], p(4), false)).toEqual(
      {
        ids: [p(3), p(2), p(5)],
        before: null,
      },
    )
  })
  it('places a page from another folder, and nothing for a drop on itself', () => {
    const pages = [p(1), p(2)]
    expect(pageOrderPlacement(pages, [], [p(7)], p(1), false)).toEqual({
      ids: [p(7)],
      before: null,
    })
    expect(
      pageOrderPlacement(pages, [p(1), p(2)], [p(7)], p(2), false),
    ).toEqual({
      ids: [p(7)],
      before: p(2),
    })
    expect(pageOrderPlacement(pages, [], [p(1)], p(1), true)).toBeNull()
    expect(pageOrderPlacement(pages, [], [], p(1), true)).toBeNull()
    expect(pageOrderPlacement(pages, [], [p(1)], p(9), true)).toBeNull()
  })
})

describe('dynamic collections in the workspace index', () => {
  it('parses collection blocks alongside folders, lifts children of collections to top level, and tracks rule changes in treeStructureKey', () => {
    const folderA = newFolderBlock({}, '🏠 Workspace')
    const colValid = newCollectionBlock('✨ Active Work', {
      match: 'all',
      rules: [{ property: 'Status', operator: 'equals', value: 'Active' }],
    })
    const nestedUnderCollection = newFolderBlock(folderA.filter, 'Escaped')
    const malformedCollection = {
      id: 'bad-col',
      type: 'collection',
      name: 'Broken',
      collectionFilter: { match: 'invalid', rules: [] },
    }

    const tree = readIndexTree(
      [folderA, colValid, nestedUnderCollection, malformedCollection],
      {
        [colValid.id]: folderA.id,
        [nestedUnderCollection.id]: colValid.id,
      },
      [],
    )

    expect(tree.nodes.map((n) => n.id)).toEqual([
      folderA.id,
      nestedUnderCollection.id,
    ])
    expect(tree.nodes[0].children?.map((n) => [n.id, n.kind])).toEqual([
      [colValid.id, 'collection'],
    ])
    expect(tree.nodes[0].children?.[0].children).toEqual([])

    const renamed = readIndexTree(
      [folderA, { ...colValid, name: '✨ Renamed' }, nestedUnderCollection],
      { [colValid.id]: folderA.id, [nestedUnderCollection.id]: colValid.id },
      [],
    )
    expect(treeStructureKey(renamed)).toBe(treeStructureKey(tree))

    const rulesEdited = readIndexTree(
      [
        folderA,
        {
          ...colValid,
          collectionFilter: {
            match: 'any',
            rules: [{ property: 'Status', operator: 'equals', value: 'Done' }],
          },
        },
        nestedUnderCollection,
      ],
      { [colValid.id]: folderA.id, [nestedUnderCollection.id]: colValid.id },
      [],
    )
    expect(treeStructureKey(rulesEdited)).not.toBe(treeStructureKey(tree))
  })
})
