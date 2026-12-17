import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  type DocumentId,
  folderKey,
  INHERIT_SUBJECT,
  newDocumentId,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import {
  createDocumentAccessControl,
  documentMeta,
  filterReadableDocuments,
  MAX_ANCESTORS,
} from './documentAccess'
import { initWasm } from './wasm'

function summary(
  id: DocumentId,
  properties: Record<string, unknown>,
): DocumentSummary {
  return {
    id,
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T00:00:00Z',
    deleted_at: null,
    properties,
  }
}

describe('documentAccess', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('aligns MAX_ANCESTORS with planrs-auth (25)', () => {
    expect(MAX_ANCESTORS).toBe(25)
  })
  it('preserves valid blob referrers in documentMeta and evaluates blob read access through them', () => {
    const member = userId('0190a000-0000-7000-8000-00000000c001')
    const sharedFolder = folderKey(
      `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-00000000c002`,
    )
    const privateFolder = folderKey(
      `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-00000000c003`,
    )
    const readablePage = newDocumentId()
    const unreadablePage = newDocumentId()
    const readableBlob = newDocumentId()
    const unreadableBlob = newDocumentId()

    const blobMeta = documentMeta(readableBlob, {
      content_type: 'blob',
      referrers: [readablePage, 'not-a-uuid', 42],
    })
    expect(blobMeta.referrers).toEqual([readablePage])
    const pageMeta = documentMeta(readablePage, {
      content_type: 'page',
      folder: sharedFolder,
      referrers: [unreadablePage],
    })
    expect(pageMeta.referrers).toBeUndefined()

    const relations: AccessRelation[] = [
      {
        subject_id: member,
        object_type: 'folder',
        object_id: sharedFolder,
        relation: 'viewer',
      },
    ]
    const metas = [
      pageMeta,
      documentMeta(unreadablePage, {
        content_type: 'page',
        folder: privateFolder,
      }),
      blobMeta,
      documentMeta(unreadableBlob, {
        content_type: 'blob',
        referrers: [unreadablePage],
      }),
    ]
    const control = createDocumentAccessControl(['member'], relations, metas)
    expect(control).not.toBeNull()
    try {
      expect(control?.canReadDocumentById(readableBlob)).toBe(true)
      expect(control?.canWriteDocumentById(readableBlob)).toBe(false)
      expect(control?.canReadDocumentById(unreadableBlob)).toBe(false)
    } finally {
      control?.free()
    }
  })

  it('fails closed for zero-grant users while preserving pre-load fallback when relationsLoaded is false', () => {
    const folder = folderKey(WORKSPACE_FOLDER_KEY)
    const pageA = summary(newDocumentId(), {
      content_type: 'page',
      folder,
      title: 'Page A',
    })
    const pageB = summary(newDocumentId(), {
      content_type: 'page',
      folder,
      title: 'Page B',
    })
    const docs = [pageA, pageB]
    const control = createDocumentAccessControl(
      ['member'],
      [],
      docs.map((doc) => documentMeta(doc.id, doc.properties)),
    )
    expect(control).not.toBeNull()
    try {
      expect(
        filterReadableDocuments(docs, {
          groups: ['member'],
          relations: [],
          relationsLoaded: true,
          isGuest: false,
          control,
        }),
      ).toEqual([])
      expect(
        filterReadableDocuments(docs, {
          groups: ['member'],
          relations: [],
          isGuest: false,
          control,
        }),
      ).toEqual([])
      expect(
        filterReadableDocuments(docs, {
          groups: ['member'],
          relations: [],
          relationsLoaded: false,
          isGuest: false,
          control,
        }),
      ).toEqual(docs)
    } finally {
      control?.free()
    }
  })

  it('uses canReadDocumentById instead of per-document JSON serialization when loaded in control', () => {
    const doc = summary(newDocumentId(), {
      content_type: 'page',
      folder: WORKSPACE_FOLDER_KEY,
    })
    const control = {
      hasDocument: vi.fn(() => true),
      canReadDocumentById: vi.fn(() => true),
      canReadDocument: vi.fn(() => true),
    }

    const readable = filterReadableDocuments([doc], {
      groups: ['member'],
      relations: [],
      relationsLoaded: true,
      isGuest: false,
      control,
    })

    expect(readable).toEqual([doc])
    expect(control.hasDocument).toHaveBeenCalledWith(doc.id)
    expect(control.canReadDocumentById).toHaveBeenCalledWith(doc.id)
    expect(control.canReadDocument).not.toHaveBeenCalled()
  })
  it('enforces document/subfolder inheritance breaks and per-subject none overrides in WASM', () => {
    const member = userId('0190a000-0000-7000-8000-00000000c011')
    const subFolder = folderKey(
      `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-00000000c012`,
    )
    const privateDoc = newDocumentId()
    const revokedDoc = newDocumentId()
    const folderPrivateDoc = newDocumentId()
    const metas = [
      documentMeta(privateDoc, {
        content_type: 'page',
        folder: WORKSPACE_FOLDER_KEY,
      }),
      documentMeta(revokedDoc, {
        content_type: 'page',
        folder: WORKSPACE_FOLDER_KEY,
      }),
      documentMeta(folderPrivateDoc, {
        content_type: 'page',
        folder: subFolder,
      }),
    ]
    const relations: AccessRelation[] = [
      {
        subject_id: member,
        object_type: 'folder',
        object_id: WORKSPACE_FOLDER_KEY,
        relation: 'editor',
      },
      {
        subject_id: INHERIT_SUBJECT,
        object_type: 'document',
        object_id: privateDoc,
        relation: 'none',
      },
      {
        subject_id: member,
        object_type: 'document',
        object_id: revokedDoc,
        relation: 'none',
      },
      {
        subject_id: INHERIT_SUBJECT,
        object_type: 'folder',
        object_id: subFolder,
        relation: 'none',
      },
    ]

    const control = createDocumentAccessControl(['member'], relations, metas)
    expect(control).not.toBeNull()
    try {
      expect(control?.canReadDocumentById(privateDoc)).toBe(false)
      expect(control?.canReadDocumentById(revokedDoc)).toBe(false)
      expect(control?.canReadDocumentById(folderPrivateDoc)).toBe(false)
      expect(control?.canCreateFolder(WORKSPACE_FOLDER_KEY)).toBe(true)
      expect(control?.canCreateFolder(subFolder)).toBe(false)
    } finally {
      control?.free()
    }
  })

  it('grants read to signed-in members, write only to the owner, and denies public on user-profile documents', () => {
    const owner = userId('0190a000-0000-7000-8000-00000000c101')
    const profileDoc = newDocumentId()
    const metas = [
      documentMeta(profileDoc, {
        content_type: 'user-profile',
        owner_user_id: owner,
      }),
    ]

    const ownerControl = createDocumentAccessControl(
      ['member'],
      [
        {
          subject_id: owner,
          object_type: 'document',
          object_id: profileDoc,
          relation: 'owner',
        },
      ],
      metas,
    )
    const adminControl = createDocumentAccessControl(
      ['admin', 'member'],
      [
        {
          subject_id: 'group:admin',
          object_type: 'system',
          object_id: 'workspace',
          relation: 'admin',
        },
      ],
      metas,
    )
    const memberControl = createDocumentAccessControl(['member'], [], metas)
    const publicControl = createDocumentAccessControl(null, [], metas)

    try {
      expect(ownerControl?.canReadDocumentById(profileDoc)).toBe(true)
      expect(ownerControl?.canWriteDocumentById(profileDoc)).toBe(true)
      expect(adminControl?.canReadDocumentById(profileDoc)).toBe(true)
      expect(adminControl?.canWriteDocumentById(profileDoc)).toBe(false)
      expect(memberControl?.canReadDocumentById(profileDoc)).toBe(true)
      expect(memberControl?.canWriteDocumentById(profileDoc)).toBe(false)
      expect(publicControl?.canReadDocumentById(profileDoc)).toBe(false)
      expect(publicControl?.canWriteDocumentById(profileDoc)).toBe(false)
    } finally {
      ownerControl?.free()
      adminControl?.free()
      memberControl?.free()
      publicControl?.free()
    }
  })
})
