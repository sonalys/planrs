import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { imageUploadState, pasteImageFiles } from '@/lib/app/imageUpload.svelte'
import { noticesState } from '@/lib/app/notices.svelte'
import { routingState } from '@/lib/app/routing.svelte'
import { applyTextSectionCommand } from '@/lib/app/sectionCommands.svelte'
import {
  PAGE_CLIPBOARD_MIME,
  parsePageClipboard,
} from '@/lib/editor/pageClipboard'
import {
  type DocumentId,
  documentId,
  newDocumentId,
  newSectionId,
} from '@/lib/models/ids'
import { SECTION_COMMANDS } from '@/lib/models/sectionCommands'
import type { PageSectionEntry } from '@/lib/models/types'
import { copiedContent } from '@/test/clipboard'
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
let uploads: Array<{ url: URL; body: unknown }> = []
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
  picked = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href)
      if (!url.pathname.startsWith('/api/blobs')) {
        return fetchFromNetwork(input, init)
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
): HTMLElement {
  const { container } = render(PageStructureHarness, {
    sections,
    lists: {},
    onBlocks: (next: PageSectionEntry[]) => {
      blocks = next
    },
    editorCommands: SECTION_COMMANDS,
    onTextSectionCommand: applyTextSectionCommand,
    onPasteImageFiles,
    imageUploads: () => imageUploadState.uploading,
  })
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
  type: 'dragover' | 'drop',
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
  it('uploads the picked image of the Image command in place of the command', async () => {
    const container = setup([text('<p>Before</p>'), text('<p></p>'), text('<p>After</p>')])
    await paragraph(container, 'Before')
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    await userEvent.keyboard('/image')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(picked).toHaveLength(1))
    const input = picked[0] as HTMLInputElement
    expect(input.accept).toBe('image/*')
    expect(input.multiple).toBe(true)

    input.files = transfer([await png('diagram.png')]).files
    input.dispatchEvent(new Event('change'))

    await waitFor(() =>
      expect(kinds()).toEqual(['text Before', 'image diagram', 'text After']),
    )
    expect(uploads).toHaveLength(1)
    expect(uploads[0]?.url.searchParams.get('document')).toBe(PAGE)
    const added = blocks[1]?.image
    expect(added?.width).toBe(3)
    expect(added?.height).toBe(2)
    expect(container.querySelector('[data-image-picker]')).toBeNull()
  })

  // FR-IMAGE-001
  it('adds nothing when the picker is cancelled', async () => {
    const container = setup([text('<p>Before</p>'), text('<p></p>')])
    await paragraph(container, 'Before')
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    await userEvent.keyboard('/image')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(picked).toHaveLength(1))
    picked[0]?.dispatchEvent(new Event('cancel'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(uploads).toHaveLength(0)
    expect(blocks.some((block) => block.type === 'image')).toBe(false)
    expect(document.querySelector('[data-image-picker]')).toBeNull()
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
      noticesState.editorNotice = ''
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
