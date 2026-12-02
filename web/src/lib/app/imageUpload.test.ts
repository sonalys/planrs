import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, newDocumentId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { noticesState } from './notices.svelte'

/*
 * Requirements: images are uploaded for the page they are added to
 * (FR-IMAGE-005), never above the size limit (FR-IMAGE-006), with one error
 * for what failed and why (FR-IMAGE-007), a status while they upload
 * (FR-IMAGE-008), and their blocks only once uploaded, on the page they were
 * added to (FR-IMAGE-009). Pasted and duplicated images are shared with the
 * page they land in (FR-IMAGE-022, FR-IMAGE-023).
 */

const fake = vi.hoisted(() => ({
  writable: true,
  selectedId: null as string | null,
  touched: 0,
  sections: [] as Array<{ id: string }>,
  inserted: [] as Array<{ index: number; sections: unknown[] }>,
  insertSucceeds: true,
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
  pageSectionIndex: (id: string) =>
    fake.sections.findIndex((section) => section.id === id),
  pageSectionsState: {
    get pageSections() {
      return fake.sections
    },
  },
  insertPageSectionsAt: async (index: number, sections: unknown[]) => {
    fake.inserted.push({ index, sections })
    return fake.insertSucceeds
  },
}))
vi.mock('./routing.svelte', () => ({
  routingState: {
    get selectedId() {
      return fake.selectedId
    },
  },
}))

const { IMAGE_SIZE_LIMIT, imageUploadState, pasteImageFiles, shareImagesWith } =
  await import('./imageUpload.svelte')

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

/** What the browser reads of an image: its natural size, or an error. */
let imageAnswer: { width: number; height: number } | 'error' = {
  width: 640,
  height: 480,
}

/** An `Image` that loads at once with `imageAnswer`, as a browser would. */
class FakeImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  naturalWidth = 0
  naturalHeight = 0
  set src(_url: string) {
    queueMicrotask(() => {
      if (imageAnswer === 'error') {
        this.onerror?.()
        return
      }
      this.naturalWidth = imageAnswer.width
      this.naturalHeight = imageAnswer.height
      this.onload?.()
    })
  }
}

let fetchMock: ReturnType<typeof vi.fn>
let created: string[]
let revoked: string[]
type Insert = (
  sections: PageSectionEntry[],
  replaceEmpty: boolean,
) => { replaced: boolean } | null

