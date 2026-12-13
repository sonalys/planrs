import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import { closeBlobPicker } from '@/lib/app/page/blobPicker.svelte'
import { imageUploadState, pasteImageFiles } from '@/lib/app/page/imageUpload.svelte'
import { clearNotices, noticesState } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { applyTextSectionCommand } from '@/lib/app/page/sectionCommands.svelte'
import BlobPickerHost from '@/lib/components/app/BlobPickerHost.svelte'
import { packClipboardHtml } from '@/lib/editor/clipboardCommands'
import {
  PAGE_CLIPBOARD_MIME,
  parsePageClipboard,
  serializePageClipboard,
} from '@/lib/editor/pageClipboard'
import { shownImage } from '@/lib/editor/shownImages'
import {
  type DocumentId,
  documentId,
  newDocumentId,
  newSectionId,
} from '@/lib/models/ids'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { SECTION_COMMANDS } from '@/lib/models/page/sectionCommands'
import type { PageSectionEntry } from '@/lib/models/types'
import { copiedContent, useTestClipboard } from '@/test/clipboard'
import PageStructureHarness from '@/test/PageStructureHarness.svelte'

/*
 * Requirements: on a page the member can write, the slash command Image, a
 * paste of image files, and a drop of image files upload the images and add
 * one image block each, where a slash command, a paste, or the drop puts
 * blocks (FR-IMAGE-001–FR-IMAGE-003); other files are ignored and a dropped
 * file never opens in the browser (FR-IMAGE-004); a block appears only once
 * its image uploaded (FR-IMAGE-009); an image block is removed, undone, and
 * copied like any other block (FR-IMAGE-020, FR-IMAGE-021). The upload is
 * stubbed at `fetch`; everything above it is the app's own code.
 */

const PAGE = documentId('0190a000-0000-7000-8000-0000000000d1')

let blocks: PageSectionEntry[] = []
/** How many times the page document changed the block list. */
let blockWrites = 0
let uploads: Array<{ url: URL; body: unknown }> = []
let references: string[] = []
let listedBlobs: Array<{
  id: DocumentId
  name: string | null
  media_type: string
  size: number
  sha256: string
  created_at: string
}> = []
/** Blobs read through `fetch` (FR-IMAGE-025, FR-IMAGE-036), not uploads. */
let reads: string[] = []
/** The natural size of the image every blob download answers with. */
let served = { width: 120, height: 80 }
/** Hold every blob download until it is released, when set. */
let holdDownloads: Promise<void> | null = null
let answer: (url: URL) => Promise<Response> = async (url) =>
  new Response(
    JSON.stringify({
      id: newDocumentId(),
      name: url.searchParams.get('name'),
      media_type: 'image/png',
      size: 3,
      sha256: 'ab',
    }),
    { status: 201, headers: { 'Content-Type': 'application/json' } },
  )
const fetchFromNetwork = globalThis.fetch
let picked: HTMLInputElement[] = []

beforeEach(() => {
  routingState.selectedId = PAGE
  blocks = []
  uploads = []
  references = []
  listedBlobs = []
  reads = []
  served = { width: 120, height: 80 }
  holdDownloads = null
  picked = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'POST' && url.pathname === '/api/graphql') {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          operationName?: string
          query?: string
          variables?: {
            q?: string | null
            kind?: string | null
            blobId?: string
            documentId?: string
          }
        }
        if (payload.query?.includes('addBlobReference')) {
          references.push(
            `${payload.variables?.blobId ?? ''}:${payload.variables?.documentId ?? ''}`,
          )
          return new Response(
            JSON.stringify({ data: { addBlobReference: true } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (payload.operationName === 'UploadedBlobs') {
          const q = (payload.variables?.q ?? '').trim().toLowerCase()
          const kind = payload.variables?.kind ?? 'all'
          const items = listedBlobs
            .filter((item) => {
              if (kind === 'image' && !item.media_type.startsWith('image/')) {
                return false
              }
              if (!q) return true
              return `${item.name ?? ''} ${item.media_type}`
                .toLowerCase()
                .includes(q)
            })
            .map((item) => ({
              id: item.id,
              name: item.name,
              mediaType: item.media_type,
              size: item.size,
              sha256: item.sha256,
              createdAt: item.created_at,
            }))
          return new Response(
            JSON.stringify({
              data: { uploadedBlobs: { items, nextCursor: null } },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
      }
      if (!url.pathname.startsWith('/api/blobs')) {
        return fetchFromNetwork(input, init)
      }
      if (method === 'GET') {
        reads.push(url.pathname)
        if (holdDownloads) await holdDownloads
        return new Response(await png('stored.png', served.width, served.height), {
          headers: { 'Content-Type': 'image/png' },
        })
      }
      uploads.push({ url, body: init?.body })
      return answer(url)
    }),
  )
  // The system file picker cannot open in a test: keep the input it would
  // have opened for, and choose files on it as the picker would.
  const click = HTMLInputElement.prototype.click
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(
    function (this: HTMLInputElement) {
      if (this.type === 'file') picked.push(this)
      else click.call(this)
    },
  )
})

afterEach(() => {
  closeBlobPicker()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  routingState.selectedId = null
})

async function png(name: string, width = 3, height = 2): Promise<File> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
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

function setup(
  sections: PageSectionEntry[],
  onPasteImageFiles: typeof pasteImageFiles = pasteImageFiles,
  options: {
    lists?: Record<string, ChecklistItemState[]>
    pageCanWrite?: boolean
  } = {},
): HTMLElement {
  const { container } = render(PageStructureHarness, {
    sections,
    lists: options.lists ?? {},
    pageCanWrite: options.pageCanWrite ?? true,
    onBlocks: (next: PageSectionEntry[]) => {
      blocks = next
      blockWrites += 1
    },
    editorCommands: SECTION_COMMANDS,
    onTextSectionCommand: applyTextSectionCommand,
    onPasteImageFiles,
    imageUploads: () => imageUploadState.uploading,
  })
  render(BlobPickerHost)
  return container
}

/** Hold every upload until `release` is called. */
function holdUploads(): { release: () => void; restore: () => void } {
  const next = answer
  const held: Array<() => void> = []
  answer = (url) =>
    new Promise<void>((resolve) => held.push(resolve)).then(() => next(url))
  return {
    release: () => {
      for (const resolve of held.splice(0)) resolve()
    },
    restore: () => {
      answer = next
    },
  }
}

/** The middle of an element, as a point to drop at. */
function middle(element: Element): { x: number; y: number } {
  const box = element.getBoundingClientRect()
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
}

function text(value: string): PageSectionEntry {
  return { id: newSectionId(), type: 'text', value }
}

function image(blob: DocumentId, alt: string): PageSectionEntry {
  return { id: newSectionId(), type: 'image', image: { blob, alt } }
}

/** The page's blocks, as the page document holds them. */
function kinds(): string[] {
  return blocks.map((block) =>
    block.type === 'image'
      ? `image ${block.image?.alt ?? ''}`
      : `${block.type} ${block.value?.replace(/<[^>]+>/g, '') ?? ''}`.trim(),
  )
}

async function paragraph(
  container: HTMLElement,
  content: string,
): Promise<HTMLElement> {
  return waitFor(() => {
    const found = [
      ...container.querySelectorAll<HTMLElement>('[data-flow-editor] p'),
    ].find((element) => element.textContent === content)
    if (!found) throw new Error(`paragraph ${content} missing`)
    return found
  })
}

function flowEditor(container: HTMLElement): HTMLElement {
  const flow = container.querySelector<HTMLElement>('[data-flow-editor]')
  if (!flow) throw new Error('page editor missing')
  return flow
}

function paste(target: HTMLElement, data: DataTransfer): ClipboardEvent {
  const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: data })
  target.dispatchEvent(event)
  return event
}

function drag(
  type: 'dragover' | 'dragleave' | 'drop',
  target: Element,
  data: DataTransfer,
  at?: { x: number; y: number },
): DragEvent {
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    dataTransfer: data,
    clientX: at?.x ?? 0,
    clientY: at?.y ?? 0,
  })
  target.dispatchEvent(event)
  return event
}

async function caretAtEnd(element: HTMLElement): Promise<void> {
  await userEvent.click(element)
  await userEvent.keyboard('{End}')
}

