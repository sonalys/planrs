import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import { initWasm, setBlockFields, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  applyEditorPageBlockOps,
  notifyCrdtExternalChange,
} from '@/lib/collab/crdtBus'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import {
  HEADING_NODE,
  PARAGRAPH_NODE,
  REF_DOC_ATTR,
  REF_NODE,
  SECTION_NODE,
} from '@/lib/editor/storedNames'
import {
  type DocumentId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import {
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
  referenceValueKey,
  tableCellReferenceSection,
} from '@/lib/models/page/references'

const handlersOf = new Map<string, SocketHandlers>()
const allHandlersOf = new Map<string, Set<SocketHandlers>>()
const modesOf = new Map<string, unknown>()
const requestSectionCalls: Array<{ id: string; section: string }> = []
const metadataHydrationCalls: string[] = []
const pageStates = new Map<string, Uint8Array>()
const pageDocs = new Map<
  string,
  { id: DocumentId; properties: Record<string, unknown> }
>()
const accessOverrides = {
  canRead: (_id: string) => true,
  access: null as ((id: string) => 'readable' | 'denied' | 'unknown') | null,
  offlineUnavailable: (_id: string) => false,
}

vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    constructor(
      readonly documentId: string,
      readonly mode: unknown,
      readonly handlers: SocketHandlers,
    ) {}
    connect(): void {
      handlersOf.set(this.documentId, this.handlers)
      const group = allHandlersOf.get(this.documentId) ?? new Set()
      group.add(this.handlers)
      allHandlersOf.set(this.documentId, group)
      modesOf.set(this.documentId, this.mode)
    }
    close(): void {
      handlersOf.delete(this.documentId)
      const group = allHandlersOf.get(this.documentId)
      group?.delete(this.handlers)
      if (group && group.size === 0) allHandlersOf.delete(this.documentId)
      modesOf.delete(this.documentId)
    }
    async requestSection(section: string): Promise<unknown> {
      requestSectionCalls.push({ id: this.documentId, section })
      return null
    }
  }
  return { ...original, DocumentSocket: FakeDocumentSocket }
})

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: async (id: string) => {
    const state = pageStates.get(id)
    if (!state) throw new Error('no state')
    return state
  },
}))

vi.mock('@/lib/app/core/connection.svelte', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/lib/app/core/connection.svelte')>()
  return {
    ...original,
    workspace: {
      ...original.workspace,
      getDocument: async (id: string) => pageDocs.get(id) ?? null,
    },
  }
})

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/access.svelte')>()),
  canReadReference: (id: string) => accessOverrides.canRead(id),
  referenceAccess: (id: string) =>
    accessOverrides.access
      ? accessOverrides.access(id)
      : accessOverrides.canRead(id)
        ? 'readable'
        : 'denied',
  ensureReferenceMetadata: async (id: string) => {
    metadataHydrationCalls.push(id)
  },
  referenceOfflineUnavailable: (id: string) =>
    accessOverrides.offlineUnavailable(id),
}))

const {
  loadReferenceTarget,
  referencesState,
  resolveReferenceValue,
  stopReferenceValueSubscriptions,
  syncReferenceValueSubscriptions,
  trackPagePropertyReferences,
  updateRichTextReferences,
  removeRichTextReferences,
} = await import('./references.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { pageDocumentState } = await import('./pageDocument.svelte')

type Pwned = typeof globalThis & { __pwned?: unknown }
customElements.define(
  'x-probe',
  class extends HTMLElement {
    constructor() {
      super()
      ;(globalThis as Pwned).__pwned = 3
    }
  },
)

function answerTitle(outer: DocumentId, inner: DocumentId): void {
  handlersOf.get(outer)?.onSectionEvent?.({
    type: 'section_event',
    document_id: outer,
    id: 1,
    section: 'title',
    present: true,
    value:
      `<p>Plan <span data-doc-ref="${inner}">old</span>` +
      '<img src=x onerror="window.__pwned=1">' +
      '<details open ontoggle="window.__pwned=2"></details>' +
      '<x-probe></x-probe></p>',
  })
}

describe('hostile referenced values', () => {
  beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
    removeRichTextReferences('text')
    handlersOf.clear()
    delete (globalThis as Pwned).__pwned
  })
  it('reads a referenced value without running its handlers', async () => {
    const outer = newDocumentId()
    const inner = newDocumentId()
    updateRichTextReferences('text', [
      { id: outer, section: 'title', property: null },
    ])
    answerTitle(outer, inner)

    expect(
      referencesState.referenceValues[referenceValueKey(outer, 'title')],
    ).toBe('Plan old')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((globalThis as Pwned).__pwned).toBeUndefined()
  })
})

