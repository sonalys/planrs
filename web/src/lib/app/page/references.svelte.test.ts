import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { SocketHandlers } from '@/lib/api/socket'
import { listRoot, mapRoot, PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import {
  HEADING_NODE,
  PARAGRAPH_NODE,
  REF_DOC_ATTR,
  REF_NODE,
  SECTION_NODE,
} from '@/lib/editor/storedNames'
import { type DocumentId, newDocumentId, newSectionId } from '@/lib/models/ids'
import {
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'

/*
 * Requirements: FR-SECTION-121, FR-EDITOR-062. A referenced value is untrusted:
 * another writer, an import, or a paste may have stored markup with handlers in
 * it. Resolving the label it shows reads that markup in an inert document, so
 * its media never load and its handlers never run on this page. Loading a
 * Stage-2 reference target reads modern Yjs page sections and formats list and
 * dict properties cleanly without exposing raw JSON or UUIDs.
 */

/** Each subscription's handlers and mode, by document. */
const handlersOf = new Map<string, SocketHandlers>()
const modesOf = new Map<string, unknown>()
const requestSectionCalls: Array<{ id: string; section: string }> = []
const metadataHydrationCalls: string[] = []
const pageStates = new Map<string, Uint8Array>()
const pageDocs = new Map<string, { id: DocumentId; properties: Record<string, unknown> }>()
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
      modesOf.set(this.documentId, this.mode)
    }
    close(): void {
      handlersOf.delete(this.documentId)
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

vi.mock('@/lib/api/pageDeclaration', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/pageDeclaration')>()),
  loadedCopy: () => ({}),
}))

vi.mock('@/lib/api/wasm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/wasm')>()),
  parseSnapshot: () => ({
    properties: {},
    sections: {},
    blocks: [],
  }),
}))

vi.mock('@/lib/app/core/connection.svelte', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/app/core/connection.svelte')>()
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

// An element the page defines runs its code when an element of the page's
// document is made from markup; an inert document makes none of the page's.
customElements.define(
  'x-probe',
  class extends HTMLElement {
    constructor() {
      super()
      ;(globalThis as Pwned).__pwned = 3
    }
  },
)

/** Answer the target's title with a hostile value holding a nested reference. */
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
  afterEach(() => {
    removeRichTextReferences('text')
    handlersOf.clear()
    delete (globalThis as Pwned).__pwned
  })

  // FR-SECTION-121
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
    // A handler would run in a later task (an image's error, a toggle).
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((globalThis as Pwned).__pwned).toBeUndefined()
  })
})

describe('loadReferenceTarget modern page sections and formatting', () => {
  afterEach(() => {
    pageStates.clear()
    pageDocs.clear()
  })

  // FR-EDITOR-062
  it('lists modern Yjs page sections and formats list and dict properties cleanly', async () => {
    const pageId = newDocumentId()
    const linkedId = newDocumentId()
    const headingId = newSectionId()
    const textId = newSectionId()

    const yDoc = new Y.Doc()
    const blocksMap = yDoc.getMap(mapRoot('blocks'))
    const orderList = yDoc.getArray<string>(listRoot('display-order'))
    blocksMap.set(headingId, { id: headingId, type: 'heading', level: 2 })
    blocksMap.set(textId, { id: textId, type: 'text' })
    orderList.push([headingId, textId])
    const body = yDoc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
    const headingSection = new Y.XmlElement(SECTION_NODE)
    headingSection.setAttribute('id', headingId)
    headingSection.setAttribute('kind', 'heading')
    const headingEl = new Y.XmlElement(HEADING_NODE)
    headingEl.setAttribute('level', '2')
    headingEl.insert(0, [new Y.XmlText('Overview')])
    headingSection.insert(0, [headingEl])

    const textSection = new Y.XmlElement(SECTION_NODE)
    textSection.setAttribute('id', textId)
    const paragraphEl = new Y.XmlElement(PARAGRAPH_NODE)
    paragraphEl.insert(0, [new Y.XmlText('Launch timeline notes')])
    textSection.insert(0, [paragraphEl])
    body.insert(0, [headingSection, textSection])

    pageStates.set(pageId, Y.encodeStateAsUpdate(yDoc))
    yDoc.destroy()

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
      { key: headingId, label: 'Heading', value: 'Overview' },
      { key: textId, label: 'Text', value: 'Launch timeline notes' },
    ])
    const related = target.properties.find((prop) => prop.path === 'related')
    const meta = target.properties.find((prop) => prop.path === 'meta')
    expect(related?.value).toBe('Linked Roadmap')
    expect(related?.value).not.toContain('$ref')
    expect(meta?.value).toBe('source: Linked Roadmap')
    expect(meta?.value).not.toContain('{')
  })
})