describe('adding image blocks', () => {
  // FR-IMAGE-001, FR-SECTION-076
  it('uploads a new image via the /image picker portal in place of the command', async () => {
    const container = setup([text('<p>Before</p>'), text('<p></p>'), text('<p>After</p>')])
    await paragraph(container, 'Before')
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    await userEvent.keyboard('/image')
    await userEvent.keyboard('{Enter}')

    const uploadButton = await waitFor(() => {
      const dialog = document.querySelector<HTMLDialogElement>('dialog.blob-picker-dialog')
      if (!dialog?.open) throw new Error('picker portal did not open')
      const button = dialog.querySelector<HTMLButtonElement>('.blob-picker-upload-btn')
      if (!button) throw new Error('upload button missing')
      return button
    })
    await userEvent.click(uploadButton)

    await waitFor(() => expect(picked).toHaveLength(1))
    const input = picked[0] as HTMLInputElement
    expect(input.accept).toBe('image/*')
    expect(input.multiple).toBe(true)

    input.files = transfer([await png('diagram.png')]).files
    input.dispatchEvent(new Event('change', { bubbles: true }))

    await waitFor(() =>
      expect(kinds()).toEqual(['text Before', 'image diagram', 'text After']),
    )
    expect(uploads).toHaveLength(1)
    expect(uploads[0]?.url.searchParams.get('document')).toBe(PAGE)
    const added = blocks[1]?.image
    expect(added?.width).toBe(3)
    expect(added?.height).toBe(2)
    expect(document.querySelector('dialog.blob-picker-dialog')).toBeNull()
  })

  // FR-IMAGE-001, FR-IMAGE-066, FR-IMAGE-067
  it('selects an existing uploaded image from the /image portal without re-uploading', async () => {
    const existingId = newDocumentId()
    listedBlobs = [
      {
        id: existingId,
        name: 'System Map.png',
        media_type: 'image/png',
        size: 128,
        sha256: 'ab',
        created_at: '2026-06-01T10:00:00Z',
      },
    ]
    const container = setup([text('<p>Before</p>'), text('<p></p>'), text('<p>After</p>')])
    await paragraph(container, 'Before')
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    await userEvent.keyboard('/image')
    await userEvent.keyboard('{Enter}')

    const tile = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(
        `dialog.blob-picker-dialog button[data-blob="${existingId}"]`,
      )
      if (!el) throw new Error('existing blob tile missing')
      return el
    })
    await userEvent.click(tile)

    await waitFor(() =>
      expect(kinds()).toEqual(['text Before', 'image System Map', 'text After']),
    )
    expect(uploads).toHaveLength(0)
    expect(blocks[1]?.image?.blob).toBe(existingId)
    await waitFor(() =>
      expect(references).toContain(`${existingId}:${PAGE}`),
    )
    expect(document.querySelector('dialog.blob-picker-dialog')).toBeNull()
  })

  // FR-IMAGE-001
  it('adds nothing when the /image picker portal is dismissed', async () => {
    const container = setup([text('<p>Before</p>'), text('<p></p>')])
    await paragraph(container, 'Before')
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    await userEvent.keyboard('/image')
    await userEvent.keyboard('{Enter}')

    await waitFor(() => {
      const dialog = document.querySelector<HTMLDialogElement>('dialog.blob-picker-dialog')
      if (!dialog?.open) throw new Error('picker portal did not open')
    })
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.querySelector('dialog.blob-picker-dialog')).toBeNull(),
    )
    expect(uploads).toHaveLength(0)
    expect(blocks.some((block) => block.type === 'image')).toBe(false)
  })

  // FR-FILE-001, FR-FILE-016, FR-FILE-017: `/file` opens the picker portal,
  // selects an existing file without re-uploading, and uploads new files.
  it('opens the /file picker portal to reuse an existing file or upload a new one', async () => {
    const existingId = newDocumentId()
    listedBlobs = [
      {
        id: existingId,
        name: 'Quarterly Plan.pdf',
        media_type: 'application/pdf',
        size: 4096,
        sha256: 'ab',
        created_at: '2026-06-01T10:00:00Z',
      },
    ]
    const container = setup([text('<p>Before</p>'), text('<p></p>'), text('<p>After</p>')])
    await paragraph(container, 'Before')
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    await userEvent.keyboard('/file')
    await userEvent.keyboard('{Enter}')

    const row = await waitFor(() => {
      const dialog = document.querySelector<HTMLDialogElement>('dialog.blob-picker-dialog')
      if (!dialog?.open) throw new Error('file picker did not open')
      const el = dialog.querySelector<HTMLButtonElement>(
        `button[data-blob="${existingId}"]`,
      )
      if (!el) throw new Error('existing file row missing')
      return el
    })
    await userEvent.click(row)

    await waitFor(() => {
      const added = blocks.find((block) => block.type === 'file')
      expect(added?.file).toMatchObject({
        blob: existingId,
        name: 'Quarterly Plan.pdf',
        mediaType: 'application/pdf',
        size: 4096,
      })
    })
    expect(uploads).toHaveLength(0)
    await waitFor(() =>
      expect(references).toContain(`${existingId}:${PAGE}`),
    )
    expect(document.querySelector('dialog.blob-picker-dialog')).toBeNull()
  })

  // FR-IMAGE-002, FR-IMAGE-004, FR-SECTION-075
  it('adds one block per pasted image, in clipboard order, and ignores other files', async () => {
    const container = setup([text('<p>Before</p>'), text('<p>After</p>')])
    await caretAtEnd(await paragraph(container, 'Before'))
    const event = paste(
      flowEditor(container),
      transfer([
        await png('first.png'),
        new File(['notes'], 'notes.txt', { type: 'text/plain' }),
        await png('second.png'),
      ]),
    )
    expect(event.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(kinds()).toEqual([
        'text Before',
        'image first',
        'image second',
        'text After',
      ]),
    )
    expect(uploads.map((upload) => upload.url.searchParams.get('name'))).toEqual([
      'first.png',
      'second.png',
    ])
  })

  // FR-IMAGE-002: a copy with text, such as spreadsheet cells that come
  // with a picture of themselves, pastes its text.
  it('pastes the text of a copy that has both text and an image', async () => {
    const container = setup([text('<p>Before</p>')])
    await caretAtEnd(await paragraph(container, 'Before'))
    paste(flowEditor(container), transfer([await png('cells.png')], ' cells'))
    await paragraph(container, 'Before cells')
    expect(uploads).toHaveLength(0)
  })

  // FR-IMAGE-003, FR-IMAGE-004
  it('adds dropped images at the drop point and keeps every dropped file in the app', async () => {
    const container = setup([text('<p>Before</p>'), text('<p>After</p>')])
    const after = await paragraph(container, 'After')
    const box = after.getBoundingClientRect()
    const at = { x: box.left + 1, y: box.top + box.height / 2 }

    const ignored = drag(
      'drop',
      after,
      transfer([new File(['x'], 'notes.txt', { type: 'text/plain' })]),
      at,
    )
    expect(ignored.defaultPrevented).toBe(true)

    const dropped = drag('drop', after, transfer([await png('dropped.png')]), at)
    expect(dropped.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(kinds()).toEqual(['text Before', 'image dropped', 'text After']),
    )
    expect(uploads).toHaveLength(1)

    // Outside the page text a file may not be dropped at all.
    const files = transfer([await png('elsewhere.png')])
    const over = drag('dragover', document.body, files)
    expect(over.defaultPrevented).toBe(true)
    expect(over.dataTransfer?.dropEffect).toBe('none')
    expect(drag('drop', document.body, files).defaultPrevented).toBe(true)
    expect(uploads).toHaveLength(1)
  })

  // FR-IMAGE-002: Chrome's "Copy image" puts the image with an <img> tag
  // as HTML and no plain text: the image is uploaded.
  it('uploads a copied image that comes with HTML but no text', async () => {
    const container = setup([text('<p>Before</p>')])
    await caretAtEnd(await paragraph(container, 'Before'))
    const event = paste(
      flowEditor(container),
      transfer(
        [await png('image.png')],
        undefined,
        '<meta charset="utf-8"><img src="https://example.com/a.png">',
      ),
    )
    expect(event.defaultPrevented).toBe(true)
    await waitFor(() => expect(kinds()).toEqual(['text Before', 'image image']))
    expect(uploads).toHaveLength(1)
  })

  // FR-IMAGE-002: spreadsheet cells come as text, HTML, and a picture.
  it('pastes the text of a spreadsheet copy that also has HTML and a picture', async () => {
    const container = setup([text('<p>Before</p>')])
    await caretAtEnd(await paragraph(container, 'Before'))
    paste(
      flowEditor(container),
      transfer(
        [await png('cells.png')],
        ' cells',
        '<table><tr><td>cells</td></tr></table>',
      ),
    )
    await waitFor(() =>
      expect(flowEditor(container).textContent).toContain('cells'),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(uploads).toHaveLength(0)
    expect(blocks.some((block) => block.type === 'image')).toBe(false)
  })

  // FR-IMAGE-003: the place is fixed when the files arrive; typing
  // elsewhere while they upload does not move them.
  it('adds pasted and dropped images where they arrived, though the caret moved', async () => {
    const hold = holdUploads()
    try {
      const container = setup([
        text('<p>Before</p>'),
        text('<p>Middle</p>'),
        text('<p>After</p>'),
      ])
      await caretAtEnd(await paragraph(container, 'Before'))
      paste(flowEditor(container), transfer([await png('pasted.png')]))
      const after = await paragraph(container, 'After')
      drag('drop', after, transfer([await png('dropped.png')]), {
        x: after.getBoundingClientRect().left + 1,
        y: middle(after).y,
      })
      await waitFor(() => expect(uploads).toHaveLength(2))
      // While they upload, the writer types in other blocks.
      await caretAtEnd(await paragraph(container, 'Middle'))
      await userEvent.keyboard(' typed')
      await caretAtEnd(await paragraph(container, 'After'))
      await userEvent.keyboard(' too')
      await paragraph(container, 'After too')
      hold.release()
      // The block list keeps the blocks' first text; the typing is in the
      // page text, checked below.
      await waitFor(() =>
        expect(kinds()).toEqual([
          'text Before',
          'image pasted',
          'text Middle',
          'image dropped',
          'text After',
        ]),
      )
      const order = [...flowEditor(container).children].map((node) =>
        node.querySelector('.image-block')
          ? 'image'
          : (node.querySelector('p')?.textContent ?? '').trim(),
      )
      expect(order).toEqual([
        'Before',
        'image',
        'Middle typed',
        'image',
        'After too',
      ])
    } finally {
      hold.restore()
    }
  })

  // FR-IMAGE-003: a block's frame keeps the drop from the text; the page
  // adds the images right after that block, and at the end below it.
  it('adds images dropped onto a block right after it, and below the last block at the end', async () => {
    const blob = documentId('0190a000-0000-7000-8000-0000000000d3')
    const container = setup([image(blob, 'Plan')])
    const section = await waitFor(() => {
      const found = container.querySelector('.image-section')
      if (!found) throw new Error('image block missing')
      return found
    })
    const files = transfer([await png('second.png')])
    // A constructed DataTransfer keeps no drop effect, so only the drop's
    // outcome is checked here.
    expect(drag('dragover', section, files, middle(section)).defaultPrevented)
      .toBe(true)
    const dropped = drag('drop', section, files, middle(section))
    expect(dropped.defaultPrevented).toBe(true)
    await waitFor(() => expect(kinds()).toEqual(['image Plan', 'image second']))

    // Below the page's blocks, outside them. The point is measured right
    // before the drop: an image that cannot load changes the page's height.
    const third = transfer([await png('third.png')])
    const page = container.querySelector('.page-selection-bridge')
    if (!page) throw new Error('page missing')
    const box = page.getBoundingClientRect()
    drag('drop', document.body, third, {
      x: box.left + box.width / 2,
      y: box.bottom + 20,
    })
    await waitFor(() =>
      expect(kinds()).toEqual(['image Plan', 'image second', 'image third']),
    )
  })

  // FR-IMAGE-003
  it('adds an image dropped onto a block between text blocks after that block', async () => {
    const blob = documentId('0190a000-0000-7000-8000-0000000000d4')
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    await paragraph(container, 'After')
    const section = container.querySelector('.image-section')
    if (!section) throw new Error('image block missing')
    drag('drop', section, transfer([await png('dropped.png')]), middle(section))
    await waitFor(() =>
      expect(kinds()).toEqual([
        'text Before',
        'image Plan',
        'image dropped',
        'text After',
      ]),
    )
  })

  // FR-IMAGE-009: on another page by the time they uploaded, nothing is
  // added and one error names the images.
  it('names the images it did not add when the page was left', async () => {
    const hold = holdUploads()
    try {
      clearNotices()
      const container = setup([text('<p>Before</p>')])
      await caretAtEnd(await paragraph(container, 'Before'))
      paste(flowEditor(container), transfer([await png('late.png')]))
      await waitFor(() => expect(uploads).toHaveLength(1))
      routingState.selectedId = newDocumentId()
      hold.release()
      await waitFor(() =>
        expect(noticesState.editorNotice).toContain(
          '“late.png” was not added: you left the page',
        ),
      )
      expect(noticesState.noticeTone).toBe('error')
      expect(blocks.some((block) => block.type === 'image')).toBe(false)
    } finally {
      hold.restore()
    }
  })

  // FR-IMAGE-009: an editor that is gone adds nothing itself; the page
  // then adds the images without it.
  it('hands the images back when the page editor is gone', async () => {
    let insert: Parameters<typeof pasteImageFiles>[3] = null
    const container = setup([text('<p>Before</p>')], (_id, _files, _empty, add) => {
      insert = add
    })
    await caretAtEnd(await paragraph(container, 'Before'))
    paste(flowEditor(container), transfer([await png('late.png')]))
    await waitFor(() => expect(insert).not.toBeNull())
    cleanup()
    const add = insert as Parameters<typeof pasteImageFiles>[3]
    expect(
      add?.([image(newDocumentId(), 'late')], false) ?? null,
    ).toBeNull()
  })

  // FR-IMAGE-008, FR-IMAGE-009
  it('shows the upload and adds the block only once the image uploaded', async () => {
    let release: () => void = () => {}
    const next = answer
    answer = (url) =>
      new Promise<void>((resolve) => {
        release = resolve
      }).then(() => next(url))
    try {
      const container = setup([text('<p>Before</p>')])
      await caretAtEnd(await paragraph(container, 'Before'))
      paste(flowEditor(container), transfer([await png('slow.png')]))
      const status = await waitFor(() => {
        const progress = container.querySelector(
          '.image-upload-status progress',
        )
        if (!progress) throw new Error('no upload status')
        return progress
      })
      // The visible text names the progress element (FR-IMAGE-008).
      const label = document.getElementById(
        status.getAttribute('aria-labelledby') ?? '',
      )
      expect(status.hasAttribute('aria-label')).toBe(false)
      expect(label?.textContent).toContain('Uploading image')
      expect(blocks.some((block) => block.type === 'image')).toBe(false)
      release()
      await waitFor(() =>
        expect(kinds()).toEqual(['text Before', 'image slow']),
      )
      await waitFor(() =>
        expect(
          container.querySelector('.image-upload-status progress'),
        ).toBeNull(),
      )
    } finally {
      answer = next
    }
  })
})