describe('loadReferenceTarget modern page sections and formatting', () => {
  beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
    pageStates.clear()
    pageDocs.clear()
  })
  it('lists modern Yjs page sections and formats list and dict properties cleanly', async () => {
    const pageId = newDocumentId()
    const linkedId = newDocumentId()
    const headingId = newSectionId()
    const textId = newSectionId()

    const doc = new WasmCrdtDocument()
    doc.setPageBlocks(
      JSON.stringify([
        { id: headingId, type: 'heading', level: 2 },
        { id: textId, type: 'text' },
      ]),
    )
    doc.writeRootPmDocJson(
      richTextRoot(PAGE_BODY_ROOT),
      JSON.stringify({
        type: 'doc',
        content: [
          {
            type: SECTION_NODE,
            attrs: { id: headingId, kind: 'heading' },
            content: [
              {
                type: HEADING_NODE,
                attrs: { level: 2 },
                content: [{ type: 'text', text: 'Overview' }],
              },
            ],
          },
          {
            type: SECTION_NODE,
            attrs: { id: textId },
            content: [
              {
                type: PARAGRAPH_NODE,
                content: [{ type: 'text', text: 'Launch timeline notes' }],
              },
            ],
          },
        ],
      }),
    )

    pageStates.set(pageId, doc.encodeState())
    doc.free()

    documentsState.documentMetadata = {
      ...documentsState.documentMetadata,
      [linkedId]: {
        id: linkedId,
        type: 'page',
        properties: { title: 'Linked Roadmap' },
      } as never,
    }
    pageDocs.set(pageId, {
      id: pageId,
      properties: {
        title: 'Release Plan',
        related: {
          type: 'list',
          item_type: 'reference',
          value: [{ $ref: linkedId }],
        },
        meta: {
          type: 'dict',
          value: {
            source: { type: 'reference', value: { $ref: linkedId } },
          },
        },
      },
    })

    const target = await loadReferenceTarget(pageId)

    expect(target.sections).toEqual([
      {
        key: headingId,
        label: 'Heading',
        blockType: 'heading',
        value: 'Overview',
      },
      {
        key: textId,
        label: 'Text',
        blockType: 'text',
        value: 'Launch timeline notes',
      },
    ])
    const related = target.properties.find((prop) => prop.path === 'related')
    const meta = target.properties.find((prop) => prop.path === 'meta')
    expect(related?.value).toBe('Linked Roadmap')
    expect(related?.value).not.toContain('$ref')
    expect(meta?.value).toBe('source: Linked Roadmap')
    expect(meta?.value).not.toContain('{')
  })
})

