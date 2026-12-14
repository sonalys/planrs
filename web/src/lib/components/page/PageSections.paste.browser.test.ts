import { render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import {
  imageUploadState,
  pasteImageFiles,
} from '@/lib/app/page/imageUpload.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  CHECKLIST_CLIPBOARD_MIME,
  serializeChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import { packClipboardHtml } from '@/lib/editor/clipboardCommands'
import {
  PAGE_CLIPBOARD_MIME,
  serializePageClipboard,
} from '@/lib/editor/pageClipboard'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import {
  documentId,
  newDocumentId,
  newRowId,
  newSectionId,
  tryColumnId,
  type ColumnId,
} from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import PageStructureHarness from '@/test/PageStructureHarness.svelte'

const PAGE = documentId('0190a000-0000-7000-8000-0000000000e1')

let blocks: PageSectionEntry[] = []
let uploads: URL[] = []
const fetchFromNetwork = globalThis.fetch

beforeEach(() => {
  routingState.selectedId = PAGE
  blocks = []
  uploads = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href)
      if (!url.pathname.startsWith('/api/blobs')) {
        return fetchFromNetwork(input, init)
      }
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(await png('stored.png'), {
          headers: { 'Content-Type': 'image/png' },
        })
      }
      uploads.push(url)
      return new Response(
        JSON.stringify({
          id: newDocumentId(),
          name: url.searchParams.get('name'),
          media_type: 'image/png',
          size: 3,
          sha256: 'ab',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      )
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  routingState.selectedId = null
})

async function png(name: string): Promise<File> {
  const canvas = document.createElement('canvas')
  canvas.width = 3
  canvas.height = 2
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/png'),
  )
  if (!blob) throw new Error('no image')
  return new File([blob], name, { type: 'image/png' })
}

function transfer(files: File[], text?: string, html?: string): DataTransfer {
  const data = new DataTransfer()
  for (const file of files) data.items.add(file)
  if (text !== undefined) data.setData('text/plain', text)
  if (html !== undefined) data.setData('text/html', html)
  return data
}

function paste(target: Element, data: DataTransfer): ClipboardEvent {
  const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: data })
  target.dispatchEvent(event)
  return event
}

const checklist = newSectionId()
const table = newSectionId()
const canvas = newSectionId()

function entries(labels: string[]): ChecklistItemState[] {
  return labels.map((label, index) => ({
    key: `block:${checklist}:${index}`,
    index,
    indent: 0,
    targetId: documentId(`0190a000-0000-7000-8000-0000000000f${index}`),
    mapping: { label: 'title', done: 'done' },
    values: {},
    labelIsProperty: false,
    label: `<p>${label}</p>`,
    done: false,
    loaded: true,
    status: 'live',
  }))
}

function setup(): HTMLElement {
  const text = (value: string): PageSectionEntry => ({
    id: newSectionId(),
    type: 'text',
    value,
  })
  const { container } = render(PageStructureHarness, {
    sections: [
      text('<p>Before</p>'),
      { id: checklist, type: 'checklist' },
      {
        id: table,
        type: 'table',
      },
      { id: canvas, type: 'canvas' },
      text('<p>After</p>'),
    ],
    lists: { [checklist]: entries(['first entry', 'second entry']) },
    tableConfigs: {
      [table]: {
        columns: [
          {
            id: tryColumnId('0190a000-0000-7000-8000-0000000000e2') as ColumnId,
            name: 'Title',
            type: 'string',
          },
        ],
        rows: [{ id: newRowId(), cells: {} }],
      },
    },
    onBlocks: (next: PageSectionEntry[]) => {
      blocks = next
    },
    onPasteImageFiles: pasteImageFiles,
    imageUploads: () => imageUploadState.uploading,
  })
  return container
}

function kinds(): string[] {
  return blocks.map((block) =>
    block.type === 'text'
      ? `text ${block.value?.replace(/<[^>]+>/g, '') ?? ''}`
      : block.type === 'image'
        ? `image ${block.image?.alt ?? ''}`
        : block.type,
  )
}

function within<T extends Element>(
  container: HTMLElement,
  selector: string,
): Promise<T> {
  return waitFor(() => {
    const found = container.querySelector<T>(selector)
    if (!found) throw new Error(`${selector} missing`)
    return found
  })
}