describe('image blocks as blocks', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000d2')

  // FR-IMAGE-010, FR-IMAGE-020
  it('removes the block and brings the same image back with undo', async () => {
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    await waitFor(() =>
      expect(container.querySelector('.image-section .image-block')).not.toBeNull(),
    )
    await userEvent.click(await paragraph(container, 'Before'))
    await userEvent.keyboard('{Control>}a{/Control}')
    await userEvent.keyboard('{Backspace}')
    await waitFor(() =>
      expect(blocks.some((block) => block.type === 'image')).toBe(false),
    )
    expect(container.querySelector('.image-block')).toBeNull()

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() =>
      expect(kinds()).toEqual(['text Before', 'image Plan', 'text After']),
    )
    expect(blocks[1]?.image?.blob).toBe(blob)
    await waitFor(() =>
      expect(container.querySelector('.image-section .image-block')).not.toBeNull(),
    )
    // Nothing was uploaded again.
    expect(uploads).toHaveLength(0)
  })
})

/**
 * The element of the image block that takes focus, once the block settled
 * in `state`: the image once shown, else the image's box (FR-IMAGE-012),
 * which takes focus as the image would.
 */
async function imageFocus(
  container: HTMLElement,
  state = 'shown',
): Promise<HTMLElement> {
  return waitFor(() => {
    const found = container.querySelector<HTMLElement>(
      `.image-section .image-block[data-state="${state}"] .image-block-focus`,
    )
    if (!found) throw new Error('image block missing')
    return found
  })
}

// FR-IMAGE-010, FR-IMAGE-012: the image, and its box before it is shown, are
// laid out at the image's natural size.
describe('image block width', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000d6')

  function sized(width: number, height: number): PageSectionEntry {
    return {
      id: newSectionId(),
      type: 'image',
      image: { blob, alt: 'Plan', width, height },
    }
  }

  // FR-IMAGE-010, FR-IMAGE-028, FR-SECTION-050
  it('makes the block, its border, and the caret after it no wider than the image', async () => {
    served = { width: 200, height: 100 }
    const container = setup([text('<p>Before</p>'), sized(200, 100)])
    const target = await imageFocus(container)
    const section = target.closest<HTMLElement>('.image-section')
    if (!section) throw new Error('image block missing')
    const box = target.getBoundingClientRect()
    expect(box.width).toBeCloseTo(200, 0)
    expect(box.height).toBeCloseTo(100, 0)
    // The block hugs the image: no part of it reaches past the image.
    expect(section.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 1)
    expect(flowEditor(container).getBoundingClientRect().width).toBeGreaterThan(300)

    await userEvent.click(target)
    expect(document.activeElement).toBe(target)
    expect(getComputedStyle(target).outlineStyle).toBe('solid')
    // The caret after the block stands just right of the image.
    const caret = section.querySelector<HTMLElement>('.block-end-caret')
    const caretBox = caret?.getBoundingClientRect()
    expect(caretBox?.left).toBeGreaterThanOrEqual(box.right)
    expect(caretBox?.left).toBeLessThanOrEqual(box.right + 8)
  })

  // FR-IMAGE-010
  it('scales an image wider than the page down with its aspect ratio', async () => {
    served = { width: 4000, height: 2000 }
    const container = setup([sized(4000, 2000)])
    const target = await imageFocus(container)
    const page = flowEditor(container).getBoundingClientRect()
    const box = target.getBoundingClientRect()
    expect(box.width).toBeLessThanOrEqual(page.width + 1)
    expect(box.width).toBeGreaterThan(100)
    expect(box.width / box.height).toBeCloseTo(2, 1)
  })

  // FR-IMAGE-012, FR-IMAGE-036: while the bytes arrive, the block already
  // takes the image's box, so nothing moves when the image appears.
  it('takes the image box before the image is shown', async () => {
    let release: () => void = () => {}
    holdDownloads = new Promise((resolve) => {
      release = resolve
    })
    served = { width: 200, height: 100 }
    const container = setup([text('<p>Before</p>'), sized(200, 100), text('<p>After</p>')])
    const placeholder = await imageFocus(container, 'loading')
    const box = placeholder.getBoundingClientRect()
    expect(box.width).toBeCloseTo(200, 0)
    expect(box.height).toBeCloseTo(100, 0)
    expect(placeholder.getAttribute('role')).toBe('img')
    expect(placeholder.getAttribute('aria-label')).toBe('Plan')
    const section = placeholder.closest<HTMLElement>('.image-section')
    expect(section?.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 1)
    const after = (await paragraph(container, 'After')).getBoundingClientRect().top

    release()
    const image = await imageFocus(container)
    expect(image.tagName).toBe('IMG')
    expect(image.getBoundingClientRect().height).toBeCloseTo(100, 0)
    expect((await paragraph(container, 'After')).getBoundingClientRect().top).toBeCloseTo(
      after,
      0,
    )
  })
})

