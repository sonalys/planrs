import { describe, expect, it } from 'vitest'
import {
  createDocumentAccessControl,
  documentMeta,
  filterReadableDocuments,
} from '@/lib/api/documentAccess'
import {
  buildSidebarRows,
  resolveFolderTree,
  flattenFolders,
  type ResolvedFolder,
} from './folders'
import {
  documentId,
  folderKey,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { IndexNode } from './indexTree'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { initWasm } from '@/lib/api/wasm'

const MEMBER = userId('0190a000-0000-7000-8000-000000000401')
const ADMIN = userId('0190a000-0000-7000-8000-000000000405')
const PUBLIC_PAGE = documentId('0190a000-0000-7000-8000-000000000402')
const HIDDEN_PAGE = documentId('0190a000-0000-7000-8000-000000000403')
const NESTED_PAGE = documentId('0190a000-0000-7000-8000-000000000404')

const ROOT_FOLDER = WORKSPACE_FOLDER_KEY
const PUBLIC_FOLDER = `${ROOT_FOLDER}/0190a000-0000-7000-8000-000000000006`
const PUBLIC_ARCHIVE_FOLDER = `${PUBLIC_FOLDER}/0190a000-0000-7000-8000-00000000000a`
const RESTRICTED_FOLDER = `${ROOT_FOLDER}/0190a000-0000-7000-8000-000000000007`
const RESTRICTED_CHILD_FOLDER = `${RESTRICTED_FOLDER}/0190a000-0000-7000-8000-000000000008`

function page(
  id: ReturnType<typeof documentId>,
  title: string,
  folder: string,
): DocumentSummary {
  return {
    id,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
    deleted_at: null,
    properties: {
      content_type: 'page',
      folder,
      title,
    },
  }
}

const RELATIONS: AccessRelation[] = [
  {
    subject_id: MEMBER,
    object_type: 'folder',
    object_id: folderKey(PUBLIC_FOLDER),
    relation: 'editor',
  },
]

const blockIdOf = (key: string) => key.slice(key.lastIndexOf('/') + 1)

const TREE: IndexNode[] = [
  {
    id: ROOT_FOLDER,
    name: '🏠 Workspace',
    filter: { folder: ROOT_FOLDER },
    children: [
      {
        id: blockIdOf(PUBLIC_FOLDER),
        name: '🌐 Public',
        filter: { folder: PUBLIC_FOLDER },
        children: [],
      },
      {
        id: blockIdOf(RESTRICTED_FOLDER),
        name: '🔒 Restricted',
        filter: { folder: RESTRICTED_FOLDER },
        children: [
          {
            id: blockIdOf(RESTRICTED_CHILD_FOLDER),
            name: 'Restricted child',
            filter: { folder: RESTRICTED_CHILD_FOLDER },
            children: [],
          },
        ],
      },
    ],
  },
]

describe('resolved folder tree visibility', () => {
  it('uses manual page order before recency and appends unlisted pages', () => {
    const first = documentId('0190a000-0000-7000-8000-000000000411')
    const second = documentId('0190a000-0000-7000-8000-000000000412')
    const third = documentId('0190a000-0000-7000-8000-000000000413')
    const tree: IndexNode[] = [
      {
        id: ROOT_FOLDER,
        name: 'Workspace',
        filter: { folder: ROOT_FOLDER },
        children: [],
      },
    ]
    const pages = [
      {
        ...page(first, 'First', ROOT_FOLDER),
        updated_at: '2026-01-03T00:00:00Z',
      },
      {
        ...page(second, 'Second', ROOT_FOLDER),
        updated_at: '2026-01-02T00:00:00Z',
      },
      {
        ...page(third, 'Third', ROOT_FOLDER),
        updated_at: '2026-01-01T00:00:00Z',
      },
    ]
    const { folders } = resolveFolderTree(tree, pages, [second, first])
    expect(folders[0]?.pages.map((entry) => entry.id)).toEqual([
      second,
      first,
      third,
    ])
    expect(
      resolveFolderTree(tree, pages).folders[0]?.pages.map((entry) => entry.id),
    ).toEqual([first, second, third])
  })
  it('ranks each folder pages by the one page order, then by recency', () => {
    const ids = [1, 2, 3, 4, 5].map((index) =>
      documentId(`0190a000-0000-7000-8000-00000000041${index}`),
    )
    const stale = documentId('0190a000-0000-7000-8000-000000000419')
    const tree: IndexNode[] = [
      {
        id: ROOT_FOLDER,
        name: 'Workspace',
        filter: { folder: ROOT_FOLDER },
        children: [
          {
            id: blockIdOf(PUBLIC_FOLDER),
            name: 'Public',
            filter: { folder: PUBLIC_FOLDER },
            children: [],
          },
        ],
      },
    ]
    const at = (day: number) => `2026-01-0${day}T00:00:00Z`
    const pages = [
      { ...page(ids[0], 'One', ROOT_FOLDER), updated_at: at(5) },
      { ...page(ids[1], 'Two', ROOT_FOLDER), updated_at: at(1) },
      { ...page(ids[2], 'Three', ROOT_FOLDER), updated_at: at(3) },
      { ...page(ids[3], 'Four', PUBLIC_FOLDER), updated_at: at(1) },
      { ...page(ids[4], 'Five', PUBLIC_FOLDER), updated_at: at(2) },
    ]
    const pageOrder = [ids[3], stale, ids[1], ids[0], ids[1]]
    const { folders } = resolveFolderTree(tree, pages, pageOrder)
    expect(folders[0]?.pages.map((entry) => entry.id)).toEqual([
      ids[1],
      ids[0],
      ids[2],
    ])
    expect(folders[0]?.children[0]?.pages.map((entry) => entry.id)).toEqual([
      ids[3],
      ids[4],
    ])
  })
  it('names each resolved folder by its block id beside its path', () => {
    const tree: IndexNode[] = [
      {
        id: ROOT_FOLDER,
        name: 'Workspace',
        filter: { folder: ROOT_FOLDER },
        children: [
          {
            id: 'child-block',
            name: 'Public',
            filter: { folder: PUBLIC_FOLDER },
          },
        ],
      },
    ]
    const { folders } = resolveFolderTree(tree, [], [])
    expect(folders[0]).toMatchObject({ id: '0', blockId: ROOT_FOLDER })
    expect(folders[0]?.children[0]).toMatchObject({
      id: '0.0',
      blockId: 'child-block',
    })
    expect(resolveFolderTree(TREE, []).folders[0]?.children[1]).toMatchObject({
      id: '0.1',
      blockId: blockIdOf(RESTRICTED_FOLDER),
    })
  })

  it('shows only documents the session may read', async () => {
    await initWasm()
    const workspacePages = [
      page(PUBLIC_PAGE, 'Public page', PUBLIC_FOLDER),
      page(HIDDEN_PAGE, 'Hidden page', RESTRICTED_FOLDER),
      page(NESTED_PAGE, 'Nested hidden page', RESTRICTED_CHILD_FOLDER),
    ]
    const control = createDocumentAccessControl(
      ['member'],
      RELATIONS,
      workspacePages.map((entry) => documentMeta(entry.id, entry.properties)),
    )
    const readable = filterReadableDocuments(workspacePages, {
      groups: ['member'],
      relations: RELATIONS,
      isGuest: false,
      control,
    })
    expect(readable.map((entry) => entry.id)).toEqual([PUBLIC_PAGE])

    const { folders, folderMap, resolvedPageIds } = resolveFolderTree(
      TREE,
      readable,
    )
    expect(resolvedPageIds).toEqual([PUBLIC_PAGE])
    expect(folderMap[PUBLIC_PAGE]).toBe('0.0')
    expect(folderMap[HIDDEN_PAGE]).toBeUndefined()
    expect(folderMap[NESTED_PAGE]).toBeUndefined()

    const publicFolder = flattenFolders(folders).find(
      (folder) => folder.filter.folder === PUBLIC_FOLDER,
    )
    expect(publicFolder?.pages.map((entry) => entry.properties.title)).toEqual([
      'Public page',
    ])
    const restrictedFolders = flattenFolders(folders).filter((folder) =>
      folder.filter.folder?.startsWith(RESTRICTED_FOLDER),
    )
    expect(restrictedFolders).toHaveLength(2)
    expect(restrictedFolders.flatMap((folder) => folder.pages)).toEqual([])
  })

  it('shows a direct grant even without folder access', async () => {
    await initWasm()
    const workspacePages = [
      page(PUBLIC_PAGE, 'Public page', PUBLIC_FOLDER),
      page(HIDDEN_PAGE, 'Hidden page', RESTRICTED_FOLDER),
    ]
    const relations: AccessRelation[] = [
      {
        subject_id: ADMIN,
        object_type: 'document',
        object_id: HIDDEN_PAGE,
        relation: 'owner',
      },
    ]
    const control = createDocumentAccessControl(
      ['admin'],
      relations,
      workspacePages.map((entry) => documentMeta(entry.id, entry.properties)),
    )
    const readable = filterReadableDocuments(workspacePages, {
      groups: ['admin'],
      relations,
      isGuest: false,
      control,
    })
    expect(readable.map((entry) => entry.id)).toEqual([HIDDEN_PAGE])
  })

  it('shows no documents to guests without relations', async () => {
    const workspacePages = [page(PUBLIC_PAGE, 'Public page', PUBLIC_FOLDER)]
    const readable = filterReadableDocuments(workspacePages, {
      groups: null,
      relations: [],
      isGuest: true,
      control: null,
    })
    expect(readable).toEqual([])
    expect(resolveFolderTree(TREE, readable).resolvedPageIds).toEqual([])
  })

  it('lists only standalone pages in a synthetic public folder', () => {
    const tree: IndexNode[] = [
      {
        id: 'shared-pages',
        name: '🌐 Shared pages',
        filter: {},
        children: [],
      },
    ]
    const parent = page(PUBLIC_PAGE, 'Shared page', '')
    const item = {
      ...page(HIDDEN_PAGE, 'Checklist item', ''),
      properties: {
        ...page(HIDDEN_PAGE, 'Checklist item', '').properties,
        parent: PUBLIC_PAGE,
      },
    }
    const tableRow = {
      ...page(NESTED_PAGE, 'Table row', ''),
      properties: {
        ...page(NESTED_PAGE, 'Table row', '').properties,
        parent: PUBLIC_PAGE,
        source: 'table-block',
      },
    }
    const { folders } = resolveFolderTree(tree, [parent, item, tableRow])
    expect(folders[0]?.pages.map((entry) => entry.id)).toEqual([PUBLIC_PAGE])
  })
  it('never grants write to public link visitors', async () => {
    await initWasm()
    const relations: AccessRelation[] = [
      {
        subject_id: '*',
        object_type: 'document',
        object_id: PUBLIC_PAGE,
        relation: 'editor',
      },
      {
        subject_id: '*',
        object_type: 'folder',
        object_id: folderKey(PUBLIC_FOLDER),
        relation: 'editor',
      },
    ]
    const meta = documentMeta(
      PUBLIC_PAGE,
      page(PUBLIC_PAGE, 'Public page', PUBLIC_FOLDER).properties,
    )
    const control = createDocumentAccessControl(null, relations, [meta])
    expect(control).not.toBeNull()
    expect(control?.canReadDocument(JSON.stringify(meta))).toBe(true)
    expect(control?.canWriteDocument(JSON.stringify(meta))).toBe(false)
    expect(control?.canWriteDocumentById(PUBLIC_PAGE)).toBe(false)
    expect(control?.canWriteFolder(PUBLIC_FOLDER)).toBe(false)
    expect(control?.canCreateFolder(PUBLIC_FOLDER)).toBe(false)
  })

  it('allows folder editors to create pages in that folder and below', async () => {
    await initWasm()
    const control = createDocumentAccessControl(['member'], RELATIONS, [])
    expect(control).not.toBeNull()
    expect(control?.canCreateFolder(PUBLIC_FOLDER)).toBe(true)
    expect(control?.canCreateFolder(PUBLIC_ARCHIVE_FOLDER)).toBe(true)
    expect(control?.canCreateFolder(ROOT_FOLDER)).toBe(false)
    expect(control?.canCreateFolder(RESTRICTED_FOLDER)).toBe(false)

    const rootEditor = createDocumentAccessControl(
      ['member'],
      [
        {
          subject_id: MEMBER,
          object_type: 'folder',
          object_id: folderKey(ROOT_FOLDER),
          relation: 'editor',
        },
      ],
      [],
    )
    expect(rootEditor?.canCreateFolder(ROOT_FOLDER)).toBe(true)
    expect(rootEditor?.canCreateFolder(RESTRICTED_CHILD_FOLDER)).toBe(true)
  })

  it('never grants creation to viewers', async () => {
    await initWasm()
    const control = createDocumentAccessControl(
      ['member'],
      [
        {
          subject_id: MEMBER,
          object_type: 'folder',
          object_id: folderKey(ROOT_FOLDER),
          relation: 'viewer',
        },
      ],
      [],
    )
    expect(control?.canCreateFolder(ROOT_FOLDER)).toBe(false)
    expect(control?.canCreateFolder(PUBLIC_FOLDER)).toBe(false)
  })
})

describe('sidebar folder operations', () => {
  it.todo(
    'creates a sub-folder and derives a unique filter key from the parent',
  )
  it.todo('renames a folder inline and on double-click, cancelling on blur')
  it.todo('changes a folder icon from its context menu')
  it.todo(
    'drags a page onto a folder and clears filter keys that no longer apply',
  )
  it.todo('drags a folder onto another folder and nests its subtree and pages')
  it.todo('drops a folder on the Pages header to move it to the top level')
  it.todo(
    'moves a multi-selection together and treats a folder drop into its descendant as a no-op',
  )
  it.todo(
    'deletes a folder subtree, trashing pages that match no folder filter',
  )
  it.todo('hides Delete folder for the last root folder')
  it.todo(
    'writes folder changes through the index tree so other tabs update live',
  )
})

describe('sidebar selection and bulk actions', () => {
  it.todo(
    'toggles with Ctrl/Cmd+click, selects a range with Shift+click, and selects all with Ctrl/Cmd+A',
  )
  it.todo(
    'keeps Ctrl/Cmd+A inside the sidebar tree instead of selecting the page body',
  )
  it.todo(
    'moves selected pages to Trash, deletes selected folders, duplicates the selection, or clears it',
  )
  it.todo(
    'duplicates a folder subtree and pages into a sibling with a new filter key',
  )
  it.todo(
    'drags multiple selected items together onto a folder or the Pages header',
  )
  it.todo(
    'uses an in-app confirmation dialog instead of the native browser prompt',
  )
})

describe('sidebar search and trash', () => {
  it.todo(
    'filters the page tree fuzzily by page title and folder name as you type',
  )
  it.todo(
    'keeps parent folders visible and only considers pages the session can read',
  )
  it.todo('searches the local tree, cache, and auth model so it works offline')
  it.todo(
    'groups trashed pages by folder, shows the deletion time, and offers one-click restore',
  )
  it.todo('opens trashed pages read-only from the trash panel')
  it.todo('permanently purges trashed pages 30 days after deletion')
})

describe('workspace shell', () => {
  it.todo(
    'resizes the desktop sidebar between 200 and 520 px and restores the stored width',
  )
  it.todo('resets the sidebar width to 260 px on double-click or Home')
  it.todo('turns the sidebar into an off-canvas drawer below 860 px')
  it.todo('restores the last route from localStorage and moves through history')
  it.todo('restores a focused page section and places the caret at its end')
  it.todo('copies a page link from the clip button')
})

describe('collapsible sidebar folders', () => {
  const childPage = page(PUBLIC_PAGE, 'Public page', PUBLIC_FOLDER)
  const rootPage = page(NESTED_PAGE, 'Root page', ROOT_FOLDER)
  const child: ResolvedFolder = {
    id: '0.0',
    blockId: blockIdOf(PUBLIC_FOLDER),
    name: 'Public',
    depth: 1,
    filter: { folder: PUBLIC_FOLDER },
    pages: [childPage],
    children: [],
  }
  const root: ResolvedFolder = {
    id: '0',
    blockId: ROOT_FOLDER,
    name: 'Workspace',
    depth: 0,
    filter: { folder: ROOT_FOLDER },
    pages: [rootPage],
    children: [child],
  }
  const labels = (rows: ReturnType<typeof buildSidebarRows>) =>
    rows.map((row) =>
      row.kind === 'folder'
        ? `folder:${row.folder.name}`
        : row.kind === 'page'
          ? `page:${row.page.properties?.title}`
          : `new:${row.parentId}`,
    )

  it('shows every folder and page when nothing is collapsed', () => {
    expect(labels(buildSidebarRows([root], null))).toEqual([
      'folder:Workspace',
      'page:Root page',
      'folder:Public',
      'page:Public page',
    ])
  })

  it('hides the pages and child folders of a collapsed folder', () => {
    expect(
      labels(buildSidebarRows([root], null, true, new Set(['0']))),
    ).toEqual(['folder:Workspace'])
  })

  it('collapses a nested folder without hiding its siblings', () => {
    expect(
      labels(buildSidebarRows([root], null, true, new Set(['0.0']))),
    ).toEqual(['folder:Workspace', 'page:Root page', 'folder:Public'])
  })

  it('keeps an inline new-folder form visible inside a collapsed folder', () => {
    expect(labels(buildSidebarRows([root], '0', true, new Set(['0'])))).toEqual(
      ['folder:Workspace', 'new:0'],
    )
  })

  it('flags hidden rows so the sidebar can animate them closed', () => {
    const rows = buildSidebarRows([root], null, true, new Set(['0']), true)
    expect(
      rows.map((row) => `${row.kind}:${row.hidden ? 'hidden' : 'shown'}`),
    ).toEqual(['folder:shown', 'page:hidden', 'folder:hidden', 'page:hidden'])
  })

  it('resolves collections dynamically without claiming folder ownership and emits unique composite sidebar keys', () => {
    const page1: DocumentSummary = {
      id: documentId('0190a000-0000-7000-8000-000000000801'),
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-10T00:00:00Z',
      deleted_at: null,
      properties: {
        content_type: 'page',
        folder: '0190a000-0000-7000-8000-000000000000',
        title: 'Sprint Plan',
        Status: 'Active',
      },
    }
    const page2: DocumentSummary = {
      id: documentId('0190a000-0000-7000-8000-000000000802'),
      created_at: '2026-12-02T00:00:00Z',
      updated_at: '2026-12-09T00:00:00Z',
      deleted_at: null,
      properties: {
        content_type: 'page',
        folder: '0190a000-0000-7000-8000-000000000000',
        title: 'Done Spec',
        Status: 'Archived',
      },
    }

    const { folders, folderMap, resolvedPageIds } = resolveFolderTree(
      [
        {
          id: 'col-1',
          kind: 'collection',
          name: '✨ Active',
          filter: {},
          collectionFilter: {
            match: 'all',
            rules: [
              { property: 'Status', operator: 'equals', value: 'Active' },
            ],
          },
          children: [],
        },
        {
          id: 'folder-1',
          name: '🏠 Workspace',
          filter: { folder: '0190a000-0000-7000-8000-000000000000' },
          children: [],
        },
      ],
      [page1, page2],
    )

    expect(folders[0].kind).toBe('collection')
    expect(folders[0].pages.map((p) => p.id)).toEqual([page1.id])
    expect(folders[1].pages.map((p) => p.id)).toEqual([page1.id, page2.id])
    expect(folderMap[page1.id]).toBe('1')
    expect(resolvedPageIds).toEqual([page1.id, page2.id])

    const rows = buildSidebarRows(folders, null)
    const ids = rows.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
    const collectionPageRow = rows.find(
      (r) => r.kind === 'page' && r.fromCollection,
    )
    expect(collectionPageRow).toMatchObject({
      kind: 'page',
      id: `collection:col-1:${page1.id}`,
      fromCollection: true,
    })
  })
})
