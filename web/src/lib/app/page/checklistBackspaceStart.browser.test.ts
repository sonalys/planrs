import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import PageBody from '@/lib/components/app/PageBody.svelte'
import WindowEvents from '@/lib/components/app/WindowEvents.svelte'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { documentId, newSectionId } from '@/lib/models/ids'
import { accessState } from '@/lib/app/core/access.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { checklistEntriesState } from './checklistEntries.svelte'
import {
  createCollaboration,
  destroyCollaboration,
} from './pageCollaboration.svelte'
import { pageDocumentState, refreshSnapshot } from './pageDocument.svelte'
import { clearPageHistory } from './pageHistory'
import { pageSectionsState } from './pageSections.svelte'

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

const PAGE = documentId('0190a000-0000-7000-8000-000000000f01')

interface TestEntry {
  id: string
  label: string
  richText?: string
  checked?: boolean
  indent?: number
}

function openPage(
  checklistId: string,
  items: TestEntry[],
  beforeBlocks: Array<Record<string, unknown>> = [],
): { document: WasmCrdtDocument } {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  let index = 0
  for (const block of beforeBlocks) {
    document.insertPageBlock(index, JSON.stringify(block))
    index += 1
  }
  document.insertPageBlock(
    index,
    JSON.stringify({ id: checklistId, type: 'checklist' }),
  )
  document.addBlocks(
    JSON.stringify(
      items.map(({ id, label, richText, checked = false, indent }) => ({
        block: {
          id,
          type: 'entry',
          checked,
          label,
          ...(indent ? { indent } : {}),
        },
        parent: checklistId,
        ...(richText !== undefined ? { label: richText } : {}),
      })),
    ),
  )
  const socket = {
    sendUpdate: () => {},
    sendAwareness: () => {},
    requestAwareness: () => {},
  } as unknown as DocumentSocket
  routingState.selectedId = PAGE
  pageDocumentState.crdt = document
  pageDocumentState.socket = socket
  accessState.pageCanWrite = true
  accessState.pageSchemaBlocked = false
  accessState.pageSnapshotReadOnly = false
  accessState.accessControl = null
  checklistEntriesState.checklistDraft = null
  clearPageHistory()
  createCollaboration(document, 0, socket)
  refreshSnapshot()
  return { document }
}

function caretTextOffset(container: HTMLElement): number | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
    return null
  }
  const range = selection.getRangeAt(0)
  if (!container.contains(range.startContainer)) return null
  const prefix = document.createRange()
  prefix.selectNodeContents(container)
  prefix.setEnd(range.startContainer, range.startOffset)
  return prefix.toString().length
}

async function waitForChecklistEditors(
  container: HTMLElement,
  expectedCount: number,
): Promise<HTMLElement[]> {
  return waitFor(() => {
    const editors = [
      ...container.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ]
    expect(editors).toHaveLength(expectedCount)
    return editors
  })
}

async function waitForFlowSection(
  container: HTMLElement,
  sectionId: string,
): Promise<HTMLElement> {
  return waitFor(() => {
    const section = container.querySelector<HTMLElement>(
      `section[data-section-id="${CSS.escape(sectionId)}"]`,
    )
    if (!section) throw new Error(`missing section ${sectionId}`)
    return section
  })
}

beforeAll(() => initWasm())

