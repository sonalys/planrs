import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import {
  documentId,
  folderKey,
  INHERIT_SUBJECT,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import { accessState, rebuildAccessControl } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import {
  canShareFolder,
  canSharePage,
  closeShare,
  exitShare,
  requestOwnerClear,
  requestOwnerTransfer,
  setShareRelation,
  setShareTab,
  shareFolder,
  sharePageById,
  shareRoute,
  shareState,
  showShareRoute,
} from './share.svelte'
import { dialogsState, runConfirm } from '@/lib/app/core/dialogs.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'

vi.mock('./members.svelte', () => ({
  loadShareUsers: vi.fn(async () => {}),
  membersState: {
    groups: [],
    managedUsers: [],
    userDirectory: [
      { id: '0190a000-0000-7000-8000-000000000801', username: 'owner', groups: ['member'] },
      { id: '0190a000-0000-7000-8000-000000000802', username: 'admin', groups: ['admin'] },
      { id: '0190a000-0000-7000-8000-000000000803', username: 'member', groups: ['member'] },
    ],
    usersLoading: false,
    usersError: '',
  },
}))

vi.mock('./workspaceLoad', () => ({
  refreshUserDirectory: vi.fn(async () => {}),
}))

const owner = userId('0190a000-0000-7000-8000-000000000801')
const admin = userId('0190a000-0000-7000-8000-000000000802')
const member = userId('0190a000-0000-7000-8000-000000000803')
const pageId = documentId('0190a000-0000-7000-8000-000000000810')
const projectsFolder = folderKey(
  `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000811`,
)
const projectsSubFolder = folderKey(
  `${projectsFolder}/0190a000-0000-7000-8000-000000000812`,
)

describe('share orchestration', () => {
  beforeEach(async () => {
    await initWasm()
    closeShare()
    connectionState.networkOnline = true
    documentsState.documents = [
      {
        id: pageId,
        created_at: '2026-12-12T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        deleted_at: null,
        properties: {
          content_type: 'page',
          folder: projectsFolder,
          title: 'Private plan',
        },
      },
    ]
    workspaceIndexState.pageTree = [
      {
        id: 'workspace',
        blockId: 'workspace',
        name: 'Workspace',
        depth: 0,
        filter: { folder: WORKSPACE_FOLDER_KEY },
        pages: [],
        children: [
          {
            id: 'projects',
            blockId: 'projects',
            name: 'Projects',
            depth: 1,
            filter: { folder: projectsFolder },
            pages: [],
            children: [],
          },
        ],
      },
    ]
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeShare()
    authState.session = null
    accessState.accessRelations = []
    documentsState.documents = []
    workspaceIndexState.pageTree = []
  })
  it('gates canSharePage on ownership or admin write access', () => {
    authState.session = {
      user_id: owner,
      username: 'owner',
      groups: ['member'],
    }
    accessState.accessRelations = [
      {
        subject_id: owner,
        object_type: 'document',
        object_id: pageId,
        relation: 'owner',
      },
    ]
    rebuildAccessControl()
    expect(canSharePage(pageId)).toBe(true)
    authState.session = {
      user_id: member,
      username: 'member',
      groups: ['member'],
    }
    accessState.accessRelations = [
      {
        subject_id: member,
        object_type: 'folder',
        object_id: WORKSPACE_FOLDER_KEY,
        relation: 'editor',
      },
    ]
    rebuildAccessControl()
    expect(canSharePage(pageId)).toBe(false)
    authState.session = {
      user_id: admin,
      username: 'admin',
      groups: ['admin'],
    }
    accessState.accessRelations = [
      {
        subject_id: 'group:admin',
        object_type: 'system',
        object_id: 'workspace',
        relation: 'admin',
      },
    ]
    rebuildAccessControl()
    expect(canSharePage(pageId)).toBe(true)
    accessState.accessRelations = [
      {
        subject_id: 'group:admin',
        object_type: 'system',
        object_id: 'workspace',
        relation: 'admin',
      },
      {
        subject_id: admin,
        object_type: 'document',
        object_id: pageId,
        relation: 'viewer',
      },
    ]
    rebuildAccessControl()
    expect(canSharePage(pageId)).toBe(false)
  })
  it('loads inheritedRelations for non-admin owners and auto-saves relation changes immediately', async () => {
    authState.session = {
      user_id: owner,
      username: 'owner',
      groups: ['member'],
    }
    const ownerAccess = [
      {
        subject_id: owner,
        object_type: 'document' as const,
        object_id: pageId,
        relation: 'owner' as const,
      },
    ]
    accessState.accessRelations = [...ownerAccess]
    rebuildAccessControl()

    const objectRelationsSpy = vi
      .spyOn(workspace, 'objectRelations')
      .mockResolvedValue([
        {
          subject_id: owner,
          object_type: 'document',
          object_id: pageId,
          relation: 'owner',
        },
      ])
    const inheritedRelationsSpy = vi
      .spyOn(workspace, 'inheritedRelations')
      .mockResolvedValue([
        {
          subject_id: member,
          object_type: 'folder',
          object_id: WORKSPACE_FOLDER_KEY,
          relation: 'viewer',
        },
        {
          subject_id: 'group:admin',
          object_type: 'folder',
          object_id: WORKSPACE_FOLDER_KEY,
          relation: 'editor',
        },
      ])
    const applySpy = vi
      .spyOn(workspace, 'applyRelationChanges')
      .mockResolvedValue()
    vi.spyOn(workspace, 'relations').mockResolvedValue(ownerAccess)
    vi.spyOn(workspace, 'pendingMutations').mockReturnValue(0)

    sharePageById(pageId)
    await vi.waitFor(() => {
      expect(shareState.shareInherited).toHaveLength(2)
    })

    expect(objectRelationsSpy).toHaveBeenCalledWith('document', pageId)
    expect(inheritedRelationsSpy).toHaveBeenCalledWith('document', pageId)
    expect(shareState.shareOwnerId).toBe(owner)
    expect(shareState.shareInherited).toEqual([
      {
        subject_id: member,
        relation: 'viewer',
        folder: WORKSPACE_FOLDER_KEY,
        folderLabel: 'Workspace',
      },
      {
        subject_id: 'group:admin',
        relation: 'editor',
        folder: WORKSPACE_FOLDER_KEY,
        folderLabel: 'Workspace',
      },
    ])
    await setShareRelation(INHERIT_SUBJECT, 'none')
    await setShareRelation(member, 'none')
    expect(applySpy).toHaveBeenCalledTimes(2)
    expect(applySpy).toHaveBeenNthCalledWith(1, [
      {
        kind: 'set_relation',
        subject_id: INHERIT_SUBJECT,
        object_type: 'document',
        object_id: pageId,
        relation: 'none',
      },
    ])
    expect(applySpy).toHaveBeenNthCalledWith(2, [
      {
        kind: 'set_relation',
        subject_id: member,
        object_type: 'document',
        object_id: pageId,
        relation: 'none',
      },
    ])
    expect(shareState.shareTarget?.id).toBe(pageId)
    expect(shareState.shareRelations).toEqual({
      [INHERIT_SUBJECT]: 'none',
      [member]: 'none',
    })
    expect(shareState.shareAncestors).toEqual([
      { key: WORKSPACE_FOLDER_KEY, label: 'Workspace' },
      { key: projectsFolder, label: 'Projects' },
    ])

    setShareTab('graph')
    expect(shareRoute()).toEqual({ tab: 'graph' })

    applySpy.mockRejectedValueOnce(new Error('Permission denied'))
    await setShareRelation(member, 'editor')
    expect(shareState.shareError).toBe('Permission denied')
    expect(shareState.shareRelations[member]).toBe('none')

    let resolveFirst: () => void = () => {}
    applySpy.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve
        }),
    )
    const firstSave = setShareRelation(member, 'editor')
    const secondSave = setShareRelation('*', 'viewer')
    expect(shareState.shareRelations).toEqual({
      [INHERIT_SUBJECT]: 'none',
      [member]: 'editor',
      '*': 'viewer',
    })
    resolveFirst()
    await Promise.all([firstSave, secondSave])
    expect(shareState.shareError).toBe('')
    expect(shareState.shareRelations).toEqual({
      [INHERIT_SUBJECT]: 'none',
      [member]: 'editor',
      '*': 'viewer',
    })

    exitShare()
    expect(shareState.shareTarget).toBeNull()
    expect(shareRoute()).toBeNull()

    showShareRoute(
      { kind: 'document', id: pageId, label: 'Private plan' },
      { tab: 'graph' },
    )
    expect(shareState.shareTarget?.id).toBe(pageId)
    expect(shareState.shareTab).toBe('graph')
  })
  it('surfaces inheritedRelations failures instead of showing empty inherited access', async () => {
    authState.session = {
      user_id: owner,
      username: 'owner',
      groups: ['member'],
    }
    accessState.accessRelations = [
      {
        subject_id: owner,
        object_type: 'document',
        object_id: pageId,
        relation: 'owner',
      },
    ]
    rebuildAccessControl()

    vi.spyOn(workspace, 'objectRelations').mockResolvedValue([
      {
        subject_id: owner,
        object_type: 'document',
        object_id: pageId,
        relation: 'owner',
      },
    ])
    vi.spyOn(workspace, 'inheritedRelations').mockRejectedValue(
      new Error('Could not load inherited permissions.'),
    )

    sharePageById(pageId)
    await vi.waitFor(() => {
      expect(shareState.shareError).toBe(
        'Could not load inherited permissions.',
      )
    })
    expect(shareState.shareInherited).toEqual([])
  })

  it('gates canShareFolder on folder ownership or admin write access and supports folder owner transfer', async () => {
    authState.session = {
      user_id: owner,
      username: 'owner',
      groups: ['member'],
    }
    accessState.accessRelations = [
      {
        subject_id: owner,
        object_type: 'folder',
        object_id: projectsFolder,
        relation: 'owner',
      },
      {
        subject_id: INHERIT_SUBJECT,
        object_type: 'folder',
        object_id: projectsFolder,
        relation: 'none',
      },
    ]
    rebuildAccessControl()
    expect(canShareFolder(projectsFolder)).toBe(true)
    expect(canShareFolder(projectsSubFolder)).toBe(true)
    expect(canSharePage(pageId)).toBe(true)
    expect(canShareFolder(WORKSPACE_FOLDER_KEY)).toBe(false)

    accessState.accessRelations = [
      ...accessState.accessRelations,
      {
        subject_id: INHERIT_SUBJECT,
        object_type: 'document',
        object_id: pageId,
        relation: 'none',
      },
    ]
    rebuildAccessControl()
    expect(canSharePage(pageId)).toBe(false)

    authState.session = {
      user_id: admin,
      username: 'admin',
      groups: ['admin'],
    }
    accessState.accessRelations = [
      {
        subject_id: 'group:admin',
        object_type: 'system',
        object_id: 'workspace',
        relation: 'admin',
      },
      {
        subject_id: INHERIT_SUBJECT,
        object_type: 'folder',
        object_id: projectsFolder,
        relation: 'none',
      },
    ]
    rebuildAccessControl()
    expect(canShareFolder(WORKSPACE_FOLDER_KEY)).toBe(true)
    expect(canShareFolder(projectsFolder)).toBe(false)

    authState.session = {
      user_id: owner,
      username: 'owner',
      groups: ['member'],
    }
    accessState.accessRelations = [
      {
        subject_id: owner,
        object_type: 'folder',
        object_id: projectsFolder,
        relation: 'owner',
      },
      {
        subject_id: INHERIT_SUBJECT,
        object_type: 'folder',
        object_id: projectsFolder,
        relation: 'none',
      },
    ]
    rebuildAccessControl()

    const objectRelationsSpy = vi
      .spyOn(workspace, 'objectRelations')
      .mockResolvedValue([
        {
          subject_id: owner,
          object_type: 'folder',
          object_id: projectsFolder,
          relation: 'owner',
        },
        {
          subject_id: INHERIT_SUBJECT,
          object_type: 'folder',
          object_id: projectsFolder,
          relation: 'none',
        },
      ])
    vi.spyOn(workspace, 'inheritedRelations').mockResolvedValue([])
    const setRelationSpy = vi
      .spyOn(workspace, 'setRelation')
      .mockResolvedValue()
    const relationsSpy = vi.spyOn(workspace, 'relations').mockResolvedValue([])

    const projectsNode = workspaceIndexState.pageTree[0]?.children[0]
    expect(projectsNode).toBeDefined()
    shareFolder(projectsNode!)
    await vi.waitFor(() => {
      expect(shareState.shareOwnerId).toBe(owner)
    })

    objectRelationsSpy.mockClear()
    requestOwnerTransfer(member)
    expect(dialogsState.confirmDialog).not.toBeNull()
    await runConfirm()

    expect(setRelationSpy).toHaveBeenCalledWith(
      member,
      'folder',
      projectsFolder,
      'owner',
    )
    expect(relationsSpy).toHaveBeenCalledTimes(1)
    expect(objectRelationsSpy).not.toHaveBeenCalled()
    expect(shareState.shareTarget).toBeNull()
  })

  it('clears an explicit direct owner back to inherited via setRelation(inherit, owner)', async () => {
    const admin = userId('0190a000-0000-7000-8000-000000000109')
    const projectsFolder = folderKey(
      `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000811`,
    )
    authState.session = {
      user_id: admin,
      username: 'admin',
      groups: ['admin', 'member'],
    }
    accessState.accessRelations = [
      {
        subject_id: admin,
        object_type: 'folder',
        object_id: projectsFolder,
        relation: 'owner',
      },
      {
        subject_id: 'group:admin',
        object_type: 'system',
        object_id: 'workspace',
        relation: 'admin',
      },
    ]
    rebuildAccessControl()

    const objectRelationsSpy = vi
      .spyOn(workspace, 'objectRelations')
      .mockResolvedValueOnce([
        {
          subject_id: admin,
          object_type: 'folder',
          object_id: projectsFolder,
          relation: 'owner',
        },
      ])
      .mockResolvedValueOnce([])
    vi.spyOn(workspace, 'inheritedRelations').mockResolvedValue([])
    const setRelationSpy = vi
      .spyOn(workspace, 'setRelation')
      .mockResolvedValue()
    vi.spyOn(workspace, 'relations').mockResolvedValue([
      {
        subject_id: 'group:admin',
        object_type: 'system',
        object_id: 'workspace',
        relation: 'admin',
      },
    ])

    const projectsNode = workspaceIndexState.pageTree[0]?.children[0]
    expect(projectsNode).toBeDefined()
    shareFolder(projectsNode!)
    await vi.waitFor(() => {
      expect(shareState.shareOwnerId).toBe(admin)
    })

    requestOwnerClear()
    expect(dialogsState.confirmDialog).not.toBeNull()
    await runConfirm()

    expect(setRelationSpy).toHaveBeenCalledWith(
      INHERIT_SUBJECT,
      'folder',
      projectsFolder,
      'owner',
    )
    expect(objectRelationsSpy).toHaveBeenCalledTimes(2)
    expect(shareState.shareOwnerId).toBeNull()
  })
})
