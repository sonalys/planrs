import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import {
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'

/*
 * Requirements: FR-ACCESS-013. The label a reference resolves to is stored in
 * the page by the editor, so a label that holds a nested reference whose
 * target is not available offline must never be produced: the placeholder
 * would be saved, synced, and copied with it. A nested target the device
 * denies still shows as redacted inside the label.
 */

/** Each subscription's handlers, by document. */
const handlersOf = new Map<string, SocketHandlers>()
/** Targets the device's access model lets the member read. */
const readable = new Set<string>()
/** Targets the device knows nothing of while offline. */
const offline = new Set<string>()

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

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/access.svelte')>()),
  canReadReference: (id: DocumentId) => readable.has(id),
  referenceOfflineUnavailable: (id: DocumentId) => offline.has(id),
}))

const { referencesState, updateRichTextReferences, removeRichTextReferences } =
  await import('./references.svelte')

/** Answer the outer target's title with a value holding a nested reference. */
function answerTitle(outer: DocumentId, inner: DocumentId): void {
  handlersOf.get(outer)?.onSectionEvent?.({
    type: 'section_event',
    document_id: outer,
    id: 1,
    section: 'title',
    present: true,
    value: `<p>Plan for <span data-doc-ref="${inner}">old</span></p>`,
  })
}

describe('nested reference labels', () => {
  afterEach(() => {
    removeRichTextReferences('text')
    readable.clear()
    offline.clear()
    handlersOf.clear()
  })

  // FR-ACCESS-013
  it('never resolves a label holding a nested target not available offline', () => {
    const outer = newDocumentId()
    const inner = newDocumentId()
    readable.add(outer)
    offline.add(inner)
    updateRichTextReferences('text', [{ id: outer, section: 'title', property: null }])
    answerTitle(outer, inner)

    const label = referencesState.referenceValues[referenceValueKey(outer, 'title')]
    expect(label).toBeUndefined()
    // The nested target's own value is the bare placeholder, which the editor
    // draws but never stores; no label carries it inside other text.
    expect(referencesState.referenceValues[referenceValueKey(inner, null)]).toBe(
      OFFLINE_REFERENCE,
    )
    for (const value of Object.values(referencesState.referenceValues)) {
      if (value === OFFLINE_REFERENCE) continue
      expect(value).not.toContain(OFFLINE_REFERENCE)
    }
  })

  // FR-ACCESS-013, FR-ACCESS-014
  it('redacts a nested target the device denies inside the label', () => {
    const outer = newDocumentId()
    const inner = newDocumentId()
    readable.add(outer)
    updateRichTextReferences('text', [{ id: outer, section: 'title', property: null }])
    answerTitle(outer, inner)

    expect(referencesState.referenceValues[referenceValueKey(outer, 'title')]).toBe(
      `Plan for ${REDACTED_REFERENCE}`,
    )
  })
})
