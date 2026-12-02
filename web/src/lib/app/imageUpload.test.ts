import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, newDocumentId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { noticesState } from './notices.svelte'

/*
 * Requirements: images are uploaded for the page they are added to
 * (FR-IMAGE-005), never above the size limit (FR-IMAGE-006), with one error
 * for what failed (FR-IMAGE-007), a status while they upload (FR-IMAGE-008),
 * and their blocks only once uploaded (FR-IMAGE-009). Pasted and duplicated
 * images are shared with the page they land in (FR-IMAGE-022, FR-IMAGE-023).
 */

const fake = vi.hoisted(() => ({
  writable: true,
  selectedId: null as string | null,
  touched: 0,
}))

vi.mock('./access.svelte', () => ({
  requirePageWrite: () => fake.writable,
}))
vi.mock('./documents.svelte', () => ({
  touchSelectedDocument: () => {
    fake.touched += 1
  },
}))
vi.mock('./pageSections.svelte', () => ({
  findPageSection: () => null,
  forgetSectionState: () => {},
}))
vi.mock('./routing.svelte', () => ({
  routingState: {
    get selectedId() {
      return fake.selectedId
    },
  },
}))

const {
  IMAGE_SIZE_LIMIT,
  imageUploadState,
  pasteImageFiles,
  shareImagesWith,
  uploadImageBlocks,
} = await import('./imageUpload.svelte')

const PAGE = documentId('0190a000-0000-7000-8000-0000000000a1')

function png(name: string, size?: number): File {
  const file = new File(['png'], name, { type: 'image/png' })
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size })
  return file
}

function uploaded(id: string, name: string | null): Response {
  return new Response(
    JSON.stringify({ id, name, media_type: 'image/png', size: 3, sha256: 'ab' }),
    { status: 201, headers: { 'Content-Type': 'application/json' } },
  )
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fake.writable = true
  fake.selectedId = PAGE
  fake.touched = 0
  noticesState.editorNotice = ''
  noticesState.noticeTone = 'success'
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ width: 640, height: 480, close: vi.fn() })),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('image upload', () => {
  // FR-IMAGE-005, FR-IMAGE-010, FR-IMAGE-011
  it('uploads the raw file for the page and makes its block', async () => {
    const blob = newDocumentId()
    fetchMock.mockResolvedValueOnce(uploaded(blob, 'Floor plan.v2.png'))
    const file = png('Floor plan.v2.png')

    const blocks = await uploadImageBlocks([file], PAGE)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const query = new URL(url, 'http://localhost').searchParams
    expect(url.startsWith('/api/blobs?')).toBe(true)
    expect(query.get('document')).toBe(PAGE)
    expect(query.get('name')).toBe('Floor plan.v2.png')
    expect(query.has('parent')).toBe(false)
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(new Headers(init.headers).get('Content-Type')).toBe('image/png')
    expect(init.body).toBe(file)
    expect(blocks).toEqual([
      {
        id: expect.any(String),
        type: 'image',
        image: { blob, width: 640, height: 480, alt: 'Floor plan.v2' },
      },
    ])
  })

  // FR-IMAGE-011
  it('names an image without a file name "Image" and keeps no size it cannot read', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new Error('cannot decode')
      }),
    )
    fetchMock.mockResolvedValueOnce(uploaded(newDocumentId(), null))
    const blocks = await uploadImageBlocks([png('')], PAGE)
    const [url] = fetchMock.mock.calls[0] as [string]
    expect(new URL(url, 'http://localhost').searchParams.has('name')).toBe(false)
    expect(blocks[0]?.image).toEqual({ blob: expect.any(String), alt: 'Image' })
  })

  // FR-IMAGE-006
  it('never uploads an image over the size limit and names the limit', async () => {
    const blocks = await uploadImageBlocks(
      [png('huge.png', IMAGE_SIZE_LIMIT + 1)],
      PAGE,
    )
    expect(blocks).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toContain('“huge.png”')
    expect(noticesState.editorNotice).toContain('50 MiB')
  })

  // FR-IMAGE-004, FR-IMAGE-007
  it('keeps the images that uploaded when others fail, with one error', async () => {
    const kept = newDocumentId()
    fetchMock.mockImplementation(async (url: string) => {
      const name = new URL(url, 'http://localhost').searchParams.get('name')
      if (name === 'offline.png') throw new TypeError('Failed to fetch')
      if (name === 'refused.png') return new Response('no', { status: 403 })
      if (name === 'large.png') return new Response('', { status: 413 })
      if (name === 'broken.png') return new Response('oops', { status: 500 })
      return uploaded(kept, name)
    })
    const blocks = await uploadImageBlocks(
      [
        png('offline.png'),
        png('kept.png'),
        new File(['text'], 'notes.txt', { type: 'text/plain' }),
        png('refused.png'),
        png('large.png'),
        png('broken.png'),
      ],
      PAGE,
    )
    expect(blocks.map((block) => block.image?.blob)).toEqual([kept])
    // The text file is not an image and is never sent.
    expect(fetchMock).toHaveBeenCalledTimes(5)
    const error = noticesState.editorNotice
    expect(noticesState.noticeTone).toBe('error')
    expect(error).toContain('Could not upload “offline.png”: no connection')
    expect(error).toContain('Could not upload “refused.png”')
    expect(error).toContain('“large.png” is larger than the 50 MiB limit')
    expect(error).toContain('Could not upload “broken.png”')
    expect(error).not.toContain('kept.png')
  })

  // FR-IMAGE-008
  it('counts the images uploading until the last one ends', async () => {
    const answers: Array<(response: Response) => void> = []
    fetchMock.mockImplementation(
      () => new Promise<Response>((resolve) => answers.push(resolve)),
    )
    const done = uploadImageBlocks([png('a.png'), png('b.png')], PAGE)
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    expect(imageUploadState.uploading).toBe(2)
    answers[0]?.(uploaded(newDocumentId(), 'a.png'))
    await vi.waitFor(() => expect(imageUploadState.uploading).toBe(1))
    answers[1]?.(new Response('', { status: 500 }))
    await done
    expect(imageUploadState.uploading).toBe(0)
  })
})

