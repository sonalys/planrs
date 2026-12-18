import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api/client'
import { documentId, newDocumentId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { clearNotices, noticesState } from '@/lib/app/core/notices.svelte'

const fake = vi.hoisted(() => ({
  writable: true,
  selectedId: null as string | null,
  touched: 0,
  sections: [] as Array<{ id: string }>,
  inserted: [] as Array<{
    index: number | { after: string } | { before: string }
    sections: unknown[]
  }>,
  insertSucceeds: true,
  online: true,

  queued: [] as Array<{ file: File; page: string; blob: string }>,
  queueFails: null as Error | null,
  references: [] as Array<{ blob: string; document: string }>,
  flushes: 0,

  pageBlobs: [] as string[],

  dropped: [] as string[],
}))
vi.mock('@/lib/api/blobQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/blobQueue')>()),
  dropQueuedUpload: async (blob: string) => {
    fake.dropped.push(blob)
  },
  queueBlobReference: async (target: { blob: string; document: string }) => {
    if (fake.queueFails) throw fake.queueFails
    fake.references.push({ blob: target.blob, document: target.document })
  },
}))

vi.mock('@/lib/app/core/connection.svelte', async () => {
  const { WorkspaceClient } = await import('@/lib/api/workspaceSocket')
  const isOnline = () =>
    fake.online &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  const client = new WorkspaceClient({ isOnline })
  client.queueBlobUpload = async (file: Blob & { name?: string }, page) => {
    if (fake.queueFails) throw fake.queueFails
    const blob = documentId(
      `0190a000-0000-7000-8000-${String(fake.queued.length + 1).padStart(12, '0')}`,
    )
    fake.queued.push({ file: file as File, page, blob })
    return blob
  }
  client.flushDocumentMutations = async () => {
    if (!isOnline()) return false
    fake.flushes += 1
    return false
  }
  client.rememberUploadedBlob = async () => {}
  return {
    connectionState: {
      get networkOnline() {
        return fake.online
      },
    },
    workspace: client,
  }
})