// FR-IMAGE-043–FR-IMAGE-047: a writer resizes and aligns an image block from
// its handle and its layout panel; each change is one step of the page
// editor's history.
describe('image size and alignment', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000d8')

  function sized(width: number, height: number): PageSectionEntry {
    return {
      id: newSectionId(),
      type: 'image',
      image: { blob, alt: 'Plan', width, height },
    }
  }

  /** The image block's value as the page document holds it now. */
  function stored(): PageSectionEntry['image'] {
    return blocks.find((block) => block.type === 'image')?.image
  }

  function panel(container: HTMLElement): HTMLElement {
    const found = container.querySelector<HTMLElement>('.image-block-layout')
    if (!found) throw new Error('layout panel missing')
    return found
  }

  function toggle(container: HTMLElement): HTMLElement {
    const found = container.querySelector<HTMLElement>('.image-block-layout-toggle')
    if (!found) throw new Error('Layout button missing')
    return found
  }

  function open(container: HTMLElement): boolean {
    const found = container.querySelector<HTMLElement>('.image-block-layout')
    return Boolean(
      found && !found.hidden && getComputedStyle(found).display !== 'none',
    )
  }

  function choice(container: HTMLElement, label: string): HTMLElement {
    const found = panel(container).querySelector<HTMLElement>(
      `[aria-label="${label}"]`,
    )
    if (!found) throw new Error(`${label} missing`)
    return found
  }

  /** A real pointer drag from the middle of `element` by `dx` pixels. */
  async function dragBy(element: HTMLElement, dx: number): Promise<void> {
    const box = element.getBoundingClientRect()
    const root = document.documentElement
    const at = (x: number) => ({
      target: root,
      coords: { x, y: box.top + box.height / 2 },
    })
    const start = box.left + box.width / 2
    await userEvent.pointer([{ ...at(start), keys: '[MouseLeft>]' }])
    for (let step = 1; step <= 5; step += 1) {
      await userEvent.pointer([at(start + (dx * step) / 5)])
    }
    await userEvent.pointer([{ ...at(start + dx), keys: '[/MouseLeft]' }])
  }

  // FR-IMAGE-045, FR-IMAGE-046
  it('opens the layout panel from its button and aligns the image', async () => {
    served = { width: 200, height: 100 }
    const container = setup([text('<p>Before</p>'), sized(200, 100), text('<p>After</p>')])
    const target = await imageFocus(container)
    expect(open(container)).toBe(false)

    await userEvent.click(target)
    // A click on the image opens nothing over the text around it.
    expect(open(container)).toBe(false)
    expect(getComputedStyle(toggle(container)).opacity).toBe('1')
    expect(toggle(container).getAttribute('aria-label')).toBe('Layout of Plan')
    await userEvent.click(toggle(container))
    expect(open(container)).toBe(true)
    expect(toggle(container).getAttribute('aria-expanded')).toBe('true')
    expect(choice(container, 'Align left').getAttribute('aria-pressed')).toBe('true')

    await userEvent.click(choice(container, 'Align centre'))
    await waitFor(() => expect(stored()?.align).toBe('center'))
    const section = target.closest<HTMLElement>('.image-section')
    const frame = section?.parentElement
    if (!section || !frame) throw new Error('image block missing')
    await waitFor(() => {
      const image = section.getBoundingClientRect()
      const column = frame.getBoundingClientRect()
      expect(Math.abs(image.left - column.left - (column.right - image.right))).toBeLessThanOrEqual(1)
    })
    expect(choice(container, 'Align centre').getAttribute('aria-pressed')).toBe('true')
    // The panel stays while focus is on its own controls.
    expect(open(container)).toBe(true)

    await userEvent.click(choice(container, 'Align right'))
    await waitFor(() => expect(stored()?.align).toBe('right'))
    await waitFor(() =>
      expect(
        Math.abs(
          section.getBoundingClientRect().right - frame.getBoundingClientRect().right,
        ),
      ).toBeLessThanOrEqual(1),
    )

    // Left removes the alignment. Escape closes the panel and leaves focus
    // on its button; the panel also closes when focus leaves the block.
    await userEvent.click(choice(container, 'Align left'))
    await waitFor(() => expect(stored()?.align).toBeUndefined())
    await userEvent.keyboard('{Escape}')
    expect(document.activeElement).toBe(toggle(container))
    expect(open(container)).toBe(false)
    await userEvent.click(toggle(container))
    expect(open(container)).toBe(true)
    // A press outside the block closes it.
    await userEvent.click(await paragraph(container, 'Before'))
    expect(open(container)).toBe(false)

    // Each choice is one undo step of the page editor (the app also takes
    // the shortcut outside the text; this harness only in it).
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(stored()?.align).toBe('right'))
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(stored()?.align).toBe('center'))
  })

  // FR-IMAGE-043, FR-IMAGE-044
  it('resizes from the handle with the aspect ratio kept, stored once on release', async () => {
    served = { width: 300, height: 150 }
    const container = setup([text('<p>Before</p>'), sized(300, 150), text('<p>After</p>')])
    const target = await imageFocus(container)
    await userEvent.click(target)
    const handle = container.querySelector<HTMLElement>('.image-block-resize')
    if (!handle) throw new Error('resize handle missing')
    expect(handle.dataset.side).toBe('end')
    expect(getComputedStyle(handle).opacity).toBe('1')
    // A press on the handle that does not move resizes nothing.
    const pressedAt = blockWrites
    await dragBy(handle, 0)
    expect(blockWrites).toBe(pressedAt)
    expect(stored()?.displayWidth).toBeUndefined()

    const writesBefore = blockWrites
    await dragBy(handle, -100)
    await waitFor(() => expect(stored()?.displayWidth).toBe(200))
    // One write for the whole drag.
    expect(blockWrites - writesBefore).toBe(1)
    const box = (await imageFocus(container)).getBoundingClientRect()
    expect(box.width).toBeCloseTo(200, 0)
    expect(box.height).toBeCloseTo(100, 0)

    // The handle stops at the smallest width.
    await userEvent.click(await imageFocus(container))
    await dragBy(handle, -170)
    await waitFor(() => expect(stored()?.displayWidth).toBe(48))

    await userEvent.click(await paragraph(container, 'After'))
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(stored()?.displayWidth).toBe(200))
  })

  // FR-IMAGE-047, FR-IMAGE-049
  it('sets the width from the slider and goes back to the original size', async () => {
    served = { width: 300, height: 150 }
    const container = setup([text('<p>Before</p>'), sized(300, 150)])
    const target = await imageFocus(container)
    await userEvent.click(target)
    await userEvent.click(toggle(container))
    const slider = panel(container).querySelector<HTMLInputElement>(
      'input[type="range"]',
    )
    if (!slider) throw new Error('width slider missing')
    expect(slider.labels?.[0]?.textContent?.trim()).toBe('Width')
    expect(panel(container).querySelector('.image-block-layout-reset')).toBeNull()

    slider.focus()
    const percent = Number(slider.value)
    await userEvent.keyboard('{PageDown}')
    await waitFor(() => expect(stored()?.displayWidth).toBeDefined())
    expect(Number(slider.value)).toBeLessThan(percent)
    expect(slider.getAttribute('aria-valuetext')).toBe(`${slider.value}% of the page width`)

    const reset = panel(container).querySelector<HTMLElement>('.image-block-layout-reset')
    if (!reset) throw new Error('Original size missing')
    await userEvent.click(reset)
    await waitFor(() => expect(stored()?.displayWidth).toBeUndefined())
    // Focus stays in the block, so the panel stays.
    expect(document.activeElement).toBe(await imageFocus(container))
    expect(open(container)).toBe(true)
    expect((await imageFocus(container)).getBoundingClientRect().width).toBeCloseTo(300, 0)
  })
})

describe('downloading a shown image', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000d7')

  function shown(element: HTMLElement): boolean {
    const style = getComputedStyle(element)
    return style.opacity === '1' && style.pointerEvents !== 'none'
  }

  function hidden(element: HTMLElement): boolean {
    const style = getComputedStyle(element)
    return style.opacity === '0' && style.pointerEvents === 'none'
  }

  /**
   * Whether the app called off the save when `link` was activated, or null
   * when no click reached it. The test itself calls the save off first, so
   * no file is written; the app's own calls are counted apart.
   */
  async function activate(
    link: HTMLAnchorElement,
    how: () => Promise<void>,
  ): Promise<boolean | null> {
    let prevented: boolean | null = null
    const watch = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || !link.contains(event.target)) return
      prevented = false
      Event.prototype.preventDefault.call(event)
      event.preventDefault = () => {
        prevented = true
      }
    }
    window.addEventListener('click', watch, { capture: true })
    try {
      await how()
    } finally {
      window.removeEventListener('click', watch, { capture: true })
    }
    return prevented
  }

  // FR-IMAGE-041
  it('shows Download over the image on hover and keyboard focus, and saves the bytes shown', async () => {
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    const target = await imageFocus(container)
    const link = await waitFor(() => {
      const found = container.querySelector<HTMLAnchorElement>('.image-block-download')
      if (!found) throw new Error('download link missing')
      return found
    })
    expect(link.getAttribute('aria-label')).toBe('Download Plan')
    expect(link.href.startsWith('blob:')).toBe(true)
    expect(link.getAttribute('download')).toBe('Plan.png')

    // Hidden while the pointer is elsewhere and nothing in the block has focus.
    await userEvent.hover(await paragraph(container, 'After'))
    await waitFor(() => expect(hidden(link)).toBe(true))

    // Over the image's top-right corner, at least 24 by 24 pixels.
    const picture = target.getBoundingClientRect()
    const corner = link.getBoundingClientRect()
    expect(corner.width).toBeGreaterThanOrEqual(24)
    expect(corner.height).toBeGreaterThanOrEqual(24)
    expect(corner.right).toBeLessThanOrEqual(picture.right)
    expect(corner.right).toBeGreaterThan(picture.right - 16)
    expect(corner.top).toBeGreaterThanOrEqual(picture.top)
    expect(corner.top).toBeLessThan(picture.top + 16)

    // A real pointer over the image shows it; leaving hides it again.
    await userEvent.hover(target)
    await waitFor(() => expect(shown(link)).toBe(true))
    await userEvent.hover(await paragraph(container, 'Before'))
    await waitFor(() => expect(hidden(link)).toBe(true))

    // Keyboard: the arrow keys reach the image (FR-IMAGE-028), which shows
    // it, and Tab goes on to it.
    await caretAtEnd(await paragraph(container, 'Before'))
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(document.activeElement).toBe(target))
    await waitFor(() => expect(shown(link)).toBe(true))
    await userEvent.keyboard('{Tab}')
    expect(document.activeElement).toBe(link)
    expect(shown(link)).toBe(true)
    expect(getComputedStyle(link).outlineStyle).toBe('solid')

    // Enter saves it: nothing calls it off, nothing is downloaded again, and
    // the key is the link's, not the image's (FR-SECTION-029 adds no block).
    const read = reads.length
    expect(await activate(link, () => userEvent.keyboard('{Enter}'))).toBe(false)
    expect(document.activeElement).toBe(link)

    // So does a press with the pointer, which neither drags nor reselects
    // the block.
    await userEvent.hover(target)
    await waitFor(() => expect(shown(link)).toBe(true))
    expect(await activate(link, () => userEvent.click(link))).toBe(false)
    expect(target.closest('.image-section')?.classList.contains('dragging')).toBe(false)

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reads.slice(read)).toEqual([])
    expect(blocks).toEqual([])
  })
})

