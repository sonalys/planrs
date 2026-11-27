import { describe, expect, it } from 'vitest'
import {
  createDocumentAccessControl,
  documentMeta,
  filterReadableDocuments,
} from './documentAccess'
import { resolveFolderTree, flattenFolders } from './folders'
import { documentId, folderKey, userId } from './ids'
import type { IndexNode } from './indexTree'
import type { AccessRelation, DocumentSummary } from './types'
import { initWasm } from './wasm'

const MEMBER = userId('0190a000-0000-7000-8000-000000000401')
const ADMIN = userId('0190a000-0000-7000-8000-000000000405')
const PUBLIC_PAGE = documentId('0190a000-0000-7000-8000-000000000402')
const PRIVATE_PAGE = documentId('0190a000-0000-7000-8000-000000000403')
const NESTED_PAGE = documentId('0190a000-0000-7000-8000-000000000404')

function page(
  id: ReturnType<typeof documentId>,
  title: string,
  folder: string,
  isPrivate = false,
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
      ...(isPrivate ? { private: true } : {}),
    },
  }
}

const RELATIONS: AccessRelation[] = [
  {
    subject_id: MEMBER,
    object_type: 'folder',
    object_id: folderKey('workspace'),
    relation: 'viewer',
  },
  {
    subject_id: MEMBER,
    object_type: 'folder',
    object_id: folderKey('workspace/public'),
    relation: 'editor',
  },
]

const TREE: IndexNode[] = [
  {
    name: 'Workspace',
    icon: '🏠',
    filter: { folder: 'workspace' },
    children: [
      {
        name: 'Public',
        icon: '🌐',
        filter: { folder: 'workspace/public' },
        children: [],
      },
      {
        name: 'Private',
        icon: '🔒',
        filter: { folder: 'workspace/private' },
        children: [
          {
            name: 'Private child',
            filter: { folder: 'workspace/private/child' },
            children: [],
          },
        ],
      },
    ],
  },
]

describe('resolved folder tree visibility', () => {
  it('shows only documents the session may read', async () => {
    await initWasm()
    const workspacePages = [
      page(PUBLIC_PAGE, 'Public page', 'workspace/public'),
      page(PRIVATE_PAGE, 'Private page', 'workspace/private', true),
      page(NESTED_PAGE, 'Nested private page', 'workspace/private/child', true),
    ]
    const control = createDocumentAccessControl(
      'member',
      RELATIONS,
      workspacePages.map((entry) => documentMeta(entry.id, entry.properties)),
    )
    const readable = filterReadableDocuments(workspacePages, {
      role: 'member',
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
    expect(folderMap[PRIVATE_PAGE]).toBeUndefined()
    expect(folderMap[NESTED_PAGE]).toBeUndefined()

    const publicFolder = flattenFolders(folders).find(
      (folder) => folder.filter.folder === 'workspace/public',
    )
    expect(publicFolder?.pages.map((entry) => entry.properties.title)).toEqual([
      'Public page',
    ])
    const privateFolders = flattenFolders(folders).filter((folder) =>
      folder.filter.folder?.startsWith('workspace/private'),
    )
    expect(privateFolders).toHaveLength(2)
    expect(privateFolders.flatMap((folder) => folder.pages)).toEqual([])
  })

  it('hides private documents from admins without ownership', async () => {
    await initWasm()
    const workspacePages = [
      page(PUBLIC_PAGE, 'Public page', 'workspace/public'),
      page(PRIVATE_PAGE, 'Private page', 'workspace/private', true),
    ]
    const readable = filterReadableDocuments(workspacePages, {
      role: 'admin',
      relations: [],
      isGuest: false,
      control: null,
    })
    const { resolvedPageIds } = resolveFolderTree(TREE, readable)
    expect(resolvedPageIds).toEqual([PUBLIC_PAGE])
  })

  it('shows private documents to their owner', async () => {
    await initWasm()
    const workspacePages = [
      page(PUBLIC_PAGE, 'Public page', 'workspace/public'),
      page(PRIVATE_PAGE, 'Private page', 'workspace/private', true),
    ]
    const relations: AccessRelation[] = [
      {
        subject_id: ADMIN,
        object_type: 'document',
        object_id: PRIVATE_PAGE,
        relation: 'owner',
      },
    ]
    const control = createDocumentAccessControl(
      'admin',
      relations,
      workspacePages.map((entry) => documentMeta(entry.id, entry.properties)),
    )
    const readable = filterReadableDocuments(workspacePages, {
      role: 'admin',
      relations,
      isGuest: false,
      control,
    })
    expect(readable.map((entry) => entry.id)).toEqual([
      PUBLIC_PAGE,
      PRIVATE_PAGE,
    ])
  })

  it('shows no documents to guests without relations', async () => {
    const workspacePages = [page(PUBLIC_PAGE, 'Public page', 'workspace/public')]
    const readable = filterReadableDocuments(workspacePages, {
      role: 'member',
      relations: [],
      isGuest: true,
      control: null,
    })
    expect(readable).toEqual([])
    expect(resolveFolderTree(TREE, readable).resolvedPageIds).toEqual([])
  })
})
