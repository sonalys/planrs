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
  canSharePage,
  closeShare,
  saveShareChanges,
  setShareDraft,
  sharePageById,
  shareState,
} from './share.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'

vi.mock('./members.svelte', () => ({
  loadShareUsers: vi.fn(async () => {}),
  membersState: {
    groups: [],
    managedUsers: [],
    usersLoading: false,
    usersError: '',
  },
}))

vi.mock('./workspaceLoad', () => ({
  refreshUserDirectory: vi.fn(async () => {}),
}))

/*
 * Requirements: FR-SHARE-002, FR-SHARE-011, FR-SHARE-034, FR-SHARE-038.
 * Document owners and admins with write access can open the share dialog,
 * load inherited grants via `inheritedRelations`, and save `inherit = none`
 * and per-subject `none` edits in one `applyRelationChanges` batch.
 */

const owner = userId('0190a000-0000-7000-8000-000000000801')
const admin = userId('0190a000-0000-7000-8000-000000000802')
const member = userId('0190a000-0000-7000-8000-000000000803')
const pageId = documentId('0190a000-0000-7000-8000-000000000810')
const projectsFolder = folderKey(
  `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000811`,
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

  // FR-SHARE-002: owners can always share; admins can share only when they
  // hold write access (downgraded/excluded admins cannot open Share).
  it('gates canSharePage on ownership or admin write access', () => {
    // Non-admin document owner can share.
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

    // Non-owner member cannot share.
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

    // Admin with inherited workspace write access can share.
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

    // Admin downgraded to `viewer` on the page loses `canSharePage`.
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

  // FR-SHARE-011, FR-SHARE-034, FR-SHARE-038: loads inherited grants via one
  // `inheritedRelations` call and saves `inherit = none` and per-subject `none`.
  it('loads inheritedRelations for non-admin owners and saves none/inherit mutations in one batch', async () => {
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

    // Toggle Private (`inherit = none`) and block `member` (`none`).
    setShareDraft(INHERIT_SUBJECT, 'none')
    setShareDraft(member, 'none')
    expect(shareState.shareDirty).toBe(true)

    await saveShareChanges()
    expect(applySpy).toHaveBeenCalledTimes(1)
    expect(applySpy).toHaveBeenCalledWith([
      {
        kind: 'set_relation',
        subject_id: INHERIT_SUBJECT,
        object_type: 'document',
        object_id: pageId,
        relation: 'none',
      },
      {
        kind: 'set_relation',
        subject_id: member,
        object_type: 'document',
        object_id: pageId,
        relation: 'none',
      },
    ])
    expect(shareState.shareTarget).toBeNull()
  })

  // FR-SHARE-011, FR-SHARE-037: `inheritedRelations` errors surface in
  // `shareState.shareError` instead of being silently swallowed as empty.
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
})
