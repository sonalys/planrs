import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api/client'
import { clearNotices, noticesState } from '@/lib/app/core/notices.svelte'
import { documentId, newDocumentId } from '@/lib/models/ids'
import { FILE_SIZE_LIMIT, type FileBlockConfig } from '@/lib/models/page/file'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: the file picker accepts any file type and multiple files and
 * cleans up on change or cancel (FR-FILE-001); online uploads post to
 * /api/blobs, cache bytes locally, and probe dimensions only for images
 * (FR-FILE-002); files over 50 MiB are rejected online and offline
 * (FR-FILE-003); server failures, upload counter, and navigation aborts report
 * clearly (FR-FILE-004); offline or unreachable uploads queue via
 * queueBlobUpload and handle full storage cleanly (FR-FILE-005); read-only
 * pages upload nothing (FR-FILE-014).
 */

type FileSectionEntry = PageSectionEntry & { file?: FileBlockConfig }

const fake = vi.hoisted(() => ({
  writable: true,
  selectedId: null as string | null,
  touched: 0,
  sections: [] as Array<{ id: string; type?: string; file?: { blob: string } }>,
  inserted: [] as Array<{
    index: number | { after: string } | { before: string }
    sections: unknown[]
  }>,
  insertSucceeds: true,
  online: true,
  queued: [] as Array<{ file: File; page: string; blob: string }>,
  queueFails: null as Error | null,
  flushes: 0,
  dropped: [] as string[],
  cached: [] as Array<{
    blob: string
    name?: string
    mediaType?: string
    owner: string | null
  }>,
}))

vi.mock('@/lib/api/blobQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/blobQueue')>()),
  cacheBlobData: async (
    blob: string,
    _data: Blob,
    meta: { name?: string; mediaType?: string; owner: string | null },
  ) => {
    fake.cached.push({ blob, ...meta })
    return 'sha256-test'
  },
  dropQueuedUpload: async (blob: string) => {
    fake.dropped.push(blob)
  },
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: {
    get networkOnline() {
      return fake.online
    },
  },
  workspace: {
    deviceOwner: () => 'user-1',
    queueBlobUpload: async (file: File, page: string) => {
      if (fake.queueFails) throw fake.queueFails
      const blob = `0190a000-0000-7000-8000-${String(fake.queued.length + 1).padStart(12, '0')}`
      fake.queued.push({ file, page, blob })
      return blob
    },
    flushDocumentMutations: async () => {
      fake.flushes += 1
      return false
    },
  },
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  requirePageWrite: () => fake.writable,
}))

vi.mock('@/lib/app/core/documents.svelte', () => ({
  touchSelectedDocument: () => {
    fake.touched += 1
  },
}))

vi.mock('./pageDocument.svelte', () => ({
  pageDocumentState: {
    collabDoc: null,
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
  insertPageSectionsAt: async (
    index: number | { after: string } | { before: string },
    sections: unknown[],
  ) => {
    fake.inserted.push({ index, sections })
    return fake.insertSucceeds
  },
}))

vi.mock('@/lib/app/core/routing.svelte', () => ({
  routingState: {
    get selectedId() {
      return fake.selectedId
    },
  },
}))

const { fileUploadState, pickAnyFiles, uploadFileBlocks } = await import(
  './fileUpload.svelte'
)
const { QueueStorageError } = await import('@/lib/api/blobQueue')

const PAGE = documentId('0190a000-0000-7000-8000-0000000000b1')

function makeFile(
  name: string,
  type: string,
  size?: number,
  content = 'data',
): File {
  const file = new File([content], name, { type })
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size })
  return file
}

function uploadResponse(
  id: string,
  name: string | null,
  mediaType: string,
  size: number,
): Response {
  return new Response(
    JSON.stringify({ id, name, media_type: mediaType, size, sha256: 'ab' }),
    { status: 201, headers: { 'Content-Type': 'application/json' } },
  )
}

let imageAnswer: { width: number; height: number } | 'error' = {
  width: 800,
  height: 600,
}
let imageConstructed = 0

class FakeImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  naturalWidth = 0
  naturalHeight = 0
  constructor() {
    imageConstructed += 1
  }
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
let createdUrls: string[]
let revokedUrls: string[]

