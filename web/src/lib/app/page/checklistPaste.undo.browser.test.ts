import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  parseSnapshot,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import WindowEvents from '@/lib/components/app/WindowEvents.svelte'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { documentId, newSectionId } from '@/lib/models/ids'
import { accessState } from '@/lib/app/core/access.svelte'
import { blockChecklistItems } from './blockChecklists.svelte'
import { pasteChecklistEntries, pasteChecklistSection } from './checklistPaste'
import { pageDocumentState, refreshSnapshot } from './pageDocument.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

/*
 * FR-CHECK-011, FR-CHECK-043, FR-CHECK-041 (DR-0060): a paste of entries
 * into a checklist of entry blocks, and a paste of entries into the page
 * text that makes a checklist block, is one step of the page's history:
 * Ctrl+Z, pressed on the page or in a text field, takes the whole paste
 * away at once and nothing else; Ctrl+Shift+Z puts it back.
 */

// Nothing here reads another document: subscriptions answer nothing.
vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    connect(): void {}
    close(): void {}
    waitForInitial(): Promise<Uint8Array> {
      return Promise.reject(new Error('Document not found'))
    }
  }
  return { ...original, DocumentSocket: FakeDocumentSocket }
})
vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: () => Promise.reject(new Error('Document not found')),
}))

const PAGE = documentId('0190a000-0000-7000-8000-000000000d01')

/**
 * Opens a page holding one checklist block with the entries `labels` (ids
 * `e1`, `e2`, ...), as the device that holds it does.
 */
function openChecklistPage(
  checklist: string,
  labels: string[],
): { document: WasmCrdtDocument; sent: Uint8Array[] } {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(
    0,
    JSON.stringify({ id: checklist, type: 'checklist' }),
  )
  document.addBlocks(
    JSON.stringify(
      labels.map((label, at) => ({
        block: { id: `e${at + 1}`, type: 'entry', checked: false, label },
        parent: checklist,
      })),
    ),
  )
  const sent: Uint8Array[] = []
  routingState.selectedId = PAGE
  pageDocumentState.crdt = document
  pageDocumentState.socket = {
    sendUpdate: (update: Uint8Array) => sent.push(update),
  } as unknown as DocumentSocket
  accessState.pageCanWrite = true
  refreshSnapshot()
  return { document, sent }
}

/** The step a write records once its answer is in. */
function recorded(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Where Ctrl+Z is pressed: the page itself, or a text field on it. */
const PLACES = ['the page', 'a text field'] as const

/** Puts focus where Ctrl+Z is pressed. */
async function focusOn(place: (typeof PLACES)[number]): Promise<void> {
  if (place === 'the page') {
    ;(globalThis.document.activeElement as HTMLElement | null)?.blur()
    return
  }
  const { container } = render(RichTextEditor, { value: '<p>Notes</p>' })
  const field = await waitFor(() => {
    const editor = container.querySelector<HTMLElement>('.rich-text-content')
    if (!editor) throw new Error('the text field is not drawn yet')
    return editor
  })
  field.focus()
  await waitFor(() => expect(globalThis.document.activeElement).toBe(field))
}

beforeAll(() => initWasm())

afterEach(() => {
  cleanup()
  routingState.selectedId = null
  pageDocumentState.crdt = null
  pageDocumentState.socket = null
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  }
})

describe('undoing a paste of checklist entries with the keyboard', () => {
  for (const place of PLACES) {
    // FR-CHECK-043, FR-CHECK-011
    it(`takes away entries pasted into a checklist of entry blocks in one step, from ${place}`, async () => {
      render(WindowEvents)
      const checklist = newSectionId()
      const { document } = openChecklistPage(checklist, [
        '<p>One</p>',
        '<p>Two</p>',
      ])
      const labels = () =>
        readBlocksInside(document, checklist).map((entry) => entry.label)
      const receiving = blockChecklistItems(checklist).find(
        (item) => item.targetId === 'e1',
      )
      if (!receiving) throw new Error('no row for e1')

      pasteChecklistEntries(
        receiving,
        [
          { html: '<p>Copied <strong>a</strong></p>', text: 'Copied a' },
          { html: '<p>Copied b</p>', text: 'Copied b', indent: 1 },
          { html: '<p>Copied c</p>', text: 'Copied c' },
        ],
        checklist,
      )
      await recorded()
      const pasted = labels()
      const pastedIds = readBlocksInside(document, checklist).map((entry) => entry.id)
      const richCopied = '<rich-text v="1"><p>Copied <b>a</b></p></rich-text>'
      expect(pasted).toEqual([
        '<p>One</p>',
        'Copied a',
        'Copied b',
        'Copied c',
        '<p>Two</p>',
      ])
      expect(readLabelRichText(document, pastedIds[1] ?? '')).toBe(richCopied)

      await focusOn(place)
      await userEvent.keyboard('{Control>}z{/Control}')

      await waitFor(() =>
        expect(labels()).toEqual(['<p>One</p>', '<p>Two</p>']),
      )
      expect(readLabelRichText(document, pastedIds[1] ?? '')).toBeUndefined()
      await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')
      await waitFor(() => expect(labels()).toEqual(pasted))
      expect(readLabelRichText(document, pastedIds[1] ?? '')).toBe(richCopied)
    })

    // FR-CHECK-041, FR-CHECK-011
    it(`takes away a checklist pasted into the page text with its entries in one step, from ${place}`, async () => {
      render(WindowEvents)
      const first = newSectionId()
      const { document } = openChecklistPage(first, ['<p>One</p>'])
      const top = () =>
        parseSnapshot(document).blocks?.map((block) => block.id) ?? []

      pasteChecklistSection(first, [
        { html: '<p><strong>Pack</strong></p>', text: 'Pack' },
        { html: '<p>Plan</p>', text: 'Plan', indent: 1 },
      ])
      await recorded()
      const [, pasted] = top()
      expect(top()).toHaveLength(2)
      const entries = readBlocksInside(document, pasted ?? '')
      const richPack = '<rich-text v="1"><p><b>Pack</b></p></rich-text>'
      expect(entries).toHaveLength(2)
      expect(readLabelRichText(document, entries[0]?.id ?? '')).toBe(richPack)

      await focusOn(place)
      await userEvent.keyboard('{Control>}z{/Control}')

      await waitFor(() => expect(top()).toEqual([first]))
      expect(readBlocksInside(document, pasted ?? '')).toEqual([])
      expect(readLabelRichText(document, entries[0]?.id ?? '')).toBeUndefined()
      expect(readBlocksInside(document, first)).toHaveLength(1)
      await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')
      await waitFor(() => expect(top()).toEqual([first, pasted]))
      expect(readBlocksInside(document, pasted ?? '')).toHaveLength(2)
      expect(readLabelRichText(document, entries[0]?.id ?? '')).toBe(richPack)
    })
  }
})