describe('poll block linked deadline references (FR-POLL-017)', () => {
  beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
    stopReferenceValueSubscriptions()
    handlersOf.clear()
    pageDocumentState.snapshot = {
      shape: null,
      properties: {},
      sections: {},
      blocks: [],
    }
    routingState.selectedId = null
    accessOverrides.canRead = () => true
    accessOverrides.offlineUnavailable = () => false
  })
  it('streams cross-page date/datetime updates live and resolves current-page properties without a socket', () => {
    const currentPage = newDocumentId()
    const remotePage = newDocumentId()
    const pollRemoteId = newSectionId()
    const pollSelfId = newSectionId()

    routingState.selectedId = currentPage
    pageDocumentState.snapshot = {
      shape: null,
      properties: {
        due: { type: 'date', value: '2026-12-20' },
      },
      sections: {},
      blocks: [
        {
          id: pollRemoteId,
          type: 'poll',
          poll: {
            question: 'Remote deadline poll',
            deadlineRef: { $ref: remotePage, property: 'closes_at' },
          },
        },
        {
          id: pollSelfId,
          type: 'poll',
          poll: {
            question: 'Local deadline poll',
            deadlineRef: { $ref: currentPage, property: 'due' },
          },
        },
      ],
    }

    trackPagePropertyReferences()
    expect(handlersOf.has(currentPage)).toBe(false)
    expect(
      referencesState.referenceValues[
        referenceValueKey(currentPage, null, 'due')
      ],
    ).toBe('2026-12-20')
    pageDocumentState.snapshot = {
      ...pageDocumentState.snapshot,
      properties: {
        due: { type: 'date', value: '2027-01-15' },
      },
    }
    trackPagePropertyReferences()
    expect(
      referencesState.referenceValues[
        referenceValueKey(currentPage, null, 'due')
      ],
    ).toBe('2027-01-15')
    expect(handlersOf.has(remotePage)).toBe(true)
    handlersOf.get(remotePage)?.onSectionEvent?.({
      type: 'section_event',
      document_id: remotePage,
      id: 1,
      section: 'properties',
      present: true,
      value: {
        closes_at: { type: 'string', value: '2026-12-25T18:00:00Z' },
      },
    })
    expect(
      referencesState.referenceValues[
        referenceValueKey(remotePage, null, 'closes_at')
      ],
    ).toBe('2026-12-25T18:00:00Z')
  })
  it('marks unreadable and offline poll deadline targets as redacted or offline', () => {
    const deniedPage = newDocumentId()
    const offlinePage = newDocumentId()
    accessOverrides.canRead = () => false
    accessOverrides.offlineUnavailable = (id) => id === offlinePage

    pageDocumentState.snapshot = {
      shape: null,
      properties: {},
      sections: {},
      blocks: [
        {
          id: newSectionId(),
          type: 'poll',
          poll: {
            question: 'Secret deadline',
            deadlineRef: { $ref: deniedPage, property: 'due' },
          },
        },
        {
          id: newSectionId(),
          type: 'poll',
          poll: {
            question: 'Offline deadline',
            deadlineRef: { $ref: offlinePage, property: 'due' },
          },
        },
      ],
    }

    trackPagePropertyReferences()

    expect(handlersOf.size).toBe(0)
    expect(
      referencesState.referenceValues[
        referenceValueKey(deniedPage, null, 'due')
      ],
    ).toBe(REDACTED_REFERENCE)
    expect(
      referencesState.referenceValues[
        referenceValueKey(offlinePage, null, 'due')
      ],
    ).toBe(OFFLINE_REFERENCE)
  })
})

