import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { SocketHandlers } from '@/lib/api/socket'
import { listRoot, mapRoot, PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import { HEADING_NODE, PARAGRAPH_NODE, SECTION_NODE } from '@/lib/editor/storedNames'
import { type DocumentId, newDocumentId, newSectionId } from '@/lib/models/ids'
import { referenceValueKey } from '@/lib/models/page/references'

/*
 * Requirements: FR-SECTION-121, FR-EDITOR-062. A referenced value is untrusted:
 * another writer, an import, or a paste may have stored markup with handlers in
 * it. Resolving the label it shows reads that markup in an inert document, so
 * its media never load and its handlers never run on this page. Loading a
 * Stage-2 reference target reads modern Yjs page sections and formats list and
 * dict properties cleanly without exposing raw JSON or UUIDs.
 */

/** Each subscription's handlers, by document. */
const handlersOf = new Map<string, SocketHandlers>()
const pageStates = new Map<string, Uint8Array>()
const pageDocs = new Map<string, { id: DocumentId; properties: Record<string, unknown> }>()

vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    constructor(
      readonly documentId: string,
      _mode: unknown,
      readonly handlers: SocketHandlers,
    ) {}
    connect(): void {
      handlersOf.set(this.documentId, this.handlers)
    }
    close(): void {
      handlersOf.delete(this.documentId)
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
  canReadReference: () => true,
  referenceOfflineUnavailable: () => false,
}))

const {
  loadReferenceTarget,
  referencesState,
  updateRichTextReferences,
  removeRichTextReferences,
} = await import('./references.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')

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