describe('image blocks in a selection and in focus', () => {
  const shownBlob = documentId('0190a000-0000-7000-8000-0000000000d8')
  const redactedBlob = documentId('0190a000-0000-7000-8000-0000000000d9')
  const otherBlob = documentId('0190a000-0000-7000-8000-0000000000da')

  /** The server has no `redactedBlob` for this member (FR-IMAGE-040). */
  function serveRedacted(): void {
    const serve = globalThis.fetch
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes(redactedBlob)
          ? Promise.resolve(new Response('', { status: 404 }))
          : serve(input, init),
      ),
    )
  }

  async function blocksPage(): Promise<{
    container: HTMLElement
    shown: HTMLElement
    redacted: HTMLElement
    other: HTMLElement
    before: HTMLElement
    after: HTMLElement
  }> {
    serveRedacted()
    const container = setup([
      text('<p>Before</p>'),
      image(shownBlob, 'Plan'),
      image(redactedBlob, 'Gone'),
      text('<p>After</p>'),
      image(otherBlob, 'Other'),
    ])
    const shown = await imageFocus(container)
    const redacted = await imageFocus(container, 'redacted')
    // Further down, it loads near the screen; once shown, its image stays.
    const other = await waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        `.image-block[data-blob="${otherBlob}"][data-state="shown"] .image-block-focus`,
      )
      if (!found) throw new Error('other image missing')
      return found
    })
    return {
      container,
      shown,
      redacted,
      other,
      before: await paragraph(container, 'Before'),
      after: await paragraph(container, 'After'),
    }
  }

  function figureOf(element: HTMLElement): HTMLElement {
    const found = element.closest<HTMLElement>('figure.image-block')
    if (!found) throw new Error('figure missing')
    return found
  }

  /** The tint a block shows, or null: the color of its overlay. */
  function tint(element: HTMLElement): string | null {
    const overlay = getComputedStyle(figureOf(element), '::after')
    return overlay.content === 'none' ? null : overlay.backgroundColor
  }

  /** The color the tint has, resolved by the browser as for the block. */
  function selectionTint(container: HTMLElement): string {
    const swatch = document.createElement('div')
    swatch.style.background = 'color-mix(in srgb, Highlight 60%, transparent)'
    // Forced colors would paint a plain box in `Canvas`, as they would the tint.
    swatch.style.forcedColorAdjust = 'none'
    container.append(swatch)
    try {
      return getComputedStyle(swatch).backgroundColor
    } finally {
      swatch.remove()
    }
  }

  function accent(container: HTMLElement): string {
    const swatch = document.createElement('span')
    swatch.style.color = 'var(--accent)'
    container.append(swatch)
    try {
      return getComputedStyle(swatch).color
    } finally {
      swatch.remove()
    }
  }

  function outlined(element: HTMLElement): boolean {
    const style = getComputedStyle(element)
    return style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0
  }

  /** The box of `element` once the page has stopped laying it out. */
  async function steadyBox(element: HTMLElement): Promise<DOMRect> {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
    let last = element.getBoundingClientRect()
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await frame()
      await frame()
      const next = element.getBoundingClientRect()
      if (
        next.width === last.width &&
        next.height === last.height &&
        next.top === last.top &&
        next.left === last.left
      ) {
        return next
      }
      last = next
    }
    throw new Error('the box never settled')
  }

  /** Select from the start of `from` to the end of `to`, as script would. */
  function selectAcross(from: HTMLElement, to: HTMLElement): Selection {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    const range = document.createRange()
    range.setStart(from, 0)
    range.setEnd(to, to.childNodes.length)
    const selection = window.getSelection()
    if (!selection) throw new Error('no selection')
    selection.removeAllRanges()
    selection.addRange(range)
    return selection
  }

  // FR-IMAGE-042, FR-IMAGE-028
  it('tints each block a larger selection covers, in every state, with no border', async () => {
    const { container, shown, redacted, other, before, after } = await blocksPage()
    const expected = selectionTint(container)

    const selection = selectAcross(before, after)

    await waitFor(() => expect(tint(shown)).toBe(expected))
    expect(tint(redacted)).toBe(expected)
    expect(figureOf(shown).hasAttribute('data-in-selection')).toBe(true)
    expect(figureOf(redacted).hasAttribute('data-in-selection')).toBe(true)
    // Exactly the covered blocks.
    expect(tint(other)).toBeNull()
    expect(figureOf(other).hasAttribute('data-in-selection')).toBe(false)
    // A selection is no focus: no border on either.
    expect(outlined(shown)).toBe(false)
    expect(outlined(redacted)).toBe(false)
    expect(getComputedStyle(redacted).borderTopStyle).toBe('dashed')
    // The placeholder's words are not selected text.
    const message = figureOf(redacted).querySelector<HTMLElement>('.image-block-message')
    const label = figureOf(redacted).querySelector<HTMLElement>('.image-block-redacted')
    if (!message || !label) throw new Error('redacted text missing')
    expect(getComputedStyle(message).userSelect).toBe('none')
    expect(getComputedStyle(label).userSelect).toBe('none')
    expect(selection.toString()).not.toContain('This image was removed')
    // Nor is the image painted as selected by the browser.
    expect(getComputedStyle(shown, '::selection').backgroundColor).toBe('rgba(0, 0, 0, 0)')

    // A click focuses the image: its border, and the tint goes with the
    // larger selection.
    await userEvent.click(shown)
    await waitFor(() => expect(document.activeElement).toBe(shown))
    expect(outlined(shown)).toBe(true)
    await waitFor(() => expect(tint(shown)).toBeNull())
    expect(tint(redacted)).toBeNull()
  })

  // FR-IMAGE-042: forced colors keep the tint, in `Highlight`.
  it('keeps the tint in forced colors', async () => {
    const { container, shown, before, after } = await blocksPage()
    // The provider's session type is only declared for its own test context.
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    try {
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'forced-colors', value: 'active' }],
      })
      await waitFor(() =>
        expect(matchMedia('(forced-colors: active)').matches).toBe(true),
      )
      selectAcross(before, after)
      await waitFor(() => expect(tint(shown)).not.toBeNull())
      expect(tint(shown)).toBe(selectionTint(container))
      expect(getComputedStyle(figureOf(shown), '::after').forcedColorAdjust).toBe('none')
    } finally {
      await session.send('Emulation.setEmulatedMedia', { features: [] })
    }
  })

  // FR-IMAGE-028: one border at a time on a placeholder.
  it('turns a focused placeholder’s own border into the focus border', async () => {
    const { container, redacted, after } = await blocksPage()
    const resting = await steadyBox(redacted)
    let style = getComputedStyle(redacted)
    expect(style.borderTopStyle).toBe('dashed')
    expect(outlined(redacted)).toBe(false)

    await userEvent.click(redacted)
    await waitFor(() => expect(document.activeElement).toBe(redacted))
    style = getComputedStyle(redacted)
    expect(outlined(redacted)).toBe(false)
    expect(style.borderTopStyle).toBe('solid')
    expect(style.borderTopWidth).toBe('2px')
    expect(style.borderTopColor).toBe(accent(container))
    // In place: nothing moves or grows.
    const focused = await steadyBox(redacted)
    expect(focused.width).toBeCloseTo(resting.width, 1)
    expect(focused.height).toBeCloseTo(resting.height, 1)
    expect(focused.top).toBeCloseTo(resting.top, 1)

    await userEvent.click(after)
    await waitFor(() => expect(document.activeElement).not.toBe(redacted))
    expect(getComputedStyle(redacted).borderTopStyle).toBe('dashed')
    expect(outlined(redacted)).toBe(false)
  })

  // FR-IMAGE-028: a text selection never focuses an image.
  it('leaves focus off an image a drag selection passes over', async () => {
    const { shown, redacted, before, after } = await blocksPage()
    const from = before.getBoundingClientRect()
    const to = after.getBoundingClientRect()
    await userEvent.pointer([
      { target: before, coords: { x: 2, y: from.height / 2 }, keys: '[MouseLeft>]' },
      { target: shown, coords: { x: 10, y: 10 } },
      { target: after, coords: { x: to.width / 2, y: to.height / 2 } },
      { target: after, coords: { x: to.width - 2, y: to.height / 2 } },
      { keys: '[/MouseLeft]' },
    ])

    expect(document.activeElement).not.toBe(shown)
    expect(document.activeElement).not.toBe(redacted)
    expect(outlined(shown)).toBe(false)
    expect(outlined(redacted)).toBe(false)
    expect(getComputedStyle(redacted).borderTopStyle).toBe('dashed')
  })

  // FR-IMAGE-025, FR-IMAGE-040: a copy's plain text is the page's text; an
  // image block adds none, and a placeholder's message is never part of it.
  it('copies no placeholder text in the plain text of a selection across images', async () => {
    const clipboard = useTestClipboard()
    try {
      serveRedacted()
      const container = setup([
        text('<p>Before</p>'),
        image(shownBlob, 'Plan'),
        image(redactedBlob, 'Gone'),
      ])
      const redacted = await imageFocus(container, 'redacted')
      const before = await paragraph(container, 'Before')
      const message = figureOf(redacted).querySelector<HTMLElement>('.image-block-message')
      const label = figureOf(redacted).querySelector<HTMLElement>('.image-block-redacted')
      const frame = redacted.closest<HTMLElement>('[data-section-widget-frame]')
      const messageText = message?.textContent?.trim() ?? ''
      const labelText = label?.textContent?.trim() ?? ''
      if (!frame || messageText === '' || labelText === '') {
        throw new Error('redacted image missing')
      }
      // From the text down past the last block, a redacted image: the
      // selection ends at the end of that block (FR-SECTION-087), and with no
      // block after it, its frame is open for the page's selection.
      const from = before.getBoundingClientRect()
      await userEvent.pointer([
        { target: before, coords: { x: 2, y: from.height / 2 }, keys: '[MouseLeft>]' },
        { target: before, coords: { x: 20, y: from.height / 2 } },
      ])
      const below = frame.getBoundingClientRect().bottom + 8
      await userEvent.pointer([
        { target: document.documentElement, coords: { x: from.left + 20, y: below } },
        { keys: '[/MouseLeft]' },
      ])
      await waitFor(() => expect(frame.getAttribute('contenteditable')).toBe('true'))
      await userEvent.keyboard('{Control>}c{/Control}')

      const plain = clipboard.written()?.getData('text/plain') ?? ''
      expect(plain).toContain('Before')
      expect(plain).not.toContain(messageText)
      expect(plain).not.toContain(labelText)
      // Both images go as their blocks.
      const blocks = parsePageClipboard(
        clipboard.written()?.getData(PAGE_CLIPBOARD_MIME) ?? '',
      )
      expect(blocks?.filter((block) => block.type === 'image')).toHaveLength(2)
    } finally {
      clipboard.restore()
    }
  })

  // FR-IMAGE-028: an image takes focus on a click (a press released without
  // a drag), not on the press.
  it('leaves focus off an image a drag selection starts on', async () => {
    const { shown, after } = await blocksPage()
    const to = after.getBoundingClientRect()
    await userEvent.pointer([
      { target: shown, coords: { x: 10, y: 10 }, keys: '[MouseLeft>]' },
      { target: shown, coords: { x: 30, y: 30 } },
      { target: after, coords: { x: to.width - 2, y: to.height / 2 } },
      { keys: '[/MouseLeft]' },
    ])

    expect(document.activeElement).not.toBe(shown)
    expect(outlined(shown)).toBe(false)
  })

  // FR-IMAGE-028, FR-IMAGE-042: select all in the text tints the images and
  // focuses none of them.
  it('tints and does not focus the images on select all in the page text', async () => {
    const { container, shown, redacted, other, before } = await blocksPage()
    await userEvent.click(before)
    await userEvent.keyboard('{Control>}a{/Control}')

    const expected = selectionTint(container)
    await waitFor(() => expect(tint(shown)).toBe(expected))
    expect(tint(redacted)).toBe(expected)
    expect(tint(other)).toBe(expected)
    for (const element of [shown, redacted, other]) {
      expect(document.activeElement).not.toBe(element)
      expect(outlined(element)).toBe(false)
    }
    expect(getComputedStyle(redacted).borderTopStyle).toBe('dashed')
  })
})

