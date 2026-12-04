import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import { referenceValueKey } from '@/lib/models/references'

/*
 * Requirements: FR-SECTION-121. A referenced value is untrusted: another
 * writer, an import, or a paste may have stored markup with handlers in it.
 * Resolving the label it shows reads that markup in an inert document, so its
 * media never load and its handlers never run on this page.
 */

/** Each subscription's handlers, by document. */
const handlersOf = new Map<string, SocketHandlers>()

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

vi.mock('./access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./access.svelte')>()),
  canReadReference: () => true,
  referenceOfflineUnavailable: () => false,
}))

const { referencesState, updateRichTextReferences, removeRichTextReferences } =
  await import('./references.svelte')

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