async function standIn(
  container: HTMLElement,
  block: string,
  make: () => HTMLElement,
): Promise<HTMLElement> {
  const holder = await within<HTMLElement>(
    container,
    `[data-page-section="${block}"] :is(td:not(.table-tools-cell), .page-block-content)`,
  )
  const element = make()
  element.tabIndex = 0
  holder.append(element)
  return element
}

function checkbox(container: HTMLElement): Promise<HTMLInputElement> {
  return within(
    container,
    `[data-page-section="${checklist}"] .check-row input[type="checkbox"]`,
  )
}

describe('pasting on a page while a block has focus', () => {
  it('adds a pasted image right after a checklist whose checkbox has focus', async () => {
    const container = setup()
    const box = await checkbox(container)
    box.focus()
    expect(document.activeElement).toBe(box)

    const event = paste(box, transfer([await png('shot.png')]))

    expect(event.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(kinds()).toEqual([
        'text Before',
        'checklist',
        'image shot',
        'table',
        'canvas',
        'text After',
      ]),
    )
    expect(uploads).toHaveLength(1)
  })
  it('leaves copied checklist entries to the checklist whose checkbox has focus', async () => {
    const container = setup()
    const box = await checkbox(container)
    box.focus()
    const copied = serializeChecklistClipboard([
      { html: '<p>copied entry</p>', text: 'copied entry' },
    ])

    const event = paste(
      box,
      transfer(
        [],
        'copied entry',
        packClipboardHtml('<p>copied entry</p>', {
          [CHECKLIST_CLIPBOARD_MIME]: copied,
        }),
      ),
    )
    expect(event.defaultPrevented).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(blocks).toEqual([])
    expect(
      container.querySelectorAll(
        `[data-page-section="${checklist}"] .check-row`,
      ),
    ).toHaveLength(2)
    expect(container.textContent).not.toContain('copied entry')
  })
  it('adds a pasted image right after a table whose cell is selected', async () => {
    const container = setup()
    const cell = await standIn(container, table, () => {
      const element = document.createElement('div')
      element.className = 'table-cell'
      element.setAttribute('role', 'button')
      return element
    })
    cell.focus()
    expect(document.activeElement).toBe(cell)
    expect(cell.isContentEditable).toBe(false)

    const event = paste(cell, transfer([await png('shot.png')]))

    expect(event.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(kinds()).toEqual([
        'text Before',
        'checklist',
        'table',
        'image shot',
        'canvas',
        'text After',
      ]),
    )
  })
  it('adds a pasted image right after a canvas that has focus', async () => {
    const container = setup()
    const surface = await standIn(container, canvas, () => {
      const element = document.createElement('div')
      element.setAttribute('role', 'application')
      element.setAttribute('aria-label', 'Canvas')
      return element
    })
    surface.focus()
    expect(document.activeElement).toBe(surface)

    const event = paste(surface, transfer([await png('shot.png')]))

    expect(event.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(kinds()).toEqual([
        'text Before',
        'checklist',
        'table',
        'canvas',
        'image shot',
        'text After',
      ]),
    )
  })
  it('puts no images or blocks on the page for a paste as plain text', async () => {
    const container = setup()
    const box = await checkbox(container)
    box.focus()
    const planrs = packClipboardHtml('<p>Copied</p>', {
      [PAGE_CLIPBOARD_MIME]: serializePageClipboard([
        { type: 'text', html: '<p>Copied</p>' },
        { type: 'text', html: '<p>Blocks</p>' },
      ]),
    })

    const shot = await png('shot.png')
    await userEvent.keyboard('{Shift>}')
    try {
      paste(box, transfer([shot]))
      paste(box, transfer([], '', planrs))
    } finally {
      await userEvent.keyboard('{/Shift}')
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(uploads).toHaveLength(0)
    expect(blocks).toEqual([])
    box.blur()
    await userEvent.keyboard('{Shift>}')
    let prevented: boolean | null = null
    try {
      prevented = paste(document.body, transfer([shot])).defaultPrevented
    } finally {
      await userEvent.keyboard('{/Shift}')
    }
    expect(prevented).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(uploads).toHaveLength(0)
    expect(blocks).toEqual([])
  })
})