vi.mock('@/lib/app/core/access.svelte', () => ({
  requirePageWrite: () => fake.writable,
}))
vi.mock('@/lib/app/core/documents.svelte', () => ({
  touchSelectedDocument: () => {
    fake.touched += 1
  },
}))
vi.mock('./pageSections.svelte', () => ({
  findPageSection: () => null,
  forgetSectionState: () => {},
  pageImageBlobs: () => new Set(fake.pageBlobs),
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

const {
  IMAGE_SIZE_LIMIT,
  imageUploadState,
  pasteImageFiles,
  reportRejectedImages,
  shareImagesWith,
} = await import('./imageUpload.svelte')

const { QueueStorageError } = await import('@/lib/api/blobQueue')

const PAGE = documentId('0190a000-0000-7000-8000-0000000000a1')

function png(name: string, size?: number): File {
  const file = new File(['png'], name, { type: 'image/png' })
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size })
  return file
}

function uploaded(id: string, name: string | null): Response {
  return new Response(
    JSON.stringify({
      id,
      name,
      media_type: 'image/png',
      size: 3,
      sha256: 'ab',
    }),
    { status: 201, headers: { 'Content-Type': 'application/json' } },
  )
}

let imageAnswer: { width: number; height: number } | 'error' = {
  width: 640,
  height: 480,
}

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
  await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(calls + sent))
  await vi.waitFor(() => expect(imageUploadState.uploading).toBe(0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function blobsOf(sections: unknown[] | undefined): unknown[] {
  return (
    (sections as PageSectionEntry[] | undefined)?.map(
      (section) => section.image?.blob,
    ) ?? []
  )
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
  fake.references = []
  fake.flushes = 0
  fake.pageBlobs = []
  fake.dropped = []
  imageAnswer = { width: 640, height: 480 }
  clearNotices()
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
  it('reads the natural size from an object URL it always revokes', async () => {
    fetchMock.mockImplementation(async () => uploaded(newDocumentId(), 'a.png'))
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('a.png')], insert)
    expect(created).toHaveLength(1)
    expect(revoked).toEqual(created)
    imageAnswer = { width: 0, height: 0 }
    await addImages([png('icon.svg')], insert)
    expect(insert.mock.calls[1]?.[0]?.[0]?.image).toEqual({
      blob: expect.any(String),
      alt: 'icon',
    })
    imageAnswer = 'error'
    await addImages([png('odd.png')], insert)
    expect(insert.mock.calls[2]?.[0]?.[0]?.image).toEqual({
      blob: expect.any(String),
      alt: 'odd',
    })
    expect(revoked).toEqual(created)
    expect(created).toHaveLength(3)
  })
  it('names an image without a file name "Image" and sends no name', async () => {
    fetchMock.mockResolvedValueOnce(uploaded(newDocumentId(), null))
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('')], insert)
    const [url] = fetchMock.mock.calls[0] as [string]
    expect(new URL(url, 'http://localhost').searchParams.has('name')).toBe(
      false,
    )
    expect(insert.mock.calls[0]?.[0]?.[0]?.image?.alt).toBe('Image')
  })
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
  it('never uploads an image over the size limit and names the limit', async () => {
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('huge.png', IMAGE_SIZE_LIMIT + 1)], insert)
    expect(insert).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toContain('“huge.png”')
    expect(noticesState.editorNotice).toContain('50 MiB')
  })
  it('keeps the images that uploaded when others fail, and queues server or proxy errors offline', async () => {
    const kept = newDocumentId()
    fetchMock.mockImplementation(async (url: string) => {
      const name = new URL(url, 'http://localhost').searchParams.get('name')
      if (name === 'refused.png') {
        return new Response(
          JSON.stringify({
            planrs_error: true,
            code: 'FORBIDDEN',
            error: 'Forbidden',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (name === 'large.png') return new Response('', { status: 413 })
      if (name === 'missing.png') return new Response('', { status: 404 })
      if (name === 'broken.png') return new Response('oops', { status: 500 })
      if (name === 'proxy.png') {
        return new Response('<html>login</html>', { status: 201 })
      }
      return uploaded(kept, name)
    })
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages(
      [
        png('kept.png'),
        new File(['text'], 'notes.txt', { type: 'text/plain' }),
        png('refused.png'),
        png('large.png'),
        png('missing.png'),
        png('broken.png'),
        png('proxy.png'),
      ],
      insert,
    )
    const brokenBlob = fake.queued.find(
      (entry) => entry.file.name === 'broken.png',
    )?.blob
    const proxyBlob = fake.queued.find(
      (entry) => entry.file.name === 'proxy.png',
    )?.blob
    expect(blobsOf(insert.mock.calls[0]?.[0])).toEqual([
      kept,
      brokenBlob,
      proxyBlob,
    ])
    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(fake.queued.map((entry) => entry.file.name).sort()).toEqual([
      'broken.png',
      'proxy.png',
    ])
    const error = noticesState.editorNotice
    expect(noticesState.noticeTone).toBe('error')
    expect(error).toContain(
      'Could not upload “refused.png”: you cannot add images to this page.',
    )
    expect(error).toContain('“large.png” is larger than the 50 MiB limit')
    expect(error).toContain(
      'Could not upload “missing.png”: the page was not found.',
    )
    expect(error).not.toContain('kept.png')
    expect(error).not.toContain('broken.png')
    expect(error).not.toContain('proxy.png')
  })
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
    pasteImageFiles(
      'section',
      [png('first.png'), png('second.png')],
      true,
      insert,
    )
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
  it('adds nothing when no image uploaded', async () => {
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    fetchMock.mockResolvedValue(new Response('', { status: 400 }))
    await addImages([png('a.png')], insert)
    expect(noticesState.noticeTone).toBe('error')
    expect(insert).not.toHaveBeenCalled()
    expect(fake.inserted).toEqual([])
  })
  it('names the images it did not add once the member left the page', async () => {
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    fetchMock.mockImplementation(async (url: string) => {
      fake.selectedId = newDocumentId()
      const name = new URL(url, 'http://localhost').searchParams.get('name')
      if (name === 'failed.png') return new Response('', { status: 400 })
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
    expect(fake.inserted[0]?.index).toEqual({ after: 'section' })
    const added = (fake.inserted[0]?.sections ?? []) as PageSectionEntry[]
    expect(added.map((section) => section.image?.alt)).toEqual(['a', 'b'])
    expect(noticesState.editorNotice).toBe('')
    await addImages([png('c.png')], null, { section: 'removed' })
    expect(fake.inserted[1]?.index).toBe(3)
    fake.insertSucceeds = false
    await addImages([png('d.png')], null)
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toBe(
      '“d.png” was not added: the page could not take it.',
    )
  })
  it('uploads nothing on a page the member cannot write', () => {
    fake.writable = false
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    pasteImageFiles('section', [png('a.png')], false, insert)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('adding images offline', () => {
  async function addOffline(
    files: File[],
    insert: Insert | null,
  ): Promise<void> {
    pasteImageFiles('section', files, false, insert)
    await vi.waitFor(() => expect(imageUploadState.uploading).toBe(0))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  it('keeps the image on the device and adds its block at once', async () => {
    fake.online = false
    const file = png('Plan.png')
    const insert = vi.fn<Insert>(() => {
      expect(fake.queued).toHaveLength(1)
      return { replaced: false }
    })
    await addOffline([file], insert)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fake.queued).toEqual([
      { file, page: PAGE, blob: expect.any(String) },
    ])
    expect(insert.mock.calls[0]?.[0]).toEqual([
      {
        id: expect.any(String),
        type: 'image',
        image: {
          blob: fake.queued[0]?.blob,
          width: 640,
          height: 480,
          alt: 'Plan',
        },
      },
    ])
    expect(noticesState.editorNotice).toBe('')
    expect(fake.flushes).toBe(0)
  })
  it('queues an image whose upload got no answer', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('a.png')], insert)
    expect(fake.queued.map((entry) => entry.file.name)).toEqual(['a.png'])
    expect(blobsOf(insert.mock.calls[0]?.[0])).toEqual([fake.queued[0]?.blob])
    expect(noticesState.editorNotice).toBe('')
    expect(fake.flushes).toBe(1)
  })
  it('keeps no image over the size limit', async () => {
    fake.online = false
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addOffline([png('huge.png', IMAGE_SIZE_LIMIT + 1)], insert)
    expect(fake.queued).toEqual([])
    expect(insert).not.toHaveBeenCalled()
    expect(noticesState.editorNotice).toContain('50 MiB')
  })
  it('adds no block when the device cannot keep the image', async () => {
    fake.online = false
    fake.queueFails = new QueueStorageError(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    )
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addOffline([png('a.png')], insert)
    expect(insert).not.toHaveBeenCalled()
    expect(fake.inserted).toEqual([])
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toBe(
      'Could not keep “a.png” on this device to upload later: its storage is full or unavailable.',
    )
  })
  it('does not take a blob document that was not made for full storage', async () => {
    fake.online = false
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    fake.queueFails = new ApiError(200, 'The parent is not a page')
    await addOffline([png('a.png')], insert)
    expect(noticesState.editorNotice).toBe(
      'Could not upload “a.png”: the server refused it.',
    )
    fake.queueFails = new Error('The local document could not be made')
    await addOffline([png('b.png')], insert)
    expect(noticesState.editorNotice).toBe('Could not upload “b.png”.')
    expect(insert).not.toHaveBeenCalled()
  })
  it('keeps the bytes of the images the page took after all', async () => {
    fake.online = false
    fake.insertSucceeds = false
    fake.pageBlobs = ['0190a000-0000-7000-8000-000000000001']
    await addOffline([png('a.png'), png('b.png')], null)
    expect(fake.queued.map((entry) => entry.blob)).toEqual([
      '0190a000-0000-7000-8000-000000000001',
      '0190a000-0000-7000-8000-000000000002',
    ])
    expect(fake.dropped).toEqual(['0190a000-0000-7000-8000-000000000002'])
    expect(noticesState.noticeTone).toBe('error')
  })
  it('adds no block when the server refuses its blob document', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    fake.queueFails = new ApiError(
      403,
      'Forbidden',
      'FORBIDDEN',
      undefined,
      true,
    )
    const insert = vi.fn<Insert>(() => ({ replaced: false }))
    await addImages([png('a.png')], insert)
    expect(insert).not.toHaveBeenCalled()
    expect(noticesState.editorNotice).toBe(
      'Could not upload “a.png”: you cannot add images to this page.',
    )
  })
  it('names the queued images the server refused', () => {
    const record = {
      key: 'k',
      blob: newDocumentId(),
      document: PAGE,
      media_type: 'image/png',
      size: 3,
      owner: null,
      queuedAt: 0,
    }
    reportRejectedImages([
      { ...record, kind: 'upload', name: 'a.png' },
      { ...record, kind: 'upload', name: '' },
    ])
    expect(noticesState.noticeTone).toBe('error')
    expect(noticesState.editorNotice).toBe(
      '“a.png” and an image added offline could not be uploaded: the server refused them.',
    )

    reportRejectedImages([{ ...record, kind: 'reference', name: '' }])
    expect(noticesState.noticeTone).toBe('warning')
    expect(noticesState.editorNotice).toBe(
      'Some images may not be visible to other readers of this page.',
    )
  })
})

describe('sharing images with a page', () => {
  const blob = newDocumentId()
  const other = newDocumentId()
  const blocks: PageSectionEntry[] = [
    { id: 'a' as PageSectionEntry['id'], type: 'image', image: { blob } },
    { id: 'b' as PageSectionEntry['id'], type: 'text', value: '<p>x</p>' },
    { id: 'c' as PageSectionEntry['id'], type: 'image', image: { blob } },
    {
      id: 'd' as PageSectionEntry['id'],
      type: 'image',
      image: { blob: other },
    },
  ]

  function graphqlRefOk(): Response {
    return new Response(JSON.stringify({ data: { addBlobReference: true } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  function sentGraphqlRefs(
    mock: ReturnType<typeof vi.fn>,
  ): Array<[string, string]> {
    return mock.mock.calls.flatMap(([url, init]) => {
      if (String(url) !== '/api/graphql') return []
      const body = JSON.parse(String((init as RequestInit).body ?? '{}')) as {
        query?: string
        variables?: { blobId?: string; documentId?: string }
      }
      if (!body.query?.includes('AddBlobReference')) return []
      return [
        [String(body.variables?.blobId), String(body.variables?.documentId)],
      ]
    })
  }
  it('adds the page as a referrer of each blob once', async () => {
    fetchMock.mockImplementation(async () => graphqlRefOk())
    await expect(shareImagesWith(blocks, PAGE)).resolves.toBe(true)
    expect(sentGraphqlRefs(fetchMock)).toEqual([
      [blob, PAGE],
      [other, PAGE],
    ])
  })
  it('never sends a blob id that is not a UUID', async () => {
    fetchMock.mockImplementation(async () => graphqlRefOk())
    const odd = [
      { id: 'e', type: 'image', image: { blob: '..' } },
      { id: 'f', type: 'image', image: { blob: '../../users' } },
      { id: 'g', type: 'image', image: { blob: 42 } },
      { id: 'h', type: 'image' },
    ] as unknown as PageSectionEntry[]
    await expect(
      shareImagesWith([...odd, blocks[0] as PageSectionEntry], PAGE),
    ).resolves.toBe(true)
    expect(sentGraphqlRefs(fetchMock)).toEqual([[blob, PAGE]])
  })
  it('resolves to false when a reference could not be added', async () => {
    fetchMock.mockResolvedValueOnce(graphqlRefOk())
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    await expect(shareImagesWith(blocks, PAGE)).resolves.toBe(false)
    expect(fake.references).toEqual([])
    expect(noticesState.editorNotice).toBe('')
  })
  it('queues a reference that cannot reach the server instead of failing', async () => {
    fetchMock.mockResolvedValueOnce(graphqlRefOk())
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(shareImagesWith(blocks, PAGE)).resolves.toBe(true)
    expect(fake.references).toEqual([{ blob: other, document: PAGE }])
  })
  it('queues every reference while offline', async () => {
    fake.online = false
    await expect(shareImagesWith(blocks, PAGE)).resolves.toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fake.references).toEqual([
      { blob, document: PAGE },
      { blob: other, document: PAGE },
    ])
  })
  it('resolves to false when a reference cannot be queued', async () => {
    fake.online = false
    fake.queueFails = new Error('IndexedDB is unavailable')
    await expect(shareImagesWith(blocks, PAGE)).resolves.toBe(false)
  })

  it('asks nothing for blocks without images', async () => {
    await expect(
      shareImagesWith([blocks[1] as PageSectionEntry], PAGE),
    ).resolves.toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('adds the page as a referrer of each link thumbnail once', async () => {
    fetchMock.mockImplementation(async () => graphqlRefOk())
    const thumbnail = newDocumentId()
    const links = [
      {
        id: 'l1',
        type: 'link',
        link: {
          href: 'https://example.com/a',
          preview: { title: 'A', image: { blob: thumbnail } },
        },
      },
      {
        id: 'l2',
        type: 'link',
        link: {
          href: 'https://example.com/b',
          preview: { title: 'B', image: { blob: thumbnail } },
        },
      },
      { id: 'l3', type: 'link', link: { href: 'https://example.com/c' } },
      {
        id: 'l4',
        type: 'link',
        link: {
          href: 'https://example.com/d',
          preview: { title: 'D', image: { blob: '../../users' } },
        },
      },
      {
        id: 'l5',
        type: 'link',
        link: {
          href: 'https://example.com/e',
          preview: { title: 'E', image: { blob } },
        },
      },
    ] as unknown as PageSectionEntry[]
    await expect(
      shareImagesWith([...links, blocks[0] as PageSectionEntry], PAGE),
    ).resolves.toBe(true)
    expect(sentGraphqlRefs(fetchMock)).toEqual([
      [thumbnail, PAGE],
      [blob, PAGE],
    ])
  })
  it('registers blob references for file blocks', async () => {
    const fileBlob = documentId('0190a000-0000-7000-8000-0000000000f1')
    const localFetch = vi.fn().mockImplementation(async () => graphqlRefOk())
    vi.stubGlobal('fetch', localFetch)
    const fileBlocks = [
      {
        id: 'f1',
        type: 'file',
        file: {
          blob: fileBlob,
          name: 'brief.pdf',
          mediaType: 'application/pdf',
          size: 4096,
        },
      },
      {
        id: 'f2',
        type: 'file',
        file: {
          blob: fileBlob,
          name: 'brief-dup.pdf',
          mediaType: 'application/pdf',
          size: 4096,
        },
      },
      {
        id: 'f3',
        type: 'file',
        file: {
          blob: '../escape',
          name: 'bad.bin',
          mediaType: 'application/octet-stream',
          size: 10,
        },
      },
    ] as unknown as PageSectionEntry[]
    await expect(shareImagesWith(fileBlocks, PAGE)).resolves.toBe(true)
    expect(sentGraphqlRefs(localFetch)).toEqual([[fileBlob, PAGE]])
  })
})