describe('map block linked location references (FR-MAP-014)', () => {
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

  // FR-MAP-014
  it('streams cross-page coordinates updates live and resolves current-page properties without a socket', () => {
    const currentPage = newDocumentId()
    const remotePage = newDocumentId()
    const mapRemoteId = newSectionId()
    const mapSelfId = newSectionId()

    routingState.selectedId = currentPage
    pageDocumentState.snapshot = {
      shape: null,
      properties: {
        hq: { type: 'coordinates', value: { lat: 52.3702, lng: 4.8952 } },
      },
      sections: {},
      blocks: [
        {
          id: mapRemoteId,
          type: 'map',
          map: {
            lat: 0,
            lng: 0,
            ref: { $ref: remotePage, property: 'venue' },
          },
        },
        {
          id: mapSelfId,
          type: 'map',
          map: {
            lat: 0,
            lng: 0,
            ref: { $ref: currentPage, property: 'hq' },
          },
        },
      ],
    }

    trackPagePropertyReferences()

    // Current-page property resolves immediately from pagePropertiesState without opening a socket.
    expect(handlersOf.has(currentPage)).toBe(false)
    expect(
      referencesState.referenceValues[referenceValueKey(currentPage, null, 'hq')],
    ).toBe('52.3702, 4.8952')

    // Editing current-page property refreshes live.
    pageDocumentState.snapshot = {
      ...pageDocumentState.snapshot,
      properties: {
        hq: { type: 'coordinates', value: { lat: 40.7128, lng: -74.006 } },
      },
    }
    trackPagePropertyReferences()
    expect(
      referencesState.referenceValues[referenceValueKey(currentPage, null, 'hq')],
    ).toBe('40.7128, -74.006')

    // Remote-page property updates live via DocumentSocket onSectionEvent.
    expect(handlersOf.has(remotePage)).toBe(true)
    handlersOf.get(remotePage)?.onSectionEvent?.({
      type: 'section_event',
      document_id: remotePage,
      id: 1,
      section: 'properties',
      present: true,
      value: {
        venue: { type: 'coordinates', value: { lat: 48.8566, lng: 2.3522 } },
      },
    })
    expect(
      referencesState.referenceValues[
        referenceValueKey(remotePage, null, 'venue')
      ],
    ).toBe('48.8566, 2.3522')
  })

  // FR-MAP-014, FR-MAP-015
  it('marks unreadable and offline map location targets as redacted or offline', () => {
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
          type: 'map',
          map: {
            lat: 0,
            lng: 0,
            ref: { $ref: deniedPage, property: 'location' },
          },
        },
        {
          id: newSectionId(),
          type: 'map',
          map: {
            lat: 0,
            lng: 0,
            ref: { $ref: offlinePage, property: 'location' },
          },
        },
      ],
    }

    trackPagePropertyReferences()

    expect(handlersOf.size).toBe(0)
    expect(
      referencesState.referenceValues[
        referenceValueKey(deniedPage, null, 'location')
      ],
    ).toBe(REDACTED_REFERENCE)
    expect(
      referencesState.referenceValues[
        referenceValueKey(offlinePage, null, 'location')
      ],
    ).toBe(OFFLINE_REFERENCE)
  })
})