type Insert = (
  sections: PageSectionEntry[],
  replaceEmpty: boolean,
) => { replaced: boolean } | null

async function runUpload(
  files: File[],
  insert: Insert | null,
  options: { section?: string; replaceEmpty?: boolean } = {},
): Promise<void> {
  uploadFileBlocks(
    options.section ?? 'section',
    files,
    options.replaceEmpty ?? false,
    insert,
  )
  await vi.waitFor(() => expect(fileUploadState.uploading).toBe(0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  fake.writable = true
  fake.selectedId = PAGE
  fake.touched = 0
  fake.sections = []
  fake.inserted = []
  fake.insertSucceeds = true
  fake.online = true
  fake.queued = []
  fake.queueFails = null
  fake.flushes = 0
  fake.dropped = []
  fake.cached = []
  imageAnswer = { width: 800, height: 600 }
  imageConstructed = 0
  clearNotices()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('Image', FakeImage)
  createdUrls = []
  revokedUrls = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:file-test/${createdUrls.length + 1}`
    createdUrls.push(url)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revokedUrls.push(url)
  })
})

afterEach(() => {
  for (const node of document.querySelectorAll('input[data-file-picker]')) {
    node.remove()
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('pickAnyFiles', () => {
  // FR-FILE-001
  it('opens a multi-file picker accepting any type and cleans up on change', () => {
    const onFiles = vi.fn()
    const clickSpy = vi
      .spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementation(() => {})

    pickAnyFiles(onFiles)

    expect(clickSpy).toHaveBeenCalledTimes(1)
    const input = document.querySelector<HTMLInputElement>(
      'input[data-file-picker]',
    )
    expect(input).not.toBeNull()
    expect(input?.type).toBe('file')
    expect(input?.multiple).toBe(true)
    expect(input?.getAttribute('accept')).toBeNull()

    const pdf = makeFile('report.pdf', 'application/pdf')
    const png = makeFile('chart.png', 'image/png')
    Object.defineProperty(input, 'files', { value: [pdf, png] })
    input?.dispatchEvent(new Event('change'))

    expect(onFiles).toHaveBeenCalledTimes(1)
    expect(onFiles).toHaveBeenCalledWith([pdf, png])
    expect(document.querySelector('input[data-file-picker]')).toBeNull()
  })

  // FR-FILE-001
  it('inserts nothing and removes the input when cancelled', () => {
    const onFiles = vi.fn()
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})

    pickAnyFiles(onFiles)
    const input = document.querySelector<HTMLInputElement>(
      'input[data-file-picker]',
    )
    expect(input).not.toBeNull()

    input?.dispatchEvent(new Event('cancel'))

    expect(onFiles).not.toHaveBeenCalled()
    expect(document.querySelector('input[data-file-picker]')).toBeNull()
  })
})

describe('online file uploads', () => {
  // FR-FILE-002
  it('uploads non-image files without probing image dimensions and caches locally', async () => {
    const blob = newDocumentId()
    fetchMock.mockResolvedValueOnce(
      uploadResponse(blob, 'Quarterly.pdf', 'application/pdf', 4096),
    )
    const pdf = makeFile('Quarterly.pdf', 'application/pdf', 4096)
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    await runUpload([pdf], insert)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const query = new URL(url, 'http://localhost').searchParams
    expect(url.startsWith('/api/blobs?')).toBe(true)
    expect(query.get('document')).toBe(PAGE)
    expect(query.get('name')).toBe('Quarterly.pdf')
    expect(init.method).toBe('POST')
    expect(init.body).toBe(pdf)

    // Non-image files never construct Image or allocate object URLs.
    expect(imageConstructed).toBe(0)
    expect(createdUrls).toEqual([])

    expect(fake.cached).toEqual([
      {
        blob,
        name: 'Quarterly.pdf',
        mediaType: 'application/pdf',
        owner: 'user-1',
      },
    ])
    const sections = insert.mock.calls[0]?.[0] as FileSectionEntry[]
    expect(sections).toEqual([
      {
        id: expect.any(String),
        type: 'file',
        file: {
          blob,
          name: 'Quarterly.pdf',
          mediaType: 'application/pdf',
          size: 4096,
        },
      },
    ])
    expect(fake.touched).toBe(1)
  })

  // FR-FILE-002
  it('probes natural dimensions for image files and revokes temporary object URLs', async () => {
    const blob = newDocumentId()
    fetchMock.mockResolvedValueOnce(
      uploadResponse(blob, 'photo.png', 'image/png', 1024),
    )
    const png = makeFile('photo.png', 'image/png', 1024)
    const insert = vi.fn<Insert>(() => ({ replaced: true }))

    await runUpload([png], insert, { replaceEmpty: true })

    expect(imageConstructed).toBe(1)
    expect(createdUrls).toHaveLength(1)
    expect(revokedUrls).toEqual(createdUrls)
    const sections = insert.mock.calls[0]?.[0] as FileSectionEntry[]
    expect(sections[0]?.file).toEqual({
      blob,
      name: 'photo.png',
      mediaType: 'image/png',
      size: 1024,
      width: 800,
      height: 600,
    })
    expect(insert.mock.calls[0]?.[1]).toBe(true)
  })

  // FR-FILE-003
  it('rejects files over the 50 MiB limit without affecting valid files', async () => {
    const keptBlob = newDocumentId()
    fetchMock.mockResolvedValueOnce(
      uploadResponse(keptBlob, 'small.txt', 'text/plain', 12),
    )
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    await runUpload(
      [
        makeFile('huge.zip', 'application/zip', FILE_SIZE_LIMIT + 1),
        makeFile('small.txt', 'text/plain', 12),
      ],
      insert,
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const sections = insert.mock.calls[0]?.[0] as FileSectionEntry[]
    expect(sections).toHaveLength(1)
    expect(sections[0]?.file?.blob).toBe(keptBlob)
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toContain('“huge.zip”')
    expect(noticesState.editorNotice).toContain('50 MiB')
  })

  // FR-FILE-004
  it('tracks uploading count, preserves file order, and reports server failures', async () => {
    const resolvers = new Map<string, (response: Response) => void>()
    fetchMock.mockImplementation(
      (url: string) =>
        new Promise<Response>((resolve) => {
          const name =
            new URL(url, 'http://localhost').searchParams.get('name') ?? ''
          resolvers.set(name, resolve)
        }),
    )

    const firstBlob = newDocumentId()
    const thirdBlob = newDocumentId()
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    uploadFileBlocks(
      'section',
      [
        makeFile('first.pdf', 'application/pdf', 100),
        makeFile('forbidden.pdf', 'application/pdf', 100),
        makeFile('third.zip', 'application/zip', 200),
      ],
      false,
      insert,
    )

    await vi.waitFor(() => expect(resolvers.size).toBe(3))
    expect(fileUploadState.uploading).toBe(3)

    resolvers.get('third.zip')?.(
      uploadResponse(thirdBlob, 'third.zip', 'application/zip', 200),
    )
    await vi.waitFor(() => expect(fileUploadState.uploading).toBe(2))
    expect(insert).not.toHaveBeenCalled()

    resolvers.get('forbidden.pdf')?.(new Response('denied', { status: 403 }))
    resolvers.get('first.pdf')?.(
      uploadResponse(firstBlob, 'first.pdf', 'application/pdf', 100),
    )

    await vi.waitFor(() => expect(fileUploadState.uploading).toBe(0))
    await vi.waitFor(() => expect(insert).toHaveBeenCalledTimes(1))

    const sections = insert.mock.calls[0]?.[0] as FileSectionEntry[]
    expect(sections.map((section) => section.file?.blob)).toEqual([
      firstBlob,
      thirdBlob,
    ])
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toContain(
      'Could not upload “forbidden.pdf”: you cannot add files to this page.',
    )
  })

  // FR-FILE-004
  it('inserts nothing and reports an error when the member leaves the page mid-upload', async () => {
    fetchMock.mockImplementationOnce(async () => {
      fake.selectedId = newDocumentId()
      return uploadResponse(
        newDocumentId(),
        'slides.pptx',
        'application/pdf',
        50,
      )
    })
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    await runUpload([makeFile('slides.pptx', 'application/pdf', 50)], insert)

    expect(insert).not.toHaveBeenCalled()
    expect(fake.inserted).toEqual([])
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toContain(
      '“slides.pptx” was not added: you left the page before it finished uploading.',
    )
  })

  // FR-FILE-004
  it('falls back to insertPageSectionsAt when the editor insert callback returns null', async () => {
    fake.sections = [{ id: 'before' }, { id: 'section' }, { id: 'after' }]
    const blob = newDocumentId()
    fetchMock.mockResolvedValueOnce(
      uploadResponse(blob, 'data.csv', 'text/csv', 64),
    )
    const gone = vi.fn<Insert>(() => null)

    await runUpload([makeFile('data.csv', 'text/csv', 64)], gone)

    expect(gone).toHaveBeenCalledTimes(1)
    expect(fake.inserted).toHaveLength(1)
    expect(fake.inserted[0]?.index).toEqual({ after: 'section' })
    const added = fake.inserted[0]?.sections as FileSectionEntry[]
    expect(added[0]?.file?.blob).toBe(blob)
  })

  // FR-FILE-014
  it('uploads nothing when the page is read-only', () => {
    fake.writable = false
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    uploadFileBlocks(
      'section',
      [makeFile('spec.pdf', 'application/pdf', 100)],
      false,
      insert,
    )

    expect(fetchMock).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
  })
})

describe('offline and network-error queueing', () => {
  // FR-FILE-005
  it('queues files offline without network calls and inserts blocks immediately', async () => {
    fake.online = false
    const file = makeFile('archive.zip', 'application/zip', 2048)
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    await runUpload([file], insert)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(fake.queued).toEqual([
      { file, page: PAGE, blob: expect.any(String) },
    ])
    const sections = insert.mock.calls[0]?.[0] as FileSectionEntry[]
    expect(sections).toEqual([
      {
        id: expect.any(String),
        type: 'file',
        file: {
          blob: fake.queued[0]?.blob,
          name: 'archive.zip',
          mediaType: 'application/zip',
          size: 2048,
        },
      },
    ])
    expect(fake.flushes).toBe(0)
    expect(noticesState.editorNotice).toBe('')
  })

  // FR-FILE-005
  it('falls back to queueing on NetworkError while online and triggers flush', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    await runUpload([makeFile('notes.md', 'text/markdown', 512)], insert)

    expect(fake.queued).toHaveLength(1)
    expect(insert).toHaveBeenCalledTimes(1)
    expect(fake.flushes).toBe(1)
    expect(noticesState.editorNotice).toBe('')
  })

  // FR-FILE-003, FR-FILE-005
  it('enforces the 50 MiB limit offline too', async () => {
    fake.online = false
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    await runUpload(
      [makeFile('video.mp4', 'video/mp4', FILE_SIZE_LIMIT + 1)],
      insert,
    )

    expect(fake.queued).toEqual([])
    expect(insert).not.toHaveBeenCalled()
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toContain('50 MiB')
  })

  // FR-FILE-005
  it('reports storage failure when QueueStorageError occurs and inserts no block', async () => {
    fake.online = false
    fake.queueFails = new QueueStorageError(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    )
    const insert = vi.fn<Insert>(() => ({ replaced: false }))

    await runUpload(
      [makeFile('dump.bin', 'application/octet-stream', 10)],
      insert,
    )

    expect(insert).not.toHaveBeenCalled()
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toBe(
      'Could not keep “dump.bin” on this device to upload later: its storage is full or unavailable.',
    )

    // Non-storage errors report as upload failures rather than full storage.
    fake.queueFails = new ApiError(200, 'Parent rejected')
    await runUpload(
      [makeFile('other.bin', 'application/octet-stream', 10)],
      insert,
    )
    expect(noticesState.editorNotice).toBe(
      'Could not upload “other.bin”: the server refused it.',
    )
  })

  // FR-FILE-005: drop queued uploads that never made it into the page
  it('drops unplaced queued uploads when insertion into the page fails', async () => {
    fake.online = false
    fake.insertSucceeds = false
    fake.sections = [
      {
        id: 'kept-sec',
        type: 'file',
        file: { blob: '0190a000-0000-7000-8000-000000000001' },
      },
    ]

    await runUpload(
      [
        makeFile('kept.pdf', 'application/pdf', 10),
        makeFile('lost.pdf', 'application/pdf', 10),
      ],
      null,
    )

    expect(fake.dropped).toEqual(['0190a000-0000-7000-8000-000000000002'])
    expect(noticesState.noticeTone).toBe('error')
  })
})