/** Add images through `insert` and wait until the work they started ended. */
async function addImages(
  files: File[],
  insert: Insert | null,
  options: { section?: string; replaceEmpty?: boolean } = {},
): Promise<void> {
  const calls = fetchMock.mock.calls.length
  pasteImageFiles(
    options.section ?? 'section',
    files,
    options.replaceEmpty ?? false,
    insert,
  )
  const sent = files.filter(
    (file) => file.type.startsWith('image/') && file.size <= IMAGE_SIZE_LIMIT,
  ).length
  await vi.waitFor(() =>
    expect(fetchMock.mock.calls.length).toBe(calls + sent),
  )
  await vi.waitFor(() => expect(imageUploadState.uploading).toBe(0))
  // The blocks are placed once the uploads ended.
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function blobsOf(sections: unknown[] | undefined): unknown[] {
  return (sections as PageSectionEntry[] | undefined)?.map(
    (section) => section.image?.blob,
  ) ?? []
}

beforeEach(() => {
  fake.writable = true
  fake.selectedId = PAGE
  fake.touched = 0
  fake.sections = []
  fake.inserted = []
  fake.insertSucceeds = true
  imageAnswer = { width: 640, height: 480 }
  noticesState.editorNotice = ''
  noticesState.noticeTone = 'success'
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('Image', FakeImage)
  created = []
  revoked = []
  let next = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    next += 1
    const url = `blob:test/${next}`
    created.push(url)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revoked.push(url)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('image upload', () => {
  // FR-IMAGE-005, FR-IMAGE-010, FR-IMAGE-011
  it('uploads the raw file for the page and makes its block', async () => {
    const blob = newDocumentId()
    fetchMock.mockResolvedValueOnce(uploaded(blob, 'Floor plan.v2.png'))
    const file = png('Floor plan.v2.png')
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    await addImages([file], insert)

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
    expect(insert.mock.calls[0]?.[0]).toEqual([
      {
        id: expect.any(String),
        type: 'image',
        image: { blob, width: 640, height: 480, alt: 'Floor plan.v2' },
      },
    ])
  })

  // FR-IMAGE-010: the size is read without decoding the image into memory,
  // and the file's object URL never outlives the read.
  it('reads the natural size from an object URL it always revokes', async () => {
    fetchMock.mockImplementation(async () => uploaded(newDocumentId(), 'a.png'))
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('a.png')], insert)
    expect(created).toHaveLength(1)
    expect(revoked).toEqual(created)

    // An SVG without an intrinsic size reads as 0 × 0: no size is kept.
    imageAnswer = { width: 0, height: 0 }
    await addImages([png('icon.svg')], insert)
    expect(insert.mock.calls[1]?.[0]?.[0]?.image).toEqual({
      blob: expect.any(String),
      alt: 'icon',
    })

    // A file the browser cannot read still uploads, without a size.
    imageAnswer = 'error'
    await addImages([png('odd.png')], insert)
    expect(insert.mock.calls[2]?.[0]?.[0]?.image).toEqual({
      blob: expect.any(String),
      alt: 'odd',
    })
    expect(revoked).toEqual(created)
    expect(created).toHaveLength(3)
  })

  // FR-IMAGE-011
  it('names an image without a file name "Image" and sends no name', async () => {
    fetchMock.mockResolvedValueOnce(uploaded(newDocumentId(), null))
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('')], insert)
    const [url] = fetchMock.mock.calls[0] as [string]
    expect(new URL(url, 'http://localhost').searchParams.has('name')).toBe(false)
    expect(insert.mock.calls[0]?.[0]?.[0]?.image?.alt).toBe('Image')
  })

  // FR-IMAGE-011, FR-BLOB-006: invisible format characters, such as a
  // right-to-left override that disguises the name, are left out.
  it('leaves format characters out of the name it sends and the text alternative', async () => {
    fetchMock.mockResolvedValueOnce(uploaded(newDocumentId(), 'x'))
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('photo‮gnp.exe\u0007.png')], insert)
    const [url] = fetchMock.mock.calls[0] as [string]
    expect(new URL(url, 'http://localhost').searchParams.get('name')).toBe(
      'photognp.exe.png',
    )
    expect(insert.mock.calls[0]?.[0]?.[0]?.image?.alt).toBe('photognp.exe')
  })

  // FR-IMAGE-006
  it('never uploads an image over the size limit and names the limit', async () => {
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('huge.png', IMAGE_SIZE_LIMIT + 1)], insert)
    expect(insert).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toContain('“huge.png”')
    expect(noticesState.editorNotice).toContain('50 MiB')
  })

  // FR-IMAGE-004, FR-IMAGE-007
  it('keeps the images that uploaded when others fail, with one error saying why', async () => {
    const kept = newDocumentId()
    fetchMock.mockImplementation(async (url: string) => {
      const name = new URL(url, 'http://localhost').searchParams.get('name')
      if (name === 'offline.png') throw new TypeError('Failed to fetch')
      if (name === 'refused.png') return new Response('no', { status: 403 })
      if (name === 'large.png') return new Response('', { status: 413 })
      if (name === 'broken.png') return new Response('oops', { status: 500 })
      if (name === 'proxy.png') {
        return new Response('<html>login</html>', { status: 201 })
      }
      if (name === 'nameless.png') {
        return new Response(JSON.stringify({ id: '../users' }), { status: 201 })
      }
      return uploaded(kept, name)
    })
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages(
      [
        png('offline.png'),
        png('kept.png'),
        new File(['text'], 'notes.txt', { type: 'text/plain' }),
        png('refused.png'),
        png('large.png'),
        png('broken.png'),
        png('proxy.png'),
        png('nameless.png'),
      ],
      insert,
    )
    expect(blobsOf(insert.mock.calls[0]?.[0])).toEqual([kept])
    // The text file is not an image and is never sent.
    expect(fetchMock).toHaveBeenCalledTimes(7)
    const error = noticesState.editorNotice
    expect(noticesState.noticeTone).toBe('error')
    expect(error).toContain('Could not upload “offline.png”: no connection')
    expect(error).toContain(
      'Could not upload “refused.png”: you cannot add images to this page.',
    )
    expect(error).toContain('“large.png” is larger than the 50 MiB limit')
    expect(error).toContain(
      'Could not upload “broken.png”: the server could not store it',
    )
    // An answer that is not the blob is not a missing connection.
    expect(error).toContain(
      'Could not upload “proxy.png”: the server gave an answer the page cannot read.',
    )
    expect(error).toContain(
      'Could not upload “nameless.png”: the server gave an answer the page cannot read.',
    )
    expect(error).not.toContain('kept.png')
  })

  // FR-IMAGE-008
  it('counts the images uploading until the last one ends', async () => {
    const answers: Array<(response: Response) => void> = []
    fetchMock.mockImplementation(
      () => new Promise<Response>((resolve) => answers.push(resolve)),
    )
    pasteImageFiles('section', [png('a.png'), png('b.png')], false, null)
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    expect(imageUploadState.uploading).toBe(2)
    answers[0]?.(uploaded(newDocumentId(), 'a.png'))
    await vi.waitFor(() => expect(imageUploadState.uploading).toBe(1))
    answers[1]?.(new Response('', { status: 500 }))
    await vi.waitFor(() => expect(imageUploadState.uploading).toBe(0))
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
    const insert = vi.fn<Insert>(() => ({ replaced: true }))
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
    expect(blobsOf(sections)).toEqual([first, second])
    expect(replaceEmpty).toBe(true)
    expect(fake.touched).toBe(1)
    expect(fake.inserted).toEqual([])
  })

  // FR-IMAGE-007
  it('adds nothing when no image uploaded', async () => {
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    fetchMock.mockResolvedValue(new Response('', { status: 500 }))
    await addImages([png('a.png')], insert)
    expect(noticesState.noticeTone).toBe('error')
    expect(insert).not.toHaveBeenCalled()
    expect(fake.inserted).toEqual([])
  })

  // FR-IMAGE-009: on another page, one error names every image not added,
  // together with the images that did not upload.
  it('names the images it did not add once the member left the page', async () => {
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    fetchMock.mockImplementation(async (url: string) => {
      fake.selectedId = newDocumentId()
      const name = new URL(url, 'http://localhost').searchParams.get('name')
      if (name === 'failed.png') return new Response('', { status: 500 })
      return uploaded(newDocumentId(), name)
    })
    await addImages([png('a.png'), png('failed.png'), png('b.png')], insert)
    expect(insert).not.toHaveBeenCalled()
    expect(fake.inserted).toEqual([])
    expect(noticesState.noticeTone).toBe('error')
    const error = noticesState.editorNotice
    expect(error).toContain('Could not upload “failed.png”')
    expect(error).toContain(
      '“a.png” and “b.png” were not added: you left the page before they finished uploading.',
    )
  })

  // FR-IMAGE-009: back on the page, or with the editor that took the paste
  // gone, the images go right after the block they were added at, in one
  // change of the block list.
  it('adds the images after their block when the page editor is gone', async () => {
    fake.sections = [{ id: 'before' }, { id: 'section' }, { id: 'after' }]
    fetchMock.mockImplementation(async (url: string) =>
      uploaded(
        newDocumentId(),
        new URL(url, 'http://localhost').searchParams.get('name'),
      ),
    )
    const gone = vi.fn<Insert>(() => null)
    await addImages([png('a.png'), png('b.png')], gone)
    expect(gone).toHaveBeenCalledTimes(1)
    expect(fake.inserted).toHaveLength(1)
    expect(fake.inserted[0]?.index).toBe(2)
    const added = (fake.inserted[0]?.sections ?? []) as PageSectionEntry[]
    expect(added.map((section) => section.image?.alt)).toEqual(['a', 'b'])
    expect(noticesState.editorNotice).toBe('')

    // The "+" menu has no editor: the same path, at the end when the block
    // is gone.
    await addImages([png('c.png')], null, { section: 'removed' })
    expect(fake.inserted[1]?.index).toBe(3)

    // A block list that refuses them: one error names them.
    fake.insertSucceeds = false
    await addImages([png('d.png')], null)
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toBe(
      '“d.png” was not added: the page could not take it.',
    )
  })

  // FR-IMAGE-013
  it('uploads nothing on a page the member cannot write', () => {
    fake.writable = false
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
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
    await expect(shareImagesWith(blocks, PAGE)).resolves.toBe(true)
    expect(
      fetchMock.mock.calls.map(([url, init]) => [url, (init as RequestInit).method]),
    ).toEqual([
      [`/api/blobs/${blob}/references/${PAGE}`, 'PUT'],
      [`/api/blobs/${other}/references/${PAGE}`, 'PUT'],
    ])
  })

  // FR-IMAGE-023: a stored page is not trusted to hold valid blob ids.
  it('never sends a blob id that is not a UUID', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    const odd = [
      { id: 'e', type: 'image', image: { blob: '..' } },
      { id: 'f', type: 'image', image: { blob: '../../users' } },
      { id: 'g', type: 'image', image: { blob: 42 } },
      { id: 'h', type: 'image' },
    ] as unknown as PageSectionEntry[]
    await expect(shareImagesWith([...odd, blocks[0] as PageSectionEntry], PAGE))
      .resolves.toBe(true)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `/api/blobs/${blob}/references/${PAGE}`,
    ])
  })

  // FR-IMAGE-022, FR-IMAGE-023: the caller warns; nothing is shown here.
  it('resolves to false when a reference could not be added', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(shareImagesWith(blocks, PAGE)).resolves.toBe(false)
    expect(noticesState.editorNotice).toBe('')
  })

  it('asks nothing for blocks without images', async () => {
    await expect(
      shareImagesWith([blocks[1] as PageSectionEntry], PAGE),
    ).resolves.toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
