import { describe, expect, it } from 'vitest'
import {
  createDocumentAccessControl,
  documentMeta,
  filterReadableDocuments,
} from '@/lib/api/documentAccess'
import {
  activeGuideDepthOf,
  buildSidebarRows,
  buildTreeBackdropGradient,
  collapsedIdsForCollapseAll,
  collapsedIdsForExpandNextLevel,
  findCollectionByBlockId,
  findFolderById,
  findNodeByBlockId,
  firstFolderWithFilter,
  firstPageInTree,
  flattenFolders,
  folderRouteKey,
  folderShareChain,
  resolveFolderTree,
  SIDEBAR_ENTRY_LIMIT,
  topLevelFolderIds,
  type ResolvedFolder,
} from './folders'
import { buildSearchableFolders, rankSearchItems } from './globalSearch'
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

describe('folder tree navigation, filtering, and offline search helpers', () => {
  const docRoot = page(NESTED_PAGE, 'Root Roadmap', ROOT_FOLDER)
  const docPub = page(PUBLIC_PAGE, 'Public Handbook', PUBLIC_FOLDER)
  const docArch = page(
    documentId('0190a000-0000-7000-8000-000000000499'),
    'Archived Notes',
    PUBLIC_ARCHIVE_FOLDER,
  )

  const tree: IndexNode[] = [
    {
      id: ROOT_FOLDER,
      name: '🏠 Workspace',
      filter: { folder: ROOT_FOLDER },
      children: [
        {
          id: blockIdOf(PUBLIC_FOLDER),
          name: '🌐 Public Docs',
          filter: { folder: PUBLIC_FOLDER },
          children: [
            {
              id: blockIdOf(PUBLIC_ARCHIVE_FOLDER),
              name: 'Archive',
              filter: { folder: PUBLIC_ARCHIVE_FOLDER },
              children: [],
            },
          ],
        },
        {
          id: 'active-col',
          kind: 'collection',
          name: '✨ Active',
          filter: {},
          collectionFilter: {
            match: 'all',
            rules: [{ property: 'title', operator: 'is_not_empty' }],
          },
          children: [],
        },
      ],
    },
  ]

  it('locates folders and collections by id and blockId, and resolves route keys and first page', () => {
    const { folders } = resolveFolderTree(tree, [docRoot, docPub, docArch])
    expect(findFolderById(folders, '0.0.0')?.name).toBe('Archive')
    expect(findFolderById(folders, 'missing')).toBeNull()
    expect(findNodeByBlockId(folders, blockIdOf(PUBLIC_FOLDER))?.name).toBe(
      '🌐 Public Docs',
    )
    expect(findCollectionByBlockId(folders, 'active-col')?.name).toBe(
      '✨ Active',
    )
    expect(
      findCollectionByBlockId(folders, blockIdOf(PUBLIC_FOLDER)),
    ).toBeNull()
    expect(firstFolderWithFilter(folders)?.id).toBe('0')
    expect(flattenFolders(folders).map((folder) => folder.id)).toEqual([
      '0',
      '0.0',
      '0.0.0',
      '0.1',
    ])
    expect(folderRouteKey(findFolderById(folders, '0.0'))).toBe(
      folderKey(PUBLIC_FOLDER),
    )
    expect(folderRouteKey(findFolderById(folders, '0.1'))).toBeNull()
    expect(firstPageInTree(folders)?.id).toBe(docRoot.id)
    expect(firstPageInTree([])).toBeNull()
  })

  it('derives share inheritance chains and top-level selections', () => {
    expect(folderShareChain(PUBLIC_ARCHIVE_FOLDER, true)).toEqual([
      folderKey(PUBLIC_ARCHIVE_FOLDER),
      folderKey(PUBLIC_FOLDER),
      folderKey(ROOT_FOLDER),
    ])
    expect(folderShareChain(PUBLIC_ARCHIVE_FOLDER, false)).toEqual([
      folderKey(PUBLIC_FOLDER),
      folderKey(ROOT_FOLDER),
    ])
    expect(topLevelFolderIds(['0.0', '0.0.0', '0.1', '0.0', '0.1.2'])).toEqual([
      '0.0',
      '0.1',
    ])
  })

  it('fuzzily searches resolved folders and collections offline using local tree state', () => {
    const { folders } = resolveFolderTree(tree, [docRoot, docPub, docArch])
    const catalog = buildSearchableFolders(folders)
    const archiveHits = rankSearchItems(catalog, 'archv')
    expect(archiveHits[0]?.title).toBe('Archive')
    expect(archiveHits[0]?.subtitle).toBe('🏠 Workspace / 🌐 Public Docs')

    const collectionHits = rankSearchItems(catalog, 'activ')
    expect(collectionHits[0]?.kind).toBe('collection')
    expect(collectionHits[0]?.badge).toBe('Collection')
  })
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
          : row.kind === 'show-more'
            ? `show-more:${row.folder.name}:${row.remaining}`
            : `new:${row.parentId}`,
    )

  it('shows every folder and page when nothing is collapsed', () => {
    expect(labels(buildSidebarRows([root], null))).toEqual([
      'folder:Workspace',
      'folder:Public',
      'page:Public page',
      'page:Root page',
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
    ).toEqual(['folder:Workspace', 'folder:Public', 'page:Root page'])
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
    ).toEqual(['folder:shown', 'folder:hidden', 'page:hidden', 'page:hidden'])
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

  it('sorts workspace sidebar rows by manual, type, name, and activity without mutating remembered manual order', () => {
    const docZ = documentId('0190a000-0000-7000-8000-000000000901')
    const docA = documentId('0190a000-0000-7000-8000-000000000902')
    const docSub = documentId('0190a000-0000-7000-8000-000000000903')
    const pages: DocumentSummary[] = [
      {
        id: docZ,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-05T00:00:00Z',
        deleted_at: null,
        properties: {
          content_type: 'page',
          folder: '0190a000-0000-7000-8000-000000000000',
          title: '🚀 Zebra notes',
          Status: 'Active',
        },
      },
      {
        id: docA,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        deleted_at: null,
        properties: {
          content_type: 'page',
          folder: '0190a000-0000-7000-8000-000000000000',
          title: '📄 Alpha brief',
          Status: 'Draft',
        },
      },
      {
        id: docSub,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-14T00:00:00Z',
        deleted_at: null,
        properties: {
          content_type: 'page',
          folder: '0190a000-0000-7000-8000-000000000001',
          title: 'Subfolder hot doc',
          Status: 'Draft',
        },
      },
    ]

    const { folders } = resolveFolderTree(
      [
        {
          id: 'ws',
          name: '🏠 Workspace',
          filter: { folder: '0190a000-0000-7000-8000-000000000000' },
          children: [
            {
              id: 'sub-folder',
              name: '📁 Beta folder',
              filter: { folder: '0190a000-0000-7000-8000-000000000001' },
              children: [],
            },
            {
              id: 'sub-col',
              kind: 'collection',
              name: '✨ Active items',
              filter: {},
              collectionFilter: {
                match: 'all',
                rules: [
                  { property: 'Status', operator: 'equals', value: 'Active' },
                ],
              },
              children: [],
            },
          ],
        },
        {
          id: 'root-col',
          kind: 'collection',
          name: '✨ All active',
          filter: {},
          collectionFilter: {
            match: 'all',
            rules: [
              { property: 'Status', operator: 'equals', value: 'Active' },
            ],
          },
          children: [],
        },
      ],
      pages,
      [docZ, docA],
    )

    const labelsOf = (rows: ReturnType<typeof buildSidebarRows>) =>
      rows.map((row) =>
        row.kind === 'folder'
          ? row.folder.blockId
          : row.kind === 'page'
            ? row.id
            : row.id,
      )

    const manualBefore = labelsOf(
      buildSidebarRows(folders, null, true, new Set(), false, null, {
        sortBy: 'manual',
        sortDir: 'asc',
      }),
    )
    expect(manualBefore).toEqual([
      'ws',
      'sub-folder',
      docSub,
      'sub-col',
      `collection:sub-col:${docZ}`,
      docZ,
      docA,
      'root-col',
      `collection:root-col:${docZ}`,
    ])

    const byTypeAsc = labelsOf(
      buildSidebarRows(folders, null, true, new Set(), false, null, {
        sortBy: 'type',
        sortDir: 'asc',
      }),
    )
    expect(byTypeAsc).toEqual([
      'root-col',
      `collection:root-col:${docZ}`,
      'ws',
      'sub-col',
      `collection:sub-col:${docZ}`,
      'sub-folder',
      docSub,
      docA,
      docZ,
    ])

    const byTypeDesc = labelsOf(
      buildSidebarRows(folders, null, true, new Set(), false, null, {
        sortBy: 'type',
        sortDir: 'desc',
      }),
    )
    expect(byTypeDesc).toEqual([
      'ws',
      docA,
      docZ,
      'sub-folder',
      docSub,
      'sub-col',
      `collection:sub-col:${docZ}`,
      'root-col',
      `collection:root-col:${docZ}`,
    ])

    const byNameAsc = labelsOf(
      buildSidebarRows(folders, null, true, new Set(), false, null, {
        sortBy: 'name',
        sortDir: 'asc',
      }),
    )
    expect(byNameAsc).toEqual([
      'root-col',
      `collection:root-col:${docZ}`,
      'ws',
      'sub-col',
      `collection:sub-col:${docZ}`,
      docA,
      'sub-folder',
      docSub,
      docZ,
    ])

    const byActivityDesc = labelsOf(
      buildSidebarRows(folders, null, true, new Set(), false, null, {
        sortBy: 'activity',
        sortDir: 'desc',
      }),
    )
    expect(byActivityDesc).toEqual([
      'ws',
      'sub-folder',
      docSub,
      docA,
      'sub-col',
      `collection:sub-col:${docZ}`,
      docZ,
      'root-col',
      `collection:root-col:${docZ}`,
    ])

    const manualAfter = labelsOf(
      buildSidebarRows(folders, null, true, new Set(), false, null, {
        sortBy: 'manual',
        sortDir: 'asc',
      }),
    )
    expect(manualAfter).toEqual(manualBefore)
  })

  it('caps folders and collections at 10 entries in the sidebar and emits a show-more row', () => {
    const makeDoc = (index: number) =>
      page(
        documentId(
          `0190a000-0000-7000-8000-000000001${String(index).padStart(3, '0')}`,
        ),
        `Doc ${String(index).padStart(2, '0')}`,
        ROOT_FOLDER,
      )

    const tenDocs = Array.from({ length: SIDEBAR_ENTRY_LIMIT }, (_, i) =>
      makeDoc(i + 1),
    )
    const exactFolder: ResolvedFolder = {
      id: '0',
      blockId: 'exact-folder',
      name: 'Exact',
      depth: 0,
      filter: { folder: ROOT_FOLDER },
      pages: tenDocs,
      children: [],
    }
    const exactRows = buildSidebarRows([exactFolder], null)
    expect(exactRows.filter((r) => r.kind === 'page')).toHaveLength(10)
    expect(exactRows.filter((r) => r.kind === 'show-more')).toHaveLength(0)

    const fifteenDocs = Array.from({ length: 15 }, (_, i) => makeDoc(i + 1))
    const largeFolder: ResolvedFolder = {
      id: '0',
      blockId: 'large-folder',
      name: 'Large',
      depth: 0,
      filter: { folder: ROOT_FOLDER },
      pages: fifteenDocs,
      children: [child],
    }
    const manualRows = buildSidebarRows([largeFolder], null)
    const directPages = manualRows.filter(
      (r) => r.kind === 'page' && r.folderId === '0',
    )
    expect(directPages).toHaveLength(10)
    const showMore = manualRows.find((r) => r.kind === 'show-more')
    expect(showMore).toMatchObject({
      kind: 'show-more',
      id: 'show-more:large-folder',
      depth: 1,
      remaining: 5,
    })
    expect(
      manualRows.some((r) => r.kind === 'folder' && r.folder.id === child.id),
    ).toBe(true)

    const largeCollection: ResolvedFolder = {
      id: '1',
      blockId: 'large-collection',
      kind: 'collection',
      name: 'Active',
      depth: 0,
      filter: {},
      collectionFilter: {
        match: 'all',
        rules: [{ property: 'title', operator: 'is_not_empty' }],
      },
      pages: fifteenDocs,
      children: [],
    }
    const colRows = buildSidebarRows(
      [largeCollection],
      null,
      true,
      new Set(['1']),
      true,
    )
    expect(colRows.filter((r) => r.kind === 'page')).toHaveLength(10)
    expect(colRows.find((r) => r.kind === 'show-more')).toMatchObject({
      kind: 'show-more',
      id: 'show-more:large-collection',
      remaining: 5,
      hidden: true,
    })

    const sortedRows = buildSidebarRows(
      [largeFolder],
      null,
      true,
      new Set(),
      false,
      null,
      { sortBy: 'name', sortDir: 'asc' },
    )
    expect(
      sortedRows.filter((r) => r.kind === 'page' && r.folderId === '0'),
    ).toHaveLength(10)
    expect(sortedRows.find((r) => r.kind === 'show-more')).toMatchObject({
      kind: 'show-more',
      remaining: 5,
    })
  })

  it('respects each folder and collection view sort preference for children in manual workspace order', () => {
    const docZ = {
      ...page(
        documentId('0190a000-0000-7000-8000-000000004001'),
        'Zebra',
        ROOT_FOLDER,
      ),
      created_at: '2026-01-03T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    }
    const docA = {
      ...page(
        documentId('0190a000-0000-7000-8000-000000004002'),
        'Alpha',
        ROOT_FOLDER,
      ),
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-03T00:00:00Z',
    }
    const docM = {
      ...page(
        documentId('0190a000-0000-7000-8000-000000004003'),
        'Middle',
        ROOT_FOLDER,
      ),
      created_at: '2026-01-02T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    }

    const folderNode: ResolvedFolder = {
      id: '0',
      blockId: 'folder-view-sort',
      name: 'Docs',
      depth: 0,
      filter: { folder: ROOT_FOLDER },
      pages: [docZ, docA, docM],
      children: [],
    }
    const collectionNode: ResolvedFolder = {
      id: '1',
      blockId: 'collection-view-sort',
      kind: 'collection',
      name: 'All',
      depth: 0,
      filter: {},
      collectionFilter: {
        match: 'all',
        rules: [{ property: 'title', operator: 'is_not_empty' }],
      },
      pages: [docA, docM, docZ],
      children: [],
    }

    const rows = buildSidebarRows(
      [folderNode, collectionNode],
      null,
      true,
      new Set(),
      false,
      null,
      {
        sortBy: 'manual',
        sortDir: 'asc',
        viewSortOf: (node) =>
          node.blockId === 'folder-view-sort'
            ? { sortBy: 'name', sortDir: 'asc' }
            : { sortBy: 'created_at', sortDir: 'desc' },
      },
    )

    expect(
      rows
        .filter((r) => r.kind === 'page' && !r.fromCollection)
        .map((r) => (r.kind === 'page' ? r.page.properties?.title : '')),
    ).toEqual(['Alpha', 'Middle', 'Zebra'])

    expect(
      rows
        .filter((r) => r.kind === 'page' && r.fromCollection)
        .map((r) => (r.kind === 'page' ? r.page.properties?.title : '')),
    ).toEqual(['Zebra', 'Middle', 'Alpha'])

    expect(rows[0].ancestors).toEqual([])
    expect(rows[1].ancestors).toEqual(['folder'])
    expect(rows[4].ancestors).toEqual([])
    expect(rows[5].ancestors).toEqual(['collection'])

    expect(buildTreeBackdropGradient(0)).toBe('')
    expect(buildTreeBackdropGradient(1)).toBe(
      'linear-gradient(var(--tree-guide), var(--tree-guide)) 14px 0 / 1px 100% no-repeat',
    )
    expect(buildTreeBackdropGradient(1, 0)).toBe(
      'linear-gradient(var(--tree-guide-active), var(--tree-guide-active)) 14px 0 / 1px 100% no-repeat',
    )
    const nestedGuides = buildTreeBackdropGradient(2, 0)
    expect(nestedGuides).toContain(
      'linear-gradient(var(--tree-guide-active), var(--tree-guide-active)) 14px 0 / 1px 100% no-repeat',
    )
    expect(nestedGuides).toContain(
      'linear-gradient(var(--tree-guide), var(--tree-guide)) 28px 0 / 1px 100% no-repeat',
    )
    expect(activeGuideDepthOf([['a', 'b'], ['c']], 'a')).toBe(0)
    expect(activeGuideDepthOf([['a', 'b'], ['c']], 'c')).toBe(1)
    expect(activeGuideDepthOf([['a', 'b'], ['c']], 'other')).toBe(-1)
  })

  it('unwraps the workspace root by one level and merges stray top-level siblings inside workspace', () => {
    const rootDoc = page(
      documentId('0190a000-0000-7000-8000-000000005001'),
      'Welcome',
      ROOT_FOLDER,
    )
    const nestedDoc = page(
      documentId('0190a000-0000-7000-8000-000000005002'),
      'Guide',
      PUBLIC_FOLDER,
    )
    const { folders } = resolveFolderTree(
      [
        {
          id: 'ws',
          name: '🏠 Workspace',
          filter: { folder: ROOT_FOLDER },
          children: [
            {
              id: 'res',
              name: '🌐 Resources',
              filter: { folder: PUBLIC_FOLDER },
              children: [],
            },
          ],
        },
        {
          id: 'stray-col',
          kind: 'collection',
          name: '✨ All Pages',
          filter: {},
          collectionFilter: {
            match: 'all',
            rules: [{ property: 'title', operator: 'is_not_empty' }],
          },
          children: [],
        },
      ],
      [rootDoc, nestedDoc],
    )

    const rows = buildSidebarRows(
      folders,
      'root',
      true,
      new Set(['0']),
      false,
      null,
      { sortBy: 'manual', sortDir: 'asc' },
      SIDEBAR_ENTRY_LIMIT,
      true,
    )

    expect(
      rows.some((r) => r.kind === 'folder' && r.folder.blockId === 'ws'),
    ).toBe(false)
    expect(rows[0]).toMatchObject({
      kind: 'new-folder',
      depth: 0,
      parentId: 'root',
      ancestors: [],
    })
    expect(rows[1]).toMatchObject({
      kind: 'folder',
      id: '0.0',
      depth: 0,
      ancestors: [],
    })
    expect(rows[2]).toMatchObject({
      kind: 'page',
      id: nestedDoc.id,
      depth: 1,
      folderId: '0.0',
      ancestors: ['folder'],
    })
    expect(rows[3]).toMatchObject({
      kind: 'folder',
      id: '1',
      depth: 0,
      ancestors: [],
    })
    expect(rows[4]).toMatchObject({
      kind: 'page',
      depth: 1,
      fromCollection: true,
      ancestors: ['collection'],
    })
    expect(rows[6]).toMatchObject({
      kind: 'page',
      id: rootDoc.id,
      depth: 0,
      folderId: '0',
      ancestors: [],
    })

    const byType = buildSidebarRows(
      folders,
      null,
      true,
      new Set(),
      false,
      null,
      { sortBy: 'type', sortDir: 'asc' },
      SIDEBAR_ENTRY_LIMIT,
      true,
    )
    const depthZeroKinds = byType
      .filter((r) => r.depth === 0)
      .map((r) => (r.kind === 'folder' ? r.folder.blockId : r.id))
    expect(depthZeroKinds).toEqual(['stray-col', 'res', rootDoc.id])
  })

  it('collapses all expandable folders and expands one depth level at a time', () => {
    const d0 = page(
      documentId('0190a000-0000-7000-8000-000000006001'),
      'Doc 0',
      PUBLIC_FOLDER,
    )
    const d1 = page(
      documentId('0190a000-0000-7000-8000-000000006002'),
      'Doc 1',
      PUBLIC_ARCHIVE_FOLDER,
    )
    const d2 = page(
      documentId('0190a000-0000-7000-8000-000000006003'),
      'Doc 2',
      RESTRICTED_CHILD_FOLDER,
    )
    const { folders } = resolveFolderTree(
      [
        {
          id: 'ws',
          name: '🏠 Workspace',
          filter: { folder: ROOT_FOLDER },
          children: [
            {
              id: 'lvl0-a',
              name: 'Projects',
              filter: { folder: PUBLIC_FOLDER },
              children: [
                {
                  id: 'lvl1-a',
                  name: 'Backend',
                  filter: { folder: PUBLIC_ARCHIVE_FOLDER },
                  children: [
                    {
                      id: 'lvl2-a',
                      name: 'API',
                      filter: { folder: RESTRICTED_CHILD_FOLDER },
                      children: [],
                    },
                  ],
                },
              ],
            },
            {
              id: 'lvl0-empty',
              name: 'Empty',
              filter: { folder: RESTRICTED_FOLDER },
              children: [],
            },
          ],
        },
        {
          id: 'stray-col',
          kind: 'collection',
          name: 'All',
          filter: {},
          collectionFilter: {
            match: 'all',
            rules: [{ property: 'title', operator: 'is_not_empty' }],
          },
          children: [],
        },
      ],
      [d0, d1, d2],
    )

    const allCollapsed = collapsedIdsForCollapseAll(folders, true)
    expect(allCollapsed).toEqual(['0.0', '0.0.0', '0.0.0.0', '1'])

    const afterLevel1 = collapsedIdsForExpandNextLevel(
      folders,
      allCollapsed,
      true,
    )
    expect(afterLevel1).toEqual(['0.0.0', '0.0.0.0'])

    const afterLevel2 = collapsedIdsForExpandNextLevel(
      folders,
      afterLevel1,
      true,
    )
    expect(afterLevel2).toEqual(['0.0.0.0'])

    const afterLevel3 = collapsedIdsForExpandNextLevel(
      folders,
      afterLevel2,
      true,
    )
    expect(afterLevel3).toEqual([])
  })

  it('compacts single-child folder chains into one row and un-compacts while renaming or creating inside them', () => {
    const screenshot = page(
      documentId('0190a000-0000-7000-8000-000000007001'),
      'hero.png',
      PUBLIC_ARCHIVE_FOLDER,
    )
    const { folders } = resolveFolderTree(
      [
        {
          id: 'ws',
          name: 'planrs',
          filter: { folder: ROOT_FOLDER },
          children: [
            {
              id: 'docs',
              name: 'docs',
              filter: { folder: PUBLIC_FOLDER },
              children: [
                {
                  id: 'screenshots',
                  name: 'screenshots',
                  filter: { folder: PUBLIC_ARCHIVE_FOLDER },
                  children: [],
                },
              ],
            },
          ],
        },
      ],
      [screenshot],
    )

    const compacted = buildSidebarRows(
      folders,
      null,
      true,
      new Set(),
      false,
      null,
      { sortBy: 'manual', sortDir: 'asc' },
      SIDEBAR_ENTRY_LIMIT,
      true,
    )
    expect(compacted).toHaveLength(2)
    expect(compacted[0]).toMatchObject({
      kind: 'folder',
      id: '0.0.0',
      depth: 0,
    })
    expect(
      compacted[0].kind === 'folder'
        ? compacted[0].compactFolders?.map((f) => f.name)
        : [],
    ).toEqual(['docs', 'screenshots'])
    expect(compacted[1]).toMatchObject({
      kind: 'page',
      id: screenshot.id,
      depth: 1,
      folderId: '0.0.0',
      ancestorScopes: [['0.0', '0.0.0']],
    })

    const allCollapsed = collapsedIdsForCollapseAll(folders, true)
    expect(allCollapsed).toEqual(['0.0.0'])
    expect(collapsedIdsForExpandNextLevel(folders, allCollapsed, true)).toEqual(
      [],
    )

    const whileRenaming = buildSidebarRows(
      folders,
      null,
      true,
      new Set(),
      false,
      null,
      { sortBy: 'manual', sortDir: 'asc' },
      SIDEBAR_ENTRY_LIMIT,
      true,
      '0.0',
    )
    expect(whileRenaming.filter((r) => r.kind === 'folder')).toHaveLength(2)
    expect(
      whileRenaming[0].kind === 'folder' && whileRenaming[0].compactFolders,
    ).toBeUndefined()

    const whileCreating = buildSidebarRows(
      folders,
      '0.0',
      true,
      new Set(),
      false,
      null,
      { sortBy: 'manual', sortDir: 'asc' },
      SIDEBAR_ENTRY_LIMIT,
      true,
    )
    expect(whileCreating.map((r) => r.kind)).toEqual([
      'folder',
      'new-folder',
      'folder',
      'page',
    ])
  })
})