afterEach(() => {
  cleanup()
  destroyCollaboration()
  clearPageHistory()
  checklistEntriesState.checklistDraft = null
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

describe('checklist first entry Backspace at pos 0 in live PageBody', () => {
  it('converts the first entry of a multi-entry checklist into its own text block and supports keyboard undo/redo', async () => {
    const checklistId = newSectionId()
    const introId = newSectionId()
    const { document } = openPage(
      checklistId,
      [
        { id: 'e1', label: 'Buy milk' },
        { id: 'e2', label: 'Oat milk', indent: 1 },
      ],
      [{ id: introId, type: 'text', value: '<p>Intro</p>' }],
    )
    render(WindowEvents)
    const { container } = render(PageBody)

    const editors = await waitForChecklistEditors(container, 2)
    await userEvent.click(editors[0] as HTMLElement)
    await userEvent.keyboard('{Home}{Backspace}')

    await waitFor(() =>
      expect(pageSectionsState.pageSections.map((s) => s.type)).toEqual([
        'text',
        'text',
        'checklist',
      ]),
    )
    const convertedId = pageSectionsState.pageSections[1]?.id as string
    const convertedEl = await waitForFlowSection(container, convertedId)
    expect(convertedEl.textContent).toBe('Buy milk')
    const introEl = await waitForFlowSection(container, introId)
    expect(introEl.textContent).toBe('Intro')
    expect(readBlocksInside(document, checklistId).map((e) => e.id)).toEqual([
      'e2',
    ])
    expect(readBlocksInside(document, checklistId)[0]?.indent ?? 0).toBe(0)
    await waitFor(() => expect(caretTextOffset(convertedEl)).toBe(0))

    await userEvent.keyboard('{Control>}z{/Control}')

    await waitFor(() =>
      expect(pageSectionsState.pageSections.map((s) => s.id)).toEqual([
        introId,
        checklistId,
      ]),
    )
    expect(readBlocksInside(document, checklistId).map((e) => e.id)).toEqual([
      'e1',
      'e2',
    ])
    expect(readBlocksInside(document, checklistId)[1]?.indent).toBe(1)
    const restoredEditors = await waitForChecklistEditors(container, 2)
    await waitFor(() =>
      expect(caretTextOffset(restoredEditors[0] as HTMLElement)).toBe(0),
    )

    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')

    await waitFor(() =>
      expect(pageSectionsState.pageSections.map((s) => s.type)).toEqual([
        'text',
        'text',
        'checklist',
      ]),
    )
    const redoneEl = await waitForFlowSection(container, convertedId)
    expect(redoneEl.textContent).toBe('Buy milk')
    expect(readBlocksInside(document, checklistId).map((e) => e.id)).toEqual([
      'e2',
    ])
  })

  it('removes the checklist block when the only entry is converted, preserves rich text, and supports undo/redo across subsequent typing', async () => {
    const checklistId = newSectionId()
    const richXml = '<rich-text v="1"><p><b>Only</b> task</p></rich-text>'
    const { document } = openPage(checklistId, [
      { id: 'e1', label: 'Only task', richText: richXml, checked: true },
    ])
    render(WindowEvents)
    const { container } = render(PageBody)

    const [onlyEditor] = await waitForChecklistEditors(container, 1)
    await userEvent.click(onlyEditor as HTMLElement)
    await userEvent.keyboard('{Home}{Backspace}')

    await waitFor(() => expect(readBlock(document, checklistId)).toBeNull())
    expect(pageSectionsState.pageSections).toHaveLength(1)
    expect(pageSectionsState.pageSections[0]?.type).toBe('text')
    const convertedId = pageSectionsState.pageSections[0]?.id as string
    const convertedEl = await waitForFlowSection(container, convertedId)
    expect(convertedEl.textContent).toBe('Only task')
    expect(convertedEl.querySelector('strong')?.textContent).toBe('Only')
    await waitFor(() => expect(caretTextOffset(convertedEl)).toBe(0))

    await userEvent.keyboard('!')
    await waitFor(() => expect(convertedEl.textContent).toBe('!Only task'))

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(convertedEl.textContent).toBe('Only task'))
    expect(readBlock(document, checklistId)).toBeNull()

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(readBlock(document, checklistId)).not.toBeNull())
    expect(pageSectionsState.pageSections.map((s) => s.id)).toEqual([
      checklistId,
    ])
    expect(readBlocksInside(document, checklistId)[0]?.checked).toBe(true)
    expect(readLabelRichText(document, 'e1')).toBe(richXml)
    const [restoredEditor] = await waitForChecklistEditors(container, 1)
    await waitFor(() =>
      expect(caretTextOffset(restoredEditor as HTMLElement)).toBe(0),
    )

    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')
    await waitFor(() => expect(readBlock(document, checklistId)).toBeNull())
    const redoneEl = await waitForFlowSection(container, convertedId)
    expect(redoneEl.textContent).toBe('Only task')
    expect(redoneEl.querySelector('strong')?.textContent).toBe('Only')
  })

  it('does not convert when caret is not at pos 0 or when on a non-first entry', async () => {
    const checklistId = newSectionId()
    const { document } = openPage(checklistId, [
      { id: 'e1', label: 'Alpha' },
      { id: 'e2', label: 'Beta' },
    ])
    render(WindowEvents)
    const { container } = render(PageBody)

    const editors = await waitForChecklistEditors(container, 2)
    await userEvent.click(editors[0] as HTMLElement)
    await userEvent.keyboard('{End}{Backspace}')

    await waitFor(() =>
      expect((editors[0] as HTMLElement).textContent).toBe('Alph'),
    )
    expect(pageSectionsState.pageSections.map((s) => s.id)).toEqual([
      checklistId,
    ])
    expect(readBlocksInside(document, checklistId)).toHaveLength(2)

    await userEvent.click(editors[1] as HTMLElement)
    await userEvent.keyboard('{Home}{Backspace}')

    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(pageSectionsState.pageSections.map((s) => s.id)).toEqual([
      checklistId,
    ])
    expect(readBlocksInside(document, checklistId)).toHaveLength(2)
    expect((editors[1] as HTMLElement).textContent).toBe('Beta')

    await userEvent.click(editors[0] as HTMLElement)
    await userEvent.keyboard('{Home}')
    await waitFor(() =>
      expect(caretTextOffset(editors[0] as HTMLElement)).toBe(0),
    )
    await userEvent.keyboard('{Shift>}{ArrowRight}{ArrowRight}{/Shift}')
    await waitFor(() => expect(window.getSelection()?.toString()).toBe('Al'))
    await userEvent.keyboard('{Backspace}')

    await waitFor(() =>
      expect((editors[0] as HTMLElement).textContent).toBe('ph'),
    )
    expect(pageSectionsState.pageSections.map((s) => s.id)).toEqual([
      checklistId,
    ])
  })

  it('converts a draft on a new empty checklist to a text block on Backspace at pos 0 and restores it on undo', async () => {
    const checklistId = newSectionId()
    const { document } = openPage(checklistId, [])
    checklistEntriesState.checklistDraft = {
      key: 'draft:fresh',
      label: '',
      creating: false,
      afterTargetId: null,
      indent: 0,
      sectionId: checklistId,
    }
    render(WindowEvents)
    const { container } = render(PageBody)

    const [draftEditor] = await waitForChecklistEditors(container, 1)
    await userEvent.click(draftEditor as HTMLElement)
    await userEvent.keyboard('Draft task{Home}{Backspace}')

    await waitFor(() => expect(readBlock(document, checklistId)).toBeNull())
    expect(checklistEntriesState.checklistDraft).toBeNull()
    const convertedId = pageSectionsState.pageSections[0]?.id as string
    const convertedEl = await waitForFlowSection(container, convertedId)
    expect(convertedEl.textContent).toBe('Draft task')
    await waitFor(() => expect(caretTextOffset(convertedEl)).toBe(0))

    await userEvent.keyboard('{Control>}z{/Control}')

    await waitFor(() => expect(readBlock(document, checklistId)).not.toBeNull())
    const [restoredDraft] = await waitForChecklistEditors(container, 1)
    expect(restoredDraft?.textContent).toBe('Draft task')
    await waitFor(() =>
      expect(caretTextOffset(restoredDraft as HTMLElement)).toBe(0),
    )

    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')

    await waitFor(() => expect(readBlock(document, checklistId)).toBeNull())
    const redoneEl = await waitForFlowSection(container, convertedId)
    expect(redoneEl.textContent).toBe('Draft task')
  })
})