describe('image blocks selected and focused', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000d2')

  function outlined(element: HTMLElement): boolean {
    const style = getComputedStyle(element)
    return style.outlineStyle === 'solid' && Number.parseFloat(style.outlineWidth) > 0
  }

  // FR-IMAGE-024, FR-IMAGE-028
  it('focuses and selects the block on a click and shows a border until it loses both', async () => {
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    const target = await imageFocus(container)
    await userEvent.click(target)

    expect(document.activeElement).toBe(target)
    const figure = target.closest('.image-block')
    if (!figure) throw new Error('figure missing')
    // The whole block is selected, and nothing else.
    const selection = window.getSelection()
    expect(selection?.containsNode(figure)).toBe(true)
    expect(selection?.toString().trim()).not.toContain('Before')
    await waitFor(() => expect(figure.hasAttribute('data-selected')).toBe(true))
    expect(outlined(target)).toBe(true)
    // A press on the image starts no text selection or drag of its own.
    expect(target.getAttribute('draggable') ?? 'false').toBe('false')

    await userEvent.click(await paragraph(container, 'After'))
    await waitFor(() => expect(figure.hasAttribute('data-selected')).toBe(false))
    expect(document.activeElement).not.toBe(target)
    expect(outlined(target)).toBe(false)
  })

  // FR-IMAGE-028
  it('focuses the block from the text above and below with the arrow keys', async () => {
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    const target = await imageFocus(container)
    await caretAtEnd(await paragraph(container, 'Before'))
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(document.activeElement).toBe(target))
    expect(outlined(target)).toBe(true)

    await userEvent.click(await paragraph(container, 'After'))
    await userEvent.keyboard('{Home}{ArrowUp}')
    await waitFor(() => expect(document.activeElement).toBe(target))
    expect(outlined(target)).toBe(true)
  })

  // FR-IMAGE-029, FR-SECTION-028
  it('leaves a focused image block with the arrow keys as after a block', async () => {
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    const target = await imageFocus(container)
    const section = target.closest<HTMLElement>('.image-section')
    const caret = section?.querySelector<HTMLElement>('.block-end-caret')
    const flow = flowEditor(container)
    const caretIn = (content: string): boolean => {
      const selection = window.getSelection()
      return (
        document.activeElement === flow &&
        selection?.anchorNode?.parentElement?.textContent === content
      )
    }

    // Right: the caret position after the block; Left from there: the image.
    await userEvent.click(target)
    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(caret)
    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(target)

    // Down: the start of the next block. Up: the end of the block above.
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(caretIn('After')).toBe(true))
    expect(window.getSelection()?.anchorOffset).toBe(0)
    await userEvent.click(target)
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(caretIn('Before')).toBe(true))
    expect(window.getSelection()?.anchorOffset).toBe('Before'.length)
    // FR-SECTION-089: Left is the caret position before the block; Left
    // again is the end of the block above.
    const caretBefore = section?.querySelector<HTMLElement>('.block-start-caret')
    await userEvent.click(target)
    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(caretBefore)
    await userEvent.keyboard('{ArrowLeft}')
    await waitFor(() => expect(caretIn('Before')).toBe(true))
    expect(window.getSelection()?.anchorOffset).toBe('Before'.length)
    // FR-SECTION-091: Home and End on the image go before and after it.
    await userEvent.click(target)
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(caret)
    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(caretBefore)
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(caret)
    // No arrow adds a block.
    expect(blocks).toEqual([])

    // Delete removes it, as Backspace does.
    await userEvent.click(target)
    await userEvent.keyboard('{Delete}')
    await waitFor(() => expect(kinds()).toEqual(['text Before', 'text After']))
  })

  // FR-IMAGE-029
  it('stops after an image that is the last block on ArrowDown', async () => {
    const container = setup([text('<p>Before</p>'), image(blob, 'Plan')])
    const target = await imageFocus(container)
    await userEvent.click(target)
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(
      target.closest('.image-section')?.querySelector('.block-end-caret'),
    )
    expect(blocks).toEqual([])
  })

  // FR-IMAGE-024, FR-IMAGE-025
  it('copies a clicked image block as its block and as the image', async () => {
    const clipboard = useTestClipboard()
    try {
      const container = setup([
        text('<p>Before</p>'),
        image(blob, 'Plan'),
        text('<p>After</p>'),
      ])
      await userEvent.click(await imageFocus(container))
      // The block downloaded and shows its image; the copy takes those bytes.
      await waitFor(() => expect(shownImage(blob)).toBeDefined())
      const downloaded = reads.length
      const shown = shownImage(blob)
      await userEvent.keyboard('{Control>}c{/Control}')

      const written = clipboard.written()
      expect(parsePageClipboard(written?.getData(PAGE_CLIPBOARD_MIME) ?? '')).toEqual([
        { type: 'image', image: { blob, alt: 'Plan' } },
      ])
      // Other applications get the image, not text in its place.
      expect(written?.getData('text/plain')).toBe('')
      expect(written?.getData('text/html')).toContain(
        `<img src="${new URL(`/api/blobs/${blob}`, location.href).href}" alt="Plan">`,
      )
      const read = clipboard.writtenImage()
      expect(read).not.toBeNull()
      const bytes = await read?.()
      expect(bytes?.type).toBe('image/png')
      // The bytes the block shows, never a new download.
      expect(bytes).toBe(shown)
      expect(reads.slice(downloaded)).toEqual([])
      // A copy changes nothing: the page document told of no change.
      expect(blocks).toEqual([])
      expect(container.querySelector('.image-section')).not.toBeNull()
    } finally {
      clipboard.restore()
    }
  })

  // FR-IMAGE-024, FR-IMAGE-020
  it('removes a clicked image block with Backspace and brings it back with undo', async () => {
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    await userEvent.click(await imageFocus(container))
    await userEvent.keyboard('{Backspace}')
    await waitFor(() => expect(kinds()).toEqual(['text Before', 'text After']))
    expect(container.querySelector('.image-block')).toBeNull()

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() =>
      expect(kinds()).toEqual(['text Before', 'image Plan', 'text After']),
    )
    expect(blocks[1]?.image?.blob).toBe(blob)
    expect(uploads).toHaveLength(0)
  })

  // FR-IMAGE-026
  it('pastes a planrs copy of an image block as the same blob, though it also has the image', async () => {
    const container = setup([text('<p>Before</p>'), text('<p>After</p>')])
    await caretAtEnd(await paragraph(container, 'After'))
    const html = packClipboardHtml('<img src="https://elsewhere.test/a.png" alt="Plan">', {
      [PAGE_CLIPBOARD_MIME]: serializePageClipboard([
        { type: 'image', image: { blob, alt: 'Plan' } },
      ]),
    })
    const event = paste(
      flowEditor(container),
      transfer([await png('image.png')], undefined, html),
    )
    expect(event.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(kinds()).toEqual(['text Before', 'text After', 'image Plan']),
    )
    expect(blocks[2]?.image?.blob).toBe(blob)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(uploads).toHaveLength(0)
  })
})

