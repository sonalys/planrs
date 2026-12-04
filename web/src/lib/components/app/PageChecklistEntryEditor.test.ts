import { render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { accessState } from '@/lib/app/access.svelte'
import {
  setBlockChecklistEntryValue,
  setChecklistEntryPage,
} from '@/lib/app/blockChecklists.svelte'
import { checklistEntryEditorState } from '@/lib/app/checklistEntryEditor.svelte'
import {
  pageDocumentState,
  refreshSnapshot,
} from '@/lib/app/pageDocument.svelte'
import { routingState } from '@/lib/app/routing.svelte'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, readBlock, WasmCrdtDocument } from '@/lib/api/wasm'
import type { ChecklistEntryEditor } from '@/lib/models/checklist'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { documentId, newSectionId } from '@/lib/models/ids'
import PageChecklistEntryEditor from './PageChecklistEntryEditor.svelte'

/*
 * FR-CHECK-072: the entry editor offers to stop an entry block pointing at a
 * page only while it points at one, and doing so keeps the label and checked
 * state the entry showed as its own values.
 */

const PAGE = documentId('0190a000-0000-7000-8000-000000000e11')
const POINTED = documentId('0190a000-0000-7000-8000-000000000e12')

let checklist: string
let document: WasmCrdtDocument

/** The open page: one checklist whose `e1` points at a page, `e2` not. */
function openPage(): void {
  checklist = newSectionId()
  document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(
    0,
    JSON.stringify({ id: checklist, type: 'checklist' }),
  )
  document.addBlocks(
    JSON.stringify([
      {
        block: {
          id: 'e1',
          type: 'entry',
          page: { $ref: POINTED, label: 'title', done: 'done' },
        },
        parent: checklist,
      },
      {
        block: { id: 'e2', type: 'entry', checked: false, label: 'Own' },
        parent: checklist,
      },
    ]),
  )
  document.setReference(POINTED, 'properties')
  routingState.selectedId = PAGE
  pageDocumentState.crdt = document
  pageDocumentState.socket = {
    sendUpdate: () => {},
  } as unknown as DocumentSocket
  accessState.pageCanWrite = true
  refreshSnapshot()
  // What the page `e1` points at holds, as its subscription brings it.
  setBlockChecklistEntryValue(checklist, 'e1' as typeof POINTED, 'title', 'Plan', true)
  setBlockChecklistEntryValue(
    checklist,
    'e1' as typeof POINTED,
    'done',
    { type: 'boolean', value: true },
    true,
  )
}

function editing(id: string, targetId: typeof POINTED | null): void {
  const editor: ChecklistEntryEditor = {
    mode: 'edit',
    key: `block:${checklist}:${id}`,
    index: 0,
    entryBlock: id,
    shown: { label: 'Plan', checked: true },
    targetId,
    loading: false,
    fields: [],
    label: targetId ? 'title' : '',
    done: targetId ? 'done' : '',
    newPropertyOpen: false,
    newPropertyName: '',
    error: '',
  }
  checklistEntryEditorState.checklistEntryEditor = editor
}

beforeAll(() => initWasm())

// The panel floats next to its row; jsdom measures nothing.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)

afterEach(() => {
  checklistEntryEditorState.checklistEntryEditor = null
  routingState.selectedId = null
  pageDocumentState.crdt = null
  pageDocumentState.socket = null
})

describe('the entry editor of an entry block', () => {
  // FR-CHECK-072
  it('offers to stop using the page only while the entry points at one, and keeps what it showed', async () => {
    openPage()
    editing('e2', null)
    // The panel stays hidden until it finds the row it floats beside, which
    // nothing draws here, so its buttons are found by their text.
    const { unmount } = render(PageChecklistEntryEditor)
    expect(screen.getByText('Cancel').closest('button')).toBeTruthy()
    expect(screen.queryByText('Stop using page')).toBeNull()
    unmount()

    editing('e1', POINTED)
    render(PageChecklistEntryEditor)
    const button = screen.getByText('Stop using page')
    expect(button.tagName).toBe('BUTTON')
    // A helper of the form, never its submit.
    expect(button.getAttribute('type')).toBe('button')
    await userEvent.click(button)

    expect(readBlock(document, 'e1')?.page ?? null).toBeNull()
    expect(readBlock(document, 'e1')).toMatchObject({
      label: 'Plan',
      checked: true,
    })
    expect(JSON.parse(document.references())).toEqual({})
    expect(checklistEntryEditorState.checklistEntryEditor).toBeNull()
  })

  // FR-CHECK-072: the offer follows the entry, also when it changes
  // elsewhere while the editor is open (another writer, an undo).
  it('takes the offer away once the entry stops pointing at a page elsewhere, and back', async () => {
    openPage()
    editing('e1', POINTED)
    render(PageChecklistEntryEditor)
    expect(screen.getByText('Stop using page').tagName).toBe('BUTTON')

    expect(setChecklistEntryPage('e1', null).sent).toBe(true)
    await tick()
    expect(screen.queryByText('Stop using page')).toBeNull()

    expect(setChecklistEntryPage('e1', { $ref: POINTED, label: 'title', done: 'done' }).sent).toBe(
      true,
    )
    await tick()
    expect(screen.getByText('Stop using page').tagName).toBe('BUTTON')
  })
})
