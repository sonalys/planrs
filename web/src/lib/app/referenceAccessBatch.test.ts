import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import { type DocumentId, newDocumentId, newSectionId } from '@/lib/models/ids'
import type { DocumentSummary, ReferenceAnnotation } from '@/lib/models/types'

/*
 * Requirements: NFR-WS-004. Opening a page with a checklist of hundreds of
 * entries decides every entry's access with one authorization model per
 * parent, not one model per entry, and each decision is the one a model of
 * that entry alone makes.
 */

let builds = 0
vi.mock('@/lib/models/documentAccess', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/models/documentAccess')>()
  return {
    ...original,
    createDocumentAccessControl: (
      ...args: Parameters<typeof original.createDocumentAccessControl>
    ) => {
      builds += 1
      return original.createDocumentAccessControl(...args)
    },
  }
})

const { createDocumentAccessControl, documentMeta } = await import(
  '@/lib/models/documentAccess'
)
const access = await import('./access.svelte')
const { blockChecklistsState } = await import('./blockChecklists.svelte')
const { documentsState } = await import('./documents.svelte')

describe('access of a checklist block entries', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('decides every entry with one model, as each entry alone would', () => {
    const page = newDocumentId()
    const list = newDocumentId()
    const entries = Array.from({ length: 12 }, () => newDocumentId())
    // Not in the document list: placed under the list only by the model.
    const unknown = newDocumentId()
    // A user subject is the user's id.
    const me = newDocumentId()
    const summary = (
      id: DocumentId,
      properties: Record<string, unknown>,
    ): DocumentSummary => ({
      id,
      created_at: '',
      updated_at: '',
      deleted_at: null,
      properties: { content_type: 'page', ...properties },
    })
    documentsState.documents = [
      summary(page, {}),
      summary(list, { parent: page }),
      ...entries.map((id, index) =>
        // One entry lives elsewhere, as a link to another page.
        summary(id, { parent: index === 3 ? newDocumentId() : list }),
      ),
    ]
    access.accessState.accessRelations = [
      { subject_id: me, object_type: 'document', object_id: list, relation: 'editor' },
      { subject_id: me, object_type: 'document', object_id: entries[1], relation: 'viewer' },
      { subject_id: me, object_type: 'document', object_id: entries[5], relation: 'editor' },
    ] as typeof access.accessState.accessRelations
    // The list names its own page too: an ancestor of the list.
    const annotations: ReferenceAnnotation[] = [...entries, unknown, page].map(
      ($ref) => ({ $ref }),
    )
    blockChecklistsState.blockChecklists = {
      [`${list}|checklist`]: {
        sourceId: list,
        section: 'checklist',
        sectionId: newSectionId(),
        annotations,
        items: [],
      },
    }
    access.resetReferenceAccessOnChange()

    builds = 0
    const decided = annotations.map(({ $ref }) => [
      access.canReadReference($ref, list),
      access.canWriteReference($ref, list),
    ])
    // One model for the entries, one for the page that is the list's parent.
    expect(builds).toBe(2)

    builds = 0
    const alone = annotations.map(({ $ref }) => {
      const metas = new Map(
        documentsState.documents.map((document) => [
          document.id,
          documentMeta(document.id, document.properties),
        ]),
      )
      // As `accessDocumentMetas` places checklist entries before the extra.
      for (const annotation of annotations) {
        metas.set(
          annotation.$ref,
          documentMeta(annotation.$ref, { content_type: 'page', parent: undefined }),
        )
      }
      metas.set($ref, documentMeta($ref, { content_type: 'page', parent: list }))
      const control = createDocumentAccessControl(
        'member',
        access.accessState.accessRelations,
        [...metas.values()],
      )
      if (!control) throw new Error('the model was not built')
      return [control.canReadDocumentById($ref), control.canWriteDocumentById($ref)]
    })
    expect(decided).toEqual(alone)
    // The grants make the decisions differ, so the comparison means something.
    expect(new Set(decided.map((pair) => pair.join()))).toEqual(
      new Set(['true,true', 'true,false']),
    )
  })

  // FR-CHECK-063: offline, the page list holds only the offline set; the
  // list and its page are known from the saved offline access snapshot, so
  // an entry the member can read is not redacted by the local model.
  it('keeps an entry readable offline from the saved access snapshot', async () => {
    const { offlineState } = await import('./offline.svelte')
    const page = newDocumentId()
    const list = newDocumentId()
    const entry = newDocumentId()
    const me = newDocumentId()
    access.accessState.accessRelations = [
      { subject_id: me, object_type: 'document', object_id: page, relation: 'viewer' },
    ] as typeof access.accessState.accessRelations
    blockChecklistsState.blockChecklists = {
      [`${list}|checklist`]: {
        sourceId: list,
        section: 'checklist',
        sectionId: newSectionId(),
        annotations: [{ $ref: entry }],
        items: [],
      },
    }
    // The connection dropped: neither the list nor its page is in the list.
    documentsState.documents = []
    offlineState.offlineAccessMetas = [
      documentMeta(page, { content_type: 'page' }),
      documentMeta(list, { content_type: 'page', parent: page }),
    ]
    access.resetReferenceAccessOnChange()
    expect(access.canReadReference(entry, list)).toBe(true)

    // Without the snapshot the model could not place the list under the page.
    const saved = offlineState.offlineAccessMetas
    offlineState.offlineAccessMetas = []
    access.resetReferenceAccessOnChange()
    expect(access.canReadReference(entry, list)).toBe(false)
    offlineState.offlineAccessMetas = saved

    // An entry under a page the member was never given stays unreadable.
    const other = newDocumentId()
    offlineState.offlineAccessMetas = [
      ...offlineState.offlineAccessMetas,
      documentMeta(other, { content_type: 'page' }),
    ]
    access.resetReferenceAccessOnChange()
    expect(access.canReadReference(entry, other)).toBe(false)
  })
})