describe('pasting images without a caret in the page text', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000d5')

  function blurAll(): void {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  }

  // FR-IMAGE-027
  it('adds pasted images at the end of the page when nothing has focus', async () => {
    const container = setup([text('<p>Before</p>'), text('<p>After</p>')])
    await paragraph(container, 'After')
    blurAll()
    const event = paste(document.body, transfer([await png('shot.png')]))
    expect(event.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(kinds()).toEqual(['text Before', 'text After', 'image shot']),
    )
    expect(uploads).toHaveLength(1)
  })

  // FR-IMAGE-027
  it('adds pasted images right after a selected image block', async () => {
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    await userEvent.click(await imageFocus(container))
    // Chrome sends the paste to where the selection starts, in the page.
    const event = paste(flowEditor(container), transfer([await png('shot.png')]))
    expect(event.defaultPrevented).toBe(true)
    await waitFor(() =>
      expect(kinds()).toEqual([
        'text Before',
        'image Plan',
        'image shot',
        'text After',
      ]),
    )
  })

  // FR-IMAGE-027
  it('adds pasted images after the only block of a page that has no text', async () => {
    await imageFocus(setup([image(blob, 'Plan')]))
    blurAll()
    paste(document.body, transfer([await png('shot.png')]))
    await waitFor(() => expect(kinds()).toEqual(['image Plan', 'image shot']))
  })

  // FR-IMAGE-027
  it('leaves a paste into a text field such as the title to that field', async () => {
    const container = setup([text('<p>Before</p>')])
    await paragraph(container, 'Before')
    const title = document.createElement('input')
    title.setAttribute('aria-label', 'Title')
    document.body.append(title)
    try {
      title.focus()
      const event = paste(title, transfer([await png('shot.png')]))
      expect(event.defaultPrevented).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(uploads).toHaveLength(0)
      expect(blocks.some((block) => block.type === 'image')).toBe(false)
    } finally {
      title.remove()
    }
  })
})