describe('modern text:body section references, plain labels, hydration, and refusal (FR-EDITOR-072)', () => {
  beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
    stopReferenceValueSubscriptions()
    removeRichTextReferences('comment:1')
    handlersOf.clear()
    allHandlersOf.clear()
    modesOf.clear()
    requestSectionCalls.length = 0
    metadataHydrationCalls.length = 0
    pageStates.clear()
    pageDocs.clear()
    documentsState.documents = []
    routingState.selectedId = null
    pageDocumentState.crdt = null
    pageDocumentState.snapshot = {
      shape: null,
      properties: {},
      sections: {},
      blocks: [],
    }
    accessOverrides.canRead = () => true
    accessOverrides.access = null
    accessOverrides.offlineUnavailable = () => false
  })

  function buildBodyState(sectionId: string, text: string): Uint8Array {
    const doc = new WasmCrdtDocument()
    doc.setPageBlocks(
      JSON.stringify([{ id: sectionId, type: 'heading', level: 2 }]),
    )
    doc.writeRootPmDocJson(
      richTextRoot(PAGE_BODY_ROOT),
      JSON.stringify({
        type: 'doc',
        content: [
          {
            type: SECTION_NODE,
            attrs: { id: sectionId, kind: 'heading' },
            content: [
              {
                type: HEADING_NODE,
                attrs: { level: 2 },
                content: [{ type: 'text', text }],
              },
            ],
          },
        ],
      }),
    )
    const state = doc.encodeState()
    doc.free()
    return state
  }
  it('resolves modern text:body section references from page state without issuing get_section', async () => {
    const targetId = newDocumentId()
    const sectionId = newSectionId()
    pageStates.set(
      targetId,
      buildBodyState(sectionId, 'Views, tags, tables, and checklists'),
    )

    const resolved = await resolveReferenceValue(targetId, sectionId)

    expect(resolved).toBe('Views, tags, tables, and checklists')
    expect(requestSectionCalls).toEqual([])
  })
  it('streams live edits for modern text:body UUID section references and preserves literal <...> in labels', () => {
    const sectionTargetId = newDocumentId()
    const titleTargetId = newDocumentId()
    const sectionId = newSectionId()

    updateRichTextReferences('comment:1', [
      { id: sectionTargetId, section: sectionId, property: null },
      { id: titleTargetId, section: null, property: 'title' },
    ])

    expect(modesOf.get(sectionTargetId)).toEqual({ kind: 'stream' })
    expect(modesOf.get(titleTargetId)).toEqual({
      kind: 'sections',
      sections: ['properties'],
    })

    const remoteDoc = new WasmCrdtDocument()
    remoteDoc.setPageBlocks(
      JSON.stringify([{ id: sectionId, type: 'heading', level: 2 }]),
    )
    const initialText = 'Initial heading <ok>'
    remoteDoc.writeRootPmDocJson(
      richTextRoot(PAGE_BODY_ROOT),
      JSON.stringify({
        type: 'doc',
        content: [
          {
            type: SECTION_NODE,
            attrs: { id: sectionId, kind: 'heading' },
            content: [
              {
                type: HEADING_NODE,
                attrs: { level: 2 },
                content: [{ type: 'text', text: initialText }],
              },
            ],
          },
        ],
      }),
    )

    const sectionHandlers = handlersOf.get(sectionTargetId)
    expect(sectionHandlers).toBeDefined()
    sectionHandlers?.onInitial?.(remoteDoc.encodeState())

    handlersOf.get(titleTargetId)?.onSectionEvent?.({
      type: 'section_event',
      document_id: titleTargetId,
      id: 1,
      section: 'properties',
      present: true,
      value: { title: 'Q1 Plan <ok>' },
    })

    expect(
      referencesState.referenceValues[
        referenceValueKey(sectionTargetId, sectionId)
      ],
    ).toBe('Initial heading <ok>')
    expect(
      referencesState.referenceValues[
        referenceValueKey(titleTargetId, null, 'title')
      ],
    ).toBe('Q1 Plan <ok>')
    const bridge = remoteDoc.createEditorBridge(
      richTextRoot(PAGE_BODY_ROOT),
      false,
    )
    const captured = bridge.editText(
      [0, 0, 0],
      initialText.length,
      0,
      ' updated',
      '{}',
      '[]',
    )
    sectionHandlers?.onUpdate?.(captured, null)

    expect(
      referencesState.referenceValues[
        referenceValueKey(sectionTargetId, sectionId)
      ],
    ).toBe('Initial heading <ok> updated')
    bridge.free()
    remoteDoc.free()
  })
  it('hydrates unknown reference targets on demand (DR-0011) and redacts server-refused targets', () => {
    const unknownTarget = newDocumentId()
    const refusedTarget = newDocumentId()

    accessOverrides.access = (id) =>
      id === unknownTarget ? 'unknown' : 'readable'
    accessOverrides.canRead = (id) => id !== unknownTarget

    updateRichTextReferences('comment:1', [
      { id: unknownTarget, section: null, property: 'title' },
      { id: refusedTarget, section: null, property: 'title' },
    ])

    expect(metadataHydrationCalls).toContain(unknownTarget)

    handlersOf.get(refusedTarget)?.onError?.('document not found')
    expect(
      referencesState.referenceValues[
        referenceValueKey(refusedTarget, null, 'title')
      ],
    ).toBe(REDACTED_REFERENCE)
    expect(handlersOf.has(refusedTarget)).toBe(false)
    syncReferenceValueSubscriptions()
    expect(handlersOf.has(refusedTarget)).toBe(true)
    handlersOf.get(refusedTarget)?.onSectionEvent?.({
      type: 'section_event',
      document_id: refusedTarget,
      id: 2,
      section: 'properties',
      present: true,
      value: { title: 'Restored Target' },
    })
    expect(
      referencesState.referenceValues[
        referenceValueKey(refusedTarget, null, 'title')
      ],
    ).toBe('Restored Target')
  })
  it('redacts unreadable nested references and guards offline nested targets in modern text:body sections', async () => {
    const outerId = newDocumentId()
    const secretId = newDocumentId()
    const offlineId = newDocumentId()
    const deniedBlockId = newSectionId()
    const offlineBlockId = newSectionId()

    accessOverrides.canRead = (id) => id !== secretId && id !== offlineId
    accessOverrides.offlineUnavailable = (id) => id === offlineId

    const doc = new WasmCrdtDocument()
    doc.setPageBlocks(
      JSON.stringify([
        { id: deniedBlockId, type: 'text' },
        { id: offlineBlockId, type: 'text' },
      ]),
    )
    doc.writeRootPmDocJson(
      richTextRoot(PAGE_BODY_ROOT),
      JSON.stringify({
        type: 'doc',
        content: [
          {
            type: SECTION_NODE,
            attrs: { id: deniedBlockId },
            content: [
              {
                type: PARAGRAPH_NODE,
                content: [
                  { type: 'text', text: 'See ' },
                  {
                    type: REF_NODE,
                    attrs: {
                      [REF_DOC_ATTR]: secretId,
                      label: 'Top Secret Salary Sheet',
                    },
                  },
                ],
              },
            ],
          },
          {
            type: SECTION_NODE,
            attrs: { id: offlineBlockId },
            content: [
              {
                type: PARAGRAPH_NODE,
                content: [
                  { type: 'text', text: 'Read ' },
                  {
                    type: REF_NODE,
                    attrs: {
                      [REF_DOC_ATTR]: offlineId,
                      label: 'Remote Spec',
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
    )
    const state = doc.encodeState()
    doc.free()
    pageStates.set(outerId, state)
    const target = await loadReferenceTarget(outerId)
    expect(target.sections).toEqual([
      {
        key: deniedBlockId,
        label: 'Text',
        blockType: 'text',
        value: `See ${REDACTED_REFERENCE}`,
      },
      {
        key: offlineBlockId,
        label: 'Text',
        blockType: 'text',
        value: `Read ${OFFLINE_REFERENCE}`,
      },
    ])
    expect(await resolveReferenceValue(outerId, deniedBlockId)).toBe(
      `See ${REDACTED_REFERENCE}`,
    )
    expect(await resolveReferenceValue(outerId, offlineBlockId)).toBe('')
    updateRichTextReferences('comment:1', [
      { id: outerId, section: deniedBlockId, property: null },
    ])
    handlersOf.get(outerId)?.onInitial?.(state)
    expect(
      referencesState.referenceValues[
        referenceValueKey(outerId, deniedBlockId)
      ],
    ).toBe(`See ${REDACTED_REFERENCE}`)

    removeRichTextReferences('comment:1')
    updateRichTextReferences('comment:1', [
      { id: outerId, section: offlineBlockId, property: null },
    ])
    handlersOf.get(outerId)?.onInitial?.(state)
    expect(
      referencesState.referenceValues[
        referenceValueKey(outerId, offlineBlockId)
      ],
    ).toBeUndefined()
  })

  it('lists, resolves, streams, and redacts checklist entries and table cells', async () => {
    const targetId = newDocumentId()
    const secretId = newDocumentId()
    const offlineId = newDocumentId()
    const checklistId = newSectionId()
    const entryPlainId = newSectionId()
    const entrySecretId = newSectionId()
    const entryOfflineId = newSectionId()
    const tableId = newSectionId()
    const nameColId = newColumnId()
    const linkColId = newColumnId()
    const refColId = newColumnId()
    const row1Id = newRowId()
    const row2Id = newRowId()

    accessOverrides.canRead = (id) => id !== secretId && id !== offlineId
    accessOverrides.offlineUnavailable = (id) => id === offlineId

    const doc = new WasmCrdtDocument()
    doc.setPageBlocks(
      JSON.stringify([
        { id: checklistId, type: 'checklist' },
        { id: tableId, type: 'table' },
      ]),
    )
    applyEditorPageBlockOps(
      doc,
      [
        {
          op: 'addInside',
          items: [
            {
              parent: checklistId,
              block: { id: entryPlainId, type: 'entry', label: 'Fallback', checked: false },
              label: '<rich-text v="1"><p>Ship <b>beta &lt;v1&gt;</b></p></rich-text>',
            },
            {
              parent: checklistId,
              block: { id: entrySecretId, type: 'entry', label: '', checked: false },
              label: `<rich-text v="1"><p>Review <ref doc="${secretId}" label="Secret Spec"/></p></rich-text>`,
            },
            {
              parent: checklistId,
              block: { id: entryOfflineId, type: 'entry', label: '', checked: false },
              label: `<rich-text v="1"><p>Check <ref doc="${offlineId}" label="Offline Spec"/></p></rich-text>`,
            },
            {
              parent: tableId,
              block: { id: nameColId, type: 'column', name: 'Task', columnType: 'string' },
            },
            {
              parent: tableId,
              block: { id: linkColId, type: 'column', name: 'Link', columnType: 'url' },
            },
            {
              parent: tableId,
              block: { id: refColId, type: 'column', name: 'Ref', columnType: 'reference' },
            },
            {
              parent: tableId,
              block: {
                id: row1Id,
                type: 'row',
                [nameColId]: { type: 'string', value: 'Launch' },
                [linkColId]: {
                  type: 'url',
                  value: { href: 'https://example.com', label: 'Docs' },
                },
                [refColId]: { type: 'reference', value: { $ref: secretId } },
              },
            },
            {
              parent: tableId,
              block: {
                id: row2Id,
                type: 'row',
                [nameColId]: { type: 'string', value: 'Follow-up' },
                [refColId]: { type: 'reference', value: { $ref: offlineId } },
              },
            },
          ],
        },
      ],
      false,
    )

    const initialState = doc.encodeState()
    pageStates.set(targetId, initialState)

    const cellLaunchKey = tableCellReferenceSection(row1Id, nameColId)
    const cellLinkKey = tableCellReferenceSection(row1Id, linkColId)
    const cellSecretKey = tableCellReferenceSection(row1Id, refColId)
    const cellOfflineKey = tableCellReferenceSection(row2Id, refColId)

    const target = await loadReferenceTarget(targetId)
    expect(target.sections).toEqual([
      { key: entryPlainId, label: 'Checklist', value: 'Ship beta <v1>' },
      {
        key: entrySecretId,
        label: 'Checklist',
        value: `Review ${REDACTED_REFERENCE}`,
      },
      {
        key: entryOfflineId,
        label: 'Checklist',
        value: `Check ${OFFLINE_REFERENCE}`,
      },
    ])
    expect(target.tables).toEqual([
      {
        id: tableId,
        name: 'Table',
        insertAt: 3,
        columns: [
          { id: nameColId, name: 'Task', type: 'string' },
          { id: linkColId, name: 'Link', type: 'url' },
          { id: refColId, name: 'Ref', type: 'reference' },
        ],
        rows: [
          {
            id: row1Id,
            index: 1,
            cells: [
              { columnId: nameColId, key: cellLaunchKey, value: 'Launch' },
              { columnId: linkColId, key: cellLinkKey, value: 'Docs' },
              {
                columnId: refColId,
                key: cellSecretKey,
                value: REDACTED_REFERENCE,
              },
            ],
          },
          {
            id: row2Id,
            index: 2,
            cells: [
              {
                columnId: nameColId,
                key: tableCellReferenceSection(row2Id, nameColId),
                value: 'Follow-up',
              },
              {
                columnId: linkColId,
                key: tableCellReferenceSection(row2Id, linkColId),
                value: '',
              },
              {
                columnId: refColId,
                key: cellOfflineKey,
                value: OFFLINE_REFERENCE,
              },
            ],
          },
        ],
      },
    ])

    expect(await resolveReferenceValue(targetId, entryPlainId)).toBe(
      'Ship beta <v1>',
    )
    expect(await resolveReferenceValue(targetId, entrySecretId)).toBe(
      `Review ${REDACTED_REFERENCE}`,
    )
    expect(await resolveReferenceValue(targetId, entryOfflineId)).toBe('')
    expect(await resolveReferenceValue(targetId, cellLaunchKey)).toBe('Launch')
    expect(await resolveReferenceValue(targetId, cellLinkKey)).toBe('Docs')
    expect(await resolveReferenceValue(targetId, cellSecretKey)).toBe(
      REDACTED_REFERENCE,
    )
    expect(await resolveReferenceValue(targetId, cellOfflineKey)).toBe('')
    expect(requestSectionCalls).toEqual([])

    updateRichTextReferences('comment:1', [
      { id: targetId, section: entryPlainId, property: null },
      { id: targetId, section: cellLaunchKey, property: null },
      { id: targetId, section: cellOfflineKey, property: null },
    ])
    expect(modesOf.get(targetId)).toEqual({ kind: 'stream' })

    const handlersList = [...(allHandlersOf.get(targetId) ?? [])]
    for (const handler of handlersList) handler.onInitial?.(initialState)
    expect(
      referencesState.referenceValues[referenceValueKey(targetId, entryPlainId)],
    ).toBe('Ship beta <v1>')
    expect(
      referencesState.referenceValues[referenceValueKey(targetId, cellLaunchKey)],
    ).toBe('Launch')
    expect(
      referencesState.referenceValues[
        referenceValueKey(targetId, cellOfflineKey)
      ],
    ).toBeUndefined()

    const cellUpdate = setBlockFields(doc, row1Id, {
      [nameColId]: { type: 'string', value: 'Launch v2' },
    })
    for (const handler of handlersList) handler.onUpdate?.(cellUpdate, null)
    expect(
      referencesState.referenceValues[referenceValueKey(targetId, cellLaunchKey)],
    ).toBe('Launch v2')

    const labelBridge = doc.createLabelBridge(entryPlainId)
    const labelUpdate = labelBridge.editText([0, 0], 4, 0, ' fast', '{}', '[]')
    for (const handler of handlersList) handler.onUpdate?.(labelUpdate, null)
    expect(
      referencesState.referenceValues[referenceValueKey(targetId, entryPlainId)],
    ).toBe('Ship fast beta <v1>')
    labelBridge.free()

    removeRichTextReferences('comment:1')
    handlersOf.clear()
    allHandlersOf.clear()
    routingState.selectedId = targetId
    pageDocumentState.crdt = doc
    updateRichTextReferences('comment:1', [
      { id: targetId, section: entryPlainId, property: null },
      { id: targetId, section: cellLaunchKey, property: null },
    ])
    expect(handlersOf.size).toBe(0)
    expect(
      referencesState.referenceValues[referenceValueKey(targetId, entryPlainId)],
    ).toBe('Ship fast beta <v1>')
    expect(
      referencesState.referenceValues[referenceValueKey(targetId, cellLaunchKey)],
    ).toBe('Launch v2')

    setBlockFields(doc, row1Id, {
      [nameColId]: { type: 'string', value: 'Launch live' },
    })
    notifyCrdtExternalChange(doc, 'local')
    expect(
      referencesState.referenceValues[referenceValueKey(targetId, cellLaunchKey)],
    ).toBe('Launch live')

    removeRichTextReferences('comment:1')
    pageDocumentState.crdt = null
    doc.free()
  })
})