describe('poll block linked deadline references (FR-POLL-017)', () => {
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

  // FR-POLL-017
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

    // Current-page date property resolves immediately without opening a socket.
    expect(handlersOf.has(currentPage)).toBe(false)
    expect(
      referencesState.referenceValues[
        referenceValueKey(currentPage, null, 'due')
      ],
    ).toBe('2026-12-20')

    // Editing current-page property refreshes live.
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

    // Remote-page property updates live via DocumentSocket onSectionEvent.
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

  // FR-POLL-017, FR-POLL-018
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
  afterEach(() => {
    stopReferenceValueSubscriptions()
    removeRichTextReferences('comment:1')
    handlersOf.clear()
    modesOf.clear()
    requestSectionCalls.length = 0
    metadataHydrationCalls.length = 0
    pageStates.clear()
    pageDocs.clear()
    documentsState.documents = []
    routingState.selectedId = null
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
    const doc = new Y.Doc()
    const blocksMap = doc.getMap(mapRoot('blocks'))
    const orderList = doc.getArray<string>(listRoot('display-order'))
    blocksMap.set(sectionId, { id: sectionId, type: 'heading', level: 2 })
    orderList.push([sectionId])
    const body = doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
    const section = new Y.XmlElement(SECTION_NODE)
    section.setAttribute('id', sectionId)
    section.setAttribute('kind', 'heading')
    const heading = new Y.XmlElement(HEADING_NODE)
    heading.setAttribute('level', '2')
    heading.insert(0, [new Y.XmlText(text)])
    section.insert(0, [heading])
    body.insert(0, [section])
    const state = Y.encodeStateAsUpdate(doc)
    doc.destroy()
    return state
  }

  // FR-EDITOR-072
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

  // FR-EDITOR-072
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

    const remoteDoc = new Y.Doc()
    const blocksMap = remoteDoc.getMap(mapRoot('blocks'))
    const orderList = remoteDoc.getArray<string>(listRoot('display-order'))
    blocksMap.set(sectionId, { id: sectionId, type: 'heading', level: 2 })
    orderList.push([sectionId])
    const body = remoteDoc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
    const section = new Y.XmlElement(SECTION_NODE)
    section.setAttribute('id', sectionId)
    section.setAttribute('kind', 'heading')
    const heading = new Y.XmlElement(HEADING_NODE)
    heading.setAttribute('level', '2')
    const headingText = new Y.XmlText('Initial heading <ok>')
    heading.insert(0, [headingText])
    section.insert(0, [heading])
    body.insert(0, [section])

    const sectionHandlers = handlersOf.get(sectionTargetId)
    expect(sectionHandlers).toBeDefined()
    sectionHandlers?.onInitial?.(Y.encodeStateAsUpdate(remoteDoc))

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

    // Live CRDT update on the referenced heading updates the reference immediately.
    let captured: Uint8Array | null = null
    remoteDoc.on('update', (bytes: Uint8Array) => {
      captured = bytes
    })
    headingText.insert(headingText.length, ' updated')
    if (!captured) throw new Error('CRDT update not captured')
    sectionHandlers?.onUpdate?.(captured, null)

    expect(
      referencesState.referenceValues[
        referenceValueKey(sectionTargetId, sectionId)
      ],
    ).toBe('Initial heading <ok> updated')
    remoteDoc.destroy()
  })

  // FR-EDITOR-072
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

    // Reconnecting / access change clears refused state and retries subscription.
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

  // FR-EDITOR-072, FR-ACCESS-013: 2-hop modern text:body section references redact
  // unreadable nested references and never persist [Not available offline].
  it('redacts unreadable nested references and guards offline nested targets in modern text:body sections', async () => {
    const outerId = newDocumentId()
    const secretId = newDocumentId()
    const offlineId = newDocumentId()
    const deniedBlockId = newSectionId()
    const offlineBlockId = newSectionId()

    accessOverrides.canRead = (id) => id !== secretId && id !== offlineId
    accessOverrides.offlineUnavailable = (id) => id === offlineId

    const yDoc = new Y.Doc()
    const blocksMap = yDoc.getMap(mapRoot('blocks'))
    const orderList = yDoc.getArray<string>(listRoot('display-order'))
    blocksMap.set(deniedBlockId, { id: deniedBlockId, type: 'text' })
    blocksMap.set(offlineBlockId, { id: offlineBlockId, type: 'text' })
    orderList.push([deniedBlockId, offlineBlockId])
    const body = yDoc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))

    const deniedSection = new Y.XmlElement(SECTION_NODE)
    deniedSection.setAttribute('id', deniedBlockId)
    const deniedP = new Y.XmlElement(PARAGRAPH_NODE)
    const deniedRef = new Y.XmlElement(REF_NODE)
    deniedRef.setAttribute(REF_DOC_ATTR, secretId)
    deniedRef.setAttribute('label', 'Top Secret Salary Sheet')
    deniedP.insert(0, [new Y.XmlText('See '), deniedRef])
    deniedSection.insert(0, [deniedP])

    const offlineSection = new Y.XmlElement(SECTION_NODE)
    offlineSection.setAttribute('id', offlineBlockId)
    const offlineP = new Y.XmlElement(PARAGRAPH_NODE)
    const offlineRef = new Y.XmlElement(REF_NODE)
    offlineRef.setAttribute(REF_DOC_ATTR, offlineId)
    offlineRef.setAttribute('label', 'Remote Spec')
    offlineP.insert(0, [new Y.XmlText('Read '), offlineRef])
    offlineSection.insert(0, [offlineP])

    body.insert(0, [deniedSection, offlineSection])
    const state = Y.encodeStateAsUpdate(yDoc)
    yDoc.destroy()
    pageStates.set(outerId, state)

    // Stage 2 preview shows [Redacted] for denied and [Not available offline] for offline.
    const target = await loadReferenceTarget(outerId)
    expect(target.sections).toEqual([
      { key: deniedBlockId, label: 'Text', value: `See ${REDACTED_REFERENCE}` },
      {
        key: offlineBlockId,
        label: 'Text',
        value: `Read ${OFFLINE_REFERENCE}`,
      },
    ])

    // Stored resolution redacts denied targets and omits offline placeholder (FR-ACCESS-013).
    expect(await resolveReferenceValue(outerId, deniedBlockId)).toBe(
      `See ${REDACTED_REFERENCE}`,
    )
    expect(await resolveReferenceValue(outerId, offlineBlockId)).toBe('')

    // Live subscription redacts denied nested ref and never writes OFFLINE_REFERENCE.
    updateRichTextReferences('comment:1', [
      { id: outerId, section: deniedBlockId, property: null },
    ])
    handlersOf.get(outerId)?.onInitial?.(state)
    expect(
      referencesState.referenceValues[referenceValueKey(outerId, deniedBlockId)],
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
})