describe('image blocks copied as blocks', () => {
  const blob = documentId('0190a000-0000-7000-8000-0000000000d2')

  // FR-IMAGE-021
  it('copies an image block as the block naming the same blob', async () => {
    const container = setup([
      text('<p>Before</p>'),
      image(blob, 'Plan'),
      text('<p>After</p>'),
    ])
    await userEvent.click(await paragraph(container, 'Before'))
    await userEvent.keyboard('{Control>}a{/Control}')
    const data = new DataTransfer()
    const event = new ClipboardEvent('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: data })
    flowEditor(container).dispatchEvent(event)
    const copied = parsePageClipboard(
      copiedContent(data).getData(PAGE_CLIPBOARD_MIME),
    )
    expect(copied?.find((block) => block.type === 'image')).toEqual({
      type: 'image',
      image: { blob, alt: 'Plan' },
    })
  })
})

describe('the drop preview of dragged images', () => {
  /** A point just inside the character at `offset`, to drop right before it. */
  function beforeCharacter(
    element: HTMLElement,
    offset: number,
  ): { x: number; y: number } {
    const node = element.firstChild
    if (!node) throw new Error('no text')
    const range = document.createRange()
    range.setStart(node, offset)
    range.setEnd(node, offset + 1)
    const box = range.getBoundingClientRect()
    return { x: box.left + 1, y: box.top + box.height / 2 }
  }

  /** A point right of the last line of `element`'s text. */
  function afterText(element: HTMLElement): { x: number; y: number } {
    const range = document.createRange()
    range.selectNodeContents(element)
    const box = range.getBoundingClientRect()
    return { x: box.right + 10, y: box.top + box.height / 2 }
  }

  /** A drag over a point reaches what is drawn there, as the browser's does. */
  function dragOver(data: DataTransfer, at: { x: number; y: number }): DragEvent {
    return drag('dragover', document.elementFromPoint(at.x, at.y) ?? document.body, data, at)
  }

  function shownPreview(container: HTMLElement): Promise<HTMLElement> {
    return waitFor(() => {
      const found = container.querySelector<HTMLElement>('[data-image-drop-preview]')
      if (!found) throw new Error('no drop preview')
      return found
    })
  }

  function preview(container: HTMLElement): HTMLElement | null {
    return container.querySelector<HTMLElement>('[data-image-drop-preview]')
  }

  function sectionOf(element: Element): Element | null {
    return element.closest('[data-section-id], [data-section-widget-frame]')
  }

  function nextFrame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()))
  }

  function entries(list: string, labels: string[]): ChecklistItemState[] {
    return labels.map((label, index) => ({
      key: `block:${list}:${index}`,
      index,
      indent: 0,
      targetId: documentId(`0190a000-0000-7000-8000-0000000000e${index}`),
      mapping: { label: 'title', done: 'done' },
      values: {},
      labelIsProperty: false,
      label: `<p>${label}</p>`,
      done: false,
      loaded: true,
      status: 'live',
    }))
  }

  // FR-IMAGE-050, FR-IMAGE-051, FR-IMAGE-052, FR-IMAGE-055, FR-IMAGE-057
  it('shows a default box per dragged image where the drop divides the text, and drops there', async () => {
    const container = setup([
      text('<p>Before</p>'),
      text('<p>Lorem ipsum dolor</p>'),
      text('<p>After</p>'),
    ])
    const divided = await paragraph(container, 'Lorem ipsum dolor')
    const after = await paragraph(container, 'After')
    const afterTop = after.getBoundingClientRect().top
    const writes = blockWrites
    const files = transfer([
      await png('one.png'),
      new File(['x'], 'notes.txt', { type: 'text/plain' }),
      await png('two.png'),
    ])
    dragOver(files, beforeCharacter(divided, 6))
    const shown = await shownPreview(container)

    // Between the text before the drop point and the text after it.
    expect(shown.parentElement).toBe(divided)
    expect(shown.previousSibling?.textContent).toBe('Lorem ')
    expect(shown.nextSibling?.textContent).toBe('ipsum dolor')
    // One box per image, each the default box of an image block.
    const boxes = [...shown.querySelectorAll<HTMLElement>('.image-drop-preview-box')]
    expect(boxes).toHaveLength(2)
    for (const box of boxes) {
      const { width, height } = box.getBoundingClientRect()
      expect(width).toBeGreaterThan(0)
      expect(width).toBeLessThanOrEqual(320)
      expect(height).toBeCloseTo((width * 3) / 4, 0)
    }
    // The text after the drop point starts a line of its own below the
    // boxes, and the blocks below make room for them.
    const rest = document.createRange()
    rest.selectNodeContents(shown.nextSibling as Node)
    const last = boxes[1]?.getBoundingClientRect()
    expect(rest.getBoundingClientRect().top).toBeGreaterThanOrEqual(last?.bottom ?? 0)
    expect(Math.abs(rest.getBoundingClientRect().left - divided.getBoundingClientRect().left)).toBeLessThan(1)
    expect(after.getBoundingClientRect().top - afterTop).toBeGreaterThan(
      2 * (last?.height ?? 0),
    )
    // FR-IMAGE-057: no text drop caret while the preview shows.
    expect(document.body.classList.contains('image-drop-previewing')).toBe(true)
    // The preview is not page content.
    expect(blockWrites).toBe(writes)

    // FR-IMAGE-055: dropped on the preview itself, the images go where it
    // stands.
    const box = boxes[0]
    if (!box) throw new Error('box missing')
    const dropped = drag('drop', box, files, middle(box))
    expect(dropped.defaultPrevented).toBe(true)
    expect(preview(container)).toBeNull()
    expect(document.body.classList.contains('image-drop-previewing')).toBe(false)
    // The block list keeps a divided block's first text; the page shows it.
    await waitFor(() =>
      expect(
        [...flowEditor(container).children].map((node) =>
          node.querySelector('.image-block')
            ? 'image'
            : (node.querySelector('p')?.textContent ?? '').trim(),
        ),
      ).toEqual(['Before', 'Lorem', 'image', 'image', 'ipsum dolor', 'After']),
    )
    expect(kinds().filter((kind) => kind.startsWith('image'))).toEqual([
      'image one',
      'image two',
    ])
    expect(uploads).toHaveLength(2)
  })

  // FR-IMAGE-052, FR-IMAGE-055
  it('stands before a block at the start of its text, after it at its end, and in place of an empty one', async () => {
    const container = setup([text('<p>One</p>'), text('<p></p>'), text('<p>Two</p>')])
    const one = await paragraph(container, 'One')
    const two = await paragraph(container, 'Two')
    const files = transfer([await png('dropped.png')])

    dragOver(files, beforeCharacter(two, 0))
    expect((await shownPreview(container)).nextElementSibling).toBe(sectionOf(two))

    dragOver(files, afterText(one))
    await waitFor(() =>
      expect(preview(container)?.previousElementSibling).toBe(sectionOf(one)),
    )

    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    const emptySection = sectionOf(empty)
    dragOver(files, middle(empty))
    await waitFor(() =>
      expect(emptySection?.hasAttribute('data-image-drop-replaced')).toBe(true),
    )
    expect(emptySection?.getClientRects()).toHaveLength(0)
    const shown = await shownPreview(container)
    expect(shown.nextElementSibling).toBe(emptySection)
    expect(shown.previousElementSibling).toBe(sectionOf(one))

    drag('drop', shown, files, middle(shown))
    await waitFor(() =>
      expect(kinds()).toEqual(['text One', 'image dropped', 'text Two']),
    )
  })

  // FR-IMAGE-053, FR-IMAGE-003, FR-IMAGE-055
  it('stands right after a block, also over a checklist entry, and at the end below the last block', async () => {
    const checklist = newSectionId()
    const blob = documentId('0190a000-0000-7000-8000-0000000000d5')
    const container = setup(
      [
        text('<p>Intro</p>'),
        image(blob, 'Plan'),
        { id: checklist, type: 'checklist' },
        text('<p>Outro</p>'),
      ],
      pasteImageFiles,
      { lists: { [checklist]: entries(checklist, ['First entry']) } },
    )
    await paragraph(container, 'Outro')
    const files = transfer([await png('dropped.png')])

    const imageSection = container.querySelector('.image-section')
    if (!imageSection) throw new Error('image block missing')
    dragOver(files, middle(imageSection))
    expect((await shownPreview(container)).previousElementSibling).toBe(
      sectionOf(imageSection),
    )

    const entry = await waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        '.checklist-block [contenteditable="true"]',
      )
      if (!found?.textContent?.includes('First entry')) {
        throw new Error('checklist entry missing')
      }
      return found
    })
    const at = middle(entry)
    dragOver(files, at)
    await waitFor(() =>
      expect(preview(container)?.previousElementSibling).toBe(sectionOf(entry)),
    )
    // The entry's text refuses the files; the page adds them after the
    // checklist, where the preview stands.
    drag('drop', document.elementFromPoint(at.x, at.y) ?? entry, files, at)
    await waitFor(() =>
      expect(kinds()).toEqual([
        'text Intro',
        'image Plan',
        'checklist',
        'image dropped',
        'text Outro',
      ]),
    )
    expect(preview(container)).toBeNull()

    const page = container.querySelector('.page-selection-bridge')
    if (!page) throw new Error('page missing')
    const box = page.getBoundingClientRect()
    drag('dragover', document.body, files, {
      x: box.left + box.width / 2,
      y: box.bottom + 20,
    })
    const shown = await shownPreview(container)
    expect(shown.nextElementSibling).toBeNull()
    expect(shown.parentElement).toBe(flowEditor(container))
  })

  // FR-IMAGE-052, FR-IMAGE-053, FR-IMAGE-055
  it('takes the place of an empty last block while dragged below it, and drops there', async () => {
    const container = setup([text('<p>One</p>'), text('<p></p>')])
    await paragraph(container, 'One')
    const files = transfer([await png('dropped.png')])
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    const emptySection = sectionOf(empty)
    const page = container.querySelector('.page-selection-bridge')
    if (!page) throw new Error('page missing')
    // Well below the page, so below the preview too once it shows.
    const below = () => {
      const box = page.getBoundingClientRect()
      return { x: box.left + box.width / 2, y: box.bottom + 300 }
    }
    for (let step = 0; step < 4; step += 1) {
      drag('dragover', document.body, files, below())
      await nextFrame()
      expect(emptySection?.hasAttribute('data-image-drop-replaced')).toBe(true)
      expect(preview(container)?.nextElementSibling).toBe(emptySection)
    }
    drag('drop', document.body, files, below())
    await waitFor(() => expect(kinds()).toEqual(['text One', 'image dropped']))
  })

  // FR-IMAGE-054, FR-IMAGE-050
  it('changes nothing in the page while dragged over the same place', async () => {
    const container = setup([text('<p>Lorem ipsum</p>'), text('<p>After</p>')])
    const divided = await paragraph(container, 'Lorem ipsum')
    const files = transfer([await png('dropped.png')])
    const at = beforeCharacter(divided, 6)
    dragOver(files, at)
    await shownPreview(container)
    const changes: MutationRecord[] = []
    const observer = new MutationObserver((records) => changes.push(...records))
    observer.observe(flowEditor(container), {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    })
    for (let step = 0; step < 5; step += 1) {
      dragOver(files, at)
      await nextFrame()
    }
    observer.disconnect()
    expect(changes).toEqual([])
  })

  // FR-IMAGE-054
  it('stays where it is while the pointer is over it', async () => {
    const container = setup([
      text('<p>Lorem ipsum dolor sit amet</p>'),
      text('<p>After</p>'),
    ])
    const divided = await paragraph(container, 'Lorem ipsum dolor sit amet')
    const files = transfer([await png('dropped.png')])
    dragOver(files, beforeCharacter(divided, 12))
    const shown = await shownPreview(container)
    const before = shown.previousSibling?.textContent
    const box = shown.querySelector('.image-drop-preview-box')
    if (!box) throw new Error('box missing')
    const bounds = box.getBoundingClientRect()
    // Over its left half, below the line the text before it ends on.
    for (const at of [
      { x: bounds.left + 4, y: bounds.top + 4 },
      { x: bounds.left + bounds.width / 2, y: bounds.bottom - 4 },
    ]) {
      dragOver(files, at)
      await nextFrame()
      expect(preview(container)).toBe(shown)
      expect(shown.previousSibling?.textContent).toBe(before)
    }
  })

  // FR-IMAGE-056, FR-IMAGE-060
  it('goes away when the drag leaves the page or the window, or a block takes it', async () => {
    const blob = documentId('0190a000-0000-7000-8000-0000000000d6')
    const container = setup([text('<p>Lorem ipsum</p>'), image(blob, 'Plan')])
    const divided = await paragraph(container, 'Lorem ipsum')
    const files = transfer([await png('dropped.png')])
    // Measured before the preview divides the text, which keeps it there.
    const at = beforeCharacter(divided, 6)
    const show = async (): Promise<void> => {
      dragOver(files, at)
      await shownPreview(container)
    }

    // Out of the page, over the rest of the app.
    await show()
    drag('dragover', document.body, files, { x: 1, y: 1 })
    expect(preview(container)).toBeNull()
    expect(document.body.classList.contains('image-drop-previewing')).toBe(false)

    // Out of the window, or cancelled: a leave with nothing over after it.
    await show()
    drag('dragleave', divided, files)
    await waitFor(() => expect(preview(container)).toBeNull())

    // A leave followed by a drag over something else keeps it.
    await show()
    drag('dragleave', divided, files)
    dragOver(files, at)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(preview(container)).not.toBeNull()

    // FR-IMAGE-060: a block that takes dropped files itself, as a canvas
    // does, keeps the drag from the page.
    const imageSection = container.querySelector<HTMLElement>('.image-section')
    if (!imageSection) throw new Error('image block missing')
    const keep = (event: Event): void => event.stopPropagation()
    imageSection.addEventListener('dragover', keep)
    try {
      drag('dragover', imageSection, files, middle(imageSection))
      await nextFrame()
      await nextFrame()
      expect(preview(container)).toBeNull()
    } finally {
      imageSection.removeEventListener('dragover', keep)
    }

    // A drop elsewhere ends the drag.
    await show()
    drag('drop', document.body, files, { x: 1, y: 1 })
    await nextFrame()
    expect(preview(container)).toBeNull()
    expect(uploads).toHaveLength(0)
  })

  // FR-IMAGE-058, FR-IMAGE-059
  it('shows nothing for a drag without images or on a page the member can only read', async () => {
    const container = setup([text('<p>Lorem ipsum</p>')])
    const divided = await paragraph(container, 'Lorem ipsum')
    dragOver(
      transfer([new File(['x'], 'notes.txt', { type: 'text/plain' })]),
      beforeCharacter(divided, 6),
    )
    await nextFrame()
    expect(preview(container)).toBeNull()
    cleanup()

    const readable = setup([text('<p>Lorem ipsum</p>')], pasteImageFiles, {
      pageCanWrite: false,
    })
    const shown = await paragraph(readable, 'Lorem ipsum')
    dragOver(transfer([await png('dropped.png')]), beforeCharacter(shown, 6))
    await nextFrame()
    expect(preview(readable)).toBeNull()
  })
})