describe('adding uploaded images to the page', () => {
  // FR-IMAGE-002, FR-IMAGE-009
  it('adds the blocks in file order, only once every upload ended', async () => {
    const answers = new Map<string, (response: Response) => void>()
    fetchMock.mockImplementation(
      (url: string) =>
        new Promise<Response>((resolve) => {
          answers.set(
            new URL(url, 'http://localhost').searchParams.get('name') ?? '',
            resolve,
          )
        }),
    )
    const insert = vi.fn(
      (_sections: PageSectionEntry[], _replaceEmpty: boolean) => ({
        replaced: true,
      }),
    )
    const first = newDocumentId()
    const second = newDocumentId()
    pasteImageFiles('section', [png('first.png'), png('second.png')], true, insert)
    await vi.waitFor(() => expect(answers.size).toBe(2))
    answers.get('second.png')?.(uploaded(second, 'second.png'))
    await Promise.resolve()
    expect(insert).not.toHaveBeenCalled()
    answers.get('first.png')?.(uploaded(first, 'first.png'))
    await vi.waitFor(() => expect(insert).toHaveBeenCalledTimes(1))
    const [sections, replaceEmpty] = insert.mock.calls[0] ?? []
    expect(sections?.map((section) => section.image?.blob)).toEqual([
      first,
      second,
    ])
    expect(replaceEmpty).toBe(true)
    expect(fake.touched).toBe(1)
  })

  // FR-IMAGE-007, FR-IMAGE-009
  it('adds nothing when no image uploaded or the page was left', async () => {
    const insert = vi.fn(() => ({ replaced: false }))
    fetchMock.mockResolvedValue(new Response('', { status: 500 }))
    pasteImageFiles('section', [png('a.png')], false, insert)
    await vi.waitFor(() => expect(imageUploadState.uploading).toBe(0))
    await vi.waitFor(() => expect(noticesState.noticeTone).toBe('error'))
    expect(insert).not.toHaveBeenCalled()

    fetchMock.mockImplementation(async () => {
      fake.selectedId = newDocumentId()
      return uploaded(newDocumentId(), 'a.png')
    })
    pasteImageFiles('section', [png('a.png')], false, insert)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(imageUploadState.uploading).toBe(0))
    expect(insert).not.toHaveBeenCalled()
  })

  // FR-IMAGE-013
  it('uploads nothing on a page the member cannot write', () => {
    fake.writable = false
    const insert = vi.fn(() => ({ replaced: false }))
    pasteImageFiles('section', [png('a.png')], false, insert)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('sharing images with a page', () => {
  const blob = newDocumentId()
  const other = newDocumentId()
  const blocks: PageSectionEntry[] = [
    { id: 'a' as PageSectionEntry['id'], type: 'image', image: { blob } },
    { id: 'b' as PageSectionEntry['id'], type: 'text', value: '<p>x</p>' },
    { id: 'c' as PageSectionEntry['id'], type: 'image', image: { blob } },
    { id: 'd' as PageSectionEntry['id'], type: 'image', image: { blob: other } },
  ]

  // FR-IMAGE-022, FR-IMAGE-023
  it('adds the page as a referrer of each blob once', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    await shareImagesWith(blocks, PAGE)
    expect(
      fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method]),
    ).toEqual([
      [`/api/blobs/${blob}/references/${PAGE}`, 'PUT'],
      [`/api/blobs/${other}/references/${PAGE}`, 'PUT'],
    ])
    expect(noticesState.editorNotice).toBe('')
  })

  // FR-IMAGE-022, FR-IMAGE-023
  it('warns once when a reference could not be added', async () => {
    fetchMock.mockResolvedValue(new Response('no', { status: 403 }))
    await shareImagesWith(blocks, PAGE)
    expect(noticesState.noticeTone).toBe('warning')
    expect(noticesState.editorNotice).toBe(
      'Some images may not be visible to other readers of this page.',
    )
  })

  it('asks nothing for blocks without images', async () => {
    await shareImagesWith([blocks[1] as PageSectionEntry], PAGE)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
