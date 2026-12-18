import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { documentId, isDocumentId, type DocumentId } from '@/lib/models/ids'

const actualGraphql = await vi.hoisted(async () => ({
  graphqlRequest: null as typeof import('./graphql').graphqlRequest | null,
}))

vi.mock('./graphql', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./graphql')>()
  actualGraphql.graphqlRequest = actual.graphqlRequest
  return {
    ...actual,
    graphqlRequest: vi.fn((...args: Parameters<typeof actual.graphqlRequest>) =>
      actual.graphqlRequest(...args),
    ),
  }
})
vi.mock('./workspaceCore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./workspaceCore')>()
  return {
    ...actual,
    seedWorkspaceCore: vi.fn(async () => {}),
    workspaceCoreDocument: vi.fn(),
    workspaceCoreDocuments: vi.fn(),
    workspaceCoreFolderRelations: vi.fn(async () => []),
    workspaceCoreReconcileUploadedBlobs: vi.fn(async () => {}),
    workspaceCoreRelations: vi.fn(async () => []),
    workspaceCoreUploadedBlobMeta: vi.fn(async () => null),
    workspaceCoreUploadedBlobs: vi.fn(async () => ({
      items: [],
      next_cursor: null,
    })),
    workspaceCoreUpsertUploadedBlobs: vi.fn(async () => {}),
    workspaceCoreAddBlobReference: vi.fn(async () => {}),
  }
})
vi.mock('./offline', async (importOriginal) => {
  const original = await importOriginal<typeof import('./offline')>()
  return { ...original, putQueuedBlob: vi.fn(original.putQueuedBlob) }
})

import {
  type BlobQueueDrain,
  cacheBlobData,
  drainBlobQueue,
  dropQueuedUpload,
  hasQueuedUpload,
  QueueStorageError,
  queueBlobReference,
  queueBlobUpload,
  queuedImageStatus,
  readQueuedImage,
  reconcileDocumentBlobs,
  type RejectedBlob,
  restoreMissingBlob,
  watchBlobQueue,
} from './blobQueue'
import { ApiError } from './client'
import { graphqlRequest } from './graphql'
import {
  cacheDocumentInitial,
  cacheLocalBlob,
  newUpdateKey,
  putQueuedBlob,
  queueDocumentMutation,
  queuedBlobCount,
  readCachedBlob,
  readDocumentMutations,
  readQueuedBlob,
  readQueuedBlobKeys,
  removeQueuedBlob,
  resetUnsyncedDocuments,
} from './offline'
import { setSessionEndedHandler } from './sessionEnd'
import { initWasm, WasmCrdtDocument } from './wasm'
import { WorkspaceClient } from './workspaceSocket'

const PAGE = documentId('0190a000-0000-7000-8000-00000000b001')
const OTHER_PAGE = documentId('0190a000-0000-7000-8000-00000000b002')

let fetchMock: ReturnType<typeof vi.fn>
let sessionEnded: ReturnType<typeof vi.fn<() => void>>

function png(name: string, bytes = [1, 2, 3]): File {
  return new File([new Uint8Array(bytes)], name, { type: 'image/png' })
}

function gqlRefOk(): Response {
  return new Response(
    JSON.stringify({ data: { addBlobReference: true }, errors: [] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

function stored(id: string, name = 'x'): Response {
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

function requests(): string[] {
  return fetchMock.mock.calls.map(([url, init]) => {
    const method = (init as RequestInit).method
    const path = String(url)
    if (path === '/api/graphql') {
      const body = JSON.parse(String((init as RequestInit).body)) as {
        variables?: { blobId?: string; documentId?: string }
      }
      return `GQL ${body.variables?.blobId} → ${body.variables?.documentId}`
    }
    if (method === 'POST') {
      return `POST ${new URL(path, 'http://localhost').searchParams.get('id')}`
    }
    return `${method} ${path}`
  })
}

function answer(
  byBlob: Record<string, () => Response | Promise<Response>>,
): void {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const path = String(url)
    let blob: string | null | undefined
    if (path === '/api/graphql') {
      const body = JSON.parse(String(init.body)) as {
        variables?: { blobId?: string }
      }
      blob = body.variables?.blobId
    } else if (init.method === 'POST') {
      blob = new URL(path, 'http://localhost').searchParams.get('id')
    }
    const respond = byBlob[blob ?? '']
    if (!respond) throw new Error(`unexpected request ${path}`)
    return respond()
  })
}

async function queueUpload(
  blob: DocumentId,
  owner: string | null = null,
  page: DocumentId = PAGE,
): Promise<void> {
  await queueBlobUpload(png(`${blob.slice(-4)}.png`), {
    blob,
    page,
    owner,
    create: async () => {},
  })
}

const serverDocument = (id: string) => ({
  id,
  createdAt: '2026-12-02T00:00:00Z',
  updatedAt: '2026-12-02T00:00:00Z',
  propertiesJson: '{}',
})
beforeAll(async () => {
  await initWasm()
})

beforeEach(async () => {
  localStorage.clear()
  resetUnsyncedDocuments()
  for (const key of await readQueuedBlobKeys()) await removeQueuedBlob(key)
  vi.mocked(graphqlRequest)
    .mockReset()
    .mockImplementation((...args) => {
      if (!actualGraphql.graphqlRequest) {
        throw new Error('graphqlRequest not initialized')
      }
      return actualGraphql.graphqlRequest(...args)
    })
  vi.mocked(putQueuedBlob).mockClear()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  sessionEnded = vi.fn<() => void>()
  setSessionEndedHandler(sessionEnded)
})

afterEach(() => {
  window.dispatchEvent(new Event('offline'))
  vi.useRealTimers()
  setSessionEndedHandler(null)
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'locks')
})

const LONGEST_WAIT = 6 * 60_000

async function settle(): Promise<void> {
  for (let tick = 0; tick < 30; tick += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function useLocks() {
  const held = new Set<string>()
  const waiters = new Map<string, Array<() => void>>()
  const request = async (
    name: string,
    ...rest: unknown[]
  ): Promise<unknown> => {
    const callback = rest.at(-1) as (lock: { name: string } | null) => unknown
    const options = (rest.length > 1 ? rest[0] : {}) as {
      ifAvailable?: boolean
    }
    if (held.has(name)) {
      if (options.ifAvailable) return callback(null)
      await new Promise<void>((resolve) => {
        waiters.set(name, [...(waiters.get(name) ?? []), resolve])
      })
    } else {
      held.add(name)
    }
    try {
      return await callback({ name })
    } finally {
      const next = waiters.get(name)?.shift()
      if (next) next()
      else held.delete(name)
    }
  }
  const locks = { held, request }
  Object.defineProperty(navigator, 'locks', {
    value: locks,
    configurable: true,
  })
  return locks
}

describe('queueing an image', () => {
  it('makes the pending blob document and keeps the bytes', async () => {
    const client = new WorkspaceClient({
      isOnline: () => false,
      deviceOwner: () => 'u-ada',
    })
    const blob = await client.queueBlobUpload(png('Floor plan.png'), PAGE)

    expect(isDocumentId(blob)).toBe(true)
    expect(readDocumentMutations()).toEqual([
      expect.objectContaining({
        kind: 'create',
        id: blob,
        properties: {
          content_type: 'blob',
          referrers: [PAGE],
          name: 'Floor plan.png',
          media_type: 'image/png',
        },
      }),
    ])
    const [key] = await readQueuedBlobKeys()
    expect(await readQueuedBlob(key ?? '')).toMatchObject({
      kind: 'upload',
      blob,
      document: PAGE,
      name: 'Floor plan.png',
      media_type: 'image/png',
      size: 3,
      owner: 'u-ada',
    })
    const image = await readQueuedImage(blob)
    expect(image?.type).toBe('image/png')
    expect(image?.size).toBe(3)
    expect(graphqlRequest).not.toHaveBeenCalled()
  })
  it('sends a name and media type the server accepts', async () => {
    const client = new WorkspaceClient({ isOnline: () => false })
    const odd = new File([new Uint8Array([1])], '', { type: 'Image/PNG; x=1' })
    const blob = await client.queueBlobUpload(odd, PAGE)
    expect(readDocumentMutations()[0]?.properties).toEqual({
      content_type: 'blob',
      referrers: [PAGE],
      media_type: 'image/png',
    })
    const bare = new File([new Uint8Array([1])], 'a', { type: 'not a type' })
    await client.queueBlobUpload(bare, PAGE)
    expect(readDocumentMutations()[1]?.properties.media_type).toBe(
      'application/octet-stream',
    )
    expect(isDocumentId(blob)).toBe(true)
  })
  it('queues the blob document behind a page made on this device', async () => {
    let online = false
    const client = new WorkspaceClient({ isOnline: () => online })
    const page = await client.createDocument({ content_type: 'page' })
    online = true
    const blob = await client.queueBlobUpload(png('a.png'), page.id)
    expect(graphqlRequest).not.toHaveBeenCalled()
    expect(readDocumentMutations().map((entry) => entry.id)).toEqual([
      page.id,
      blob,
    ])
  })
  it('makes nothing when the device cannot keep the image', async () => {
    const quota = new DOMException('Quota exceeded', 'QuotaExceededError')
    vi.mocked(putQueuedBlob).mockRejectedValueOnce(quota)
    const client = new WorkspaceClient({ isOnline: () => false })
    const failure = await client.queueBlobUpload(png('a.png'), PAGE).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(QueueStorageError)
    expect((failure as Error).cause).toBe(quota)
    expect(readDocumentMutations()).toEqual([])
    expect(await queuedBlobCount()).toBe(0)
  })
  it('drops the bytes when the server refuses the blob document', async () => {
    vi.mocked(graphqlRequest).mockRejectedValueOnce(
      new ApiError(403, 'Forbidden', 'FORBIDDEN', undefined, true),
    )
    const client = new WorkspaceClient({ isOnline: () => true })
    const failure = await client.queueBlobUpload(png('a.png'), PAGE).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).not.toBeInstanceOf(QueueStorageError)
    expect(await queuedBlobCount()).toBe(0)
  })
  it('counts queued uploads and references', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b011')
    await queueUpload(blob)
    await queueBlobReference({ blob, document: OTHER_PAGE, owner: null })
    expect(await queuedBlobCount()).toBe(2)
    expect(await hasQueuedUpload(blob)).toBe(true)
    await dropQueuedUpload(blob)
    expect(await queuedBlobCount()).toBe(1)
    expect(await readQueuedImage(blob)).toBeNull()
    expect(await hasQueuedUpload(blob)).toBe(false)
  })
  it('answers whether an upload is queued without reading it', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b012')
    const reference = documentId('0190a000-0000-7000-8000-00000000b013')
    await queueUpload(blob)
    await queueBlobReference({
      blob: reference,
      document: OTHER_PAGE,
      owner: null,
    })
    const reads = [
      vi.spyOn(IDBObjectStore.prototype, 'get'),
      vi.spyOn(IDBObjectStore.prototype, 'getAll'),
      vi.spyOn(IDBIndex.prototype, 'get'),
      vi.spyOn(IDBIndex.prototype, 'getAll'),
      vi.spyOn(IDBObjectStore.prototype, 'openCursor'),
      vi.spyOn(IDBIndex.prototype, 'openCursor'),
    ]
    try {
      expect(await hasQueuedUpload(blob)).toBe(true)
      expect(await hasQueuedUpload(reference)).toBe(false)
      await dropQueuedUpload(blob)
      for (const read of reads) expect(read).not.toHaveBeenCalled()
    } finally {
      for (const read of reads) read.mockRestore()
    }
    expect(await hasQueuedUpload(blob)).toBe(false)
  })
})

describe('sending the queue', () => {
  it('sends uploads and references in order, after the documents', async () => {
    let online = false
    const client = new WorkspaceClient({ isOnline: () => online })
    const first = await client.queueBlobUpload(png('first.png'), PAGE)
    const second = await client.queueBlobUpload(png('second.png'), PAGE)
    await client.queueBlobReference(first, OTHER_PAGE)
    online = true
    vi.mocked(graphqlRequest).mockImplementation(async (query, variables) => {
      if (query.includes('AddBlobReference')) {
        return { addBlobReference: true }
      }
      return {
        createDocument: serverDocument(String(variables?.id)),
      }
    })
    answer({
      [first]: () => stored(first),
      [second]: () => stored(second),
    })

    await client.flushDocumentMutations()
    await client.flushBlobQueue()

    expect(readDocumentMutations()).toEqual([])
    expect(requests()).toEqual([`POST ${first}`, `POST ${second}`])
    const gqlCalls = vi.mocked(graphqlRequest).mock.calls
    const gqlOrders = vi.mocked(graphqlRequest).mock.invocationCallOrder
    const creationOrders = gqlCalls.flatMap(([query], index) => {
      const order = gqlOrders[index]
      return query.includes('CreateDocument') && order !== undefined
        ? [order]
        : []
    })
    const refIndex = gqlCalls.findIndex(([query]) =>
      query.includes('AddBlobReference'),
    )
    expect(refIndex).toBeGreaterThanOrEqual(0)
    expect(gqlCalls[refIndex]?.[1]).toEqual({
      blobId: first,
      documentId: OTHER_PAGE,
    })
    expect(Math.min(...fetchMock.mock.invocationCallOrder)).toBeGreaterThan(
      Math.max(...creationOrders),
    )
    expect(gqlOrders[refIndex] ?? -1).toBeGreaterThan(
      Math.max(...fetchMock.mock.invocationCallOrder),
    )
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const query = new URL(url, 'http://localhost').searchParams
    expect(query.get('document')).toBe(PAGE)
    expect(query.get('name')).toBe('first.png')
    expect(init.credentials).toBe('include')
    expect(new Headers(init.headers).get('Content-Type')).toBe('image/png')
    expect((init.body as Blob).size).toBe(3)
    expect(await queuedBlobCount()).toBe(0)
  })
  it('takes a replayed upload as confirmed', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b021')
    await queueUpload(blob)
    answer({ [blob]: () => new Response(stored(blob).body, { status: 200 }) })
    await drainBlobQueue({ owner: null })
    expect(await queuedBlobCount()).toBe(0)
  })
  it('waits for the documents made before the images', async () => {
    let online = false
    const client = new WorkspaceClient({ isOnline: () => online })
    await client.queueBlobUpload(png('a.png'), PAGE)
    online = true
    vi.mocked(graphqlRequest).mockRejectedValue(
      new TypeError('Failed to fetch'),
    )
    await client.flushDocumentMutations()
    await client.flushBlobQueue()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(1)
  })
  it('sends nothing until the owner is confirmed', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b031')
    await queueUpload(blob)
    const client = new WorkspaceClient({
      isOnline: () => true,
      canReplay: () => false,
    })
    await client.flushBlobQueue()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(1)
  })
  it('never sends what another account queued', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b041')
    await queueUpload(blob, 'u-ada')
    await queueBlobReference({ blob, document: OTHER_PAGE, owner: 'u-ada' })
    answer({
      [blob]: () =>
        fetchMock.mock.calls.length === 1 ? stored(blob) : gqlRefOk(),
    })
    await drainBlobQueue({ owner: 'u-bob' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(2)

    await drainBlobQueue({ owner: 'u-ada' })
    expect(requests()).toEqual([`POST ${blob}`, `GQL ${blob} → ${OTHER_PAGE}`])
    expect(await queuedBlobCount()).toBe(0)
  })
  it('keeps everything and stops when the connection drops', async () => {
    const first = documentId('0190a000-0000-7000-8000-00000000b051')
    const second = documentId('0190a000-0000-7000-8000-00000000b052')
    await queueUpload(first)
    await queueUpload(second)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const onOffline = vi.fn()
    await drainBlobQueue({ owner: null, onOffline })
    expect(requests()).toEqual([`POST ${first}`])
    expect(onOffline).toHaveBeenCalledTimes(1)
    expect(await queuedBlobCount()).toBe(2)
    expect(await readQueuedImage(first)).not.toBeNull()
  })
  it('keeps the record when the session ended', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b061')
    await queueUpload(blob)
    answer({
      [blob]: () =>
        new Response(
          JSON.stringify({
            planrs_error: true,
            code: 'SESSION_EXPIRED',
            error: 'Session expired',
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
    })
    await drainBlobQueue({ owner: null })
    expect(sessionEnded).toHaveBeenCalledTimes(1)
    expect(await queuedBlobCount()).toBe(1)
  })
  it('keeps the record when the server fails', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b071')
    await queueUpload(blob)
    answer({ [blob]: () => new Response('', { status: 500 }) })
    const onRejected = vi.fn()
    await drainBlobQueue({ owner: null, onRejected })
    expect(onRejected).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(1)
  })
  it('tries an image again later when its document is not on the server', async () => {
    const missing = documentId('0190a000-0000-7000-8000-00000000b081')
    const ready = documentId('0190a000-0000-7000-8000-00000000b082')
    queueDocumentMutation({ kind: 'create', id: missing, properties: {} })
    await queueUpload(missing)
    await queueBlobReference({
      blob: missing,
      document: OTHER_PAGE,
      owner: null,
    })
    await queueUpload(ready)
    answer({
      [missing]: () => new Response('', { status: 404 }),
      [ready]: () => stored(ready),
    })
    await drainBlobQueue({ owner: null })
    expect(requests()).toEqual([`POST ${missing}`, `POST ${ready}`])
    expect(await queuedBlobCount()).toBe(2)
    expect(await readQueuedImage(missing)).not.toBeNull()
    expect(await readQueuedImage(ready)).toBeNull()
  })
  it('drops an image and a reference answered 404 once nothing is queued for them', async () => {
    const gone = documentId('0190a000-0000-7000-8000-00000000b083')
    const shared = documentId('0190a000-0000-7000-8000-00000000b084')
    queueDocumentMutation({ kind: 'create', id: OTHER_PAGE, properties: {} })
    await queueUpload(gone)
    await queueBlobReference({ blob: shared, document: PAGE, owner: null })
    answer({
      [gone]: () => new Response('', { status: 404 }),
      [shared]: () => new Response('', { status: 404 }),
    })
    const onRejected = vi.fn<(rejected: RejectedBlob[]) => void>()
    await drainBlobQueue({ owner: null, onRejected })
    expect(await queuedBlobCount()).toBe(0)
    expect(onRejected).toHaveBeenCalledTimes(1)
    expect(
      onRejected.mock.calls[0]?.[0].map((record) => [record.kind, record.blob]),
    ).toEqual([
      ['upload', gone],
      ['reference', shared],
    ])
  })
  it('drops what the server refuses and reports it once', async () => {
    const refused = documentId('0190a000-0000-7000-8000-00000000b091')
    const shared = documentId('0190a000-0000-7000-8000-00000000b092')
    await queueUpload(refused)
    await queueBlobReference({
      blob: shared,
      document: OTHER_PAGE,
      owner: null,
    })
    answer({
      [refused]: () =>
        new Response(
          JSON.stringify({
            planrs_error: true,
            code: 'FORBIDDEN',
            error: 'Forbidden',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
      [shared]: () => new Response('', { status: 409 }),
    })
    const events: string[] = []
    const stop = watchBlobQueue((blob, event) =>
      events.push(`${blob} ${event}`),
    )
    const onRejected = vi.fn<(rejected: RejectedBlob[]) => void>()
    await drainBlobQueue({ owner: null, onRejected })
    stop()
    expect(await queuedBlobCount()).toBe(0)
    expect(onRejected).toHaveBeenCalledTimes(1)
    const rejected = onRejected.mock.calls[0]?.[0] ?? []
    expect(
      rejected.map((record) => [record.kind, record.blob, record.name]),
    ).toEqual([
      ['upload', refused, `${refused.slice(-4)}.png`],
      ['reference', shared, ''],
    ])
    expect(rejected[0]).not.toHaveProperty('bytes')
    expect(events).toEqual([`${refused} uploading`, `${refused} dropped`])
  })
  it('tells the blocks when an image is uploading and when it is sent', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b0a1')
    await queueUpload(blob)
    let during = ''
    answer({
      [blob]: () => {
        during = queuedImageStatus(blob)
        return stored(blob)
      },
    })
    const events: string[] = []
    const stop = watchBlobQueue((changed, event) =>
      events.push(`${changed} ${event}`),
    )
    expect(queuedImageStatus(blob)).toBe('waiting')
    await drainBlobQueue({ owner: null })
    stop()
    expect(during).toBe('uploading')
    expect(queuedImageStatus(blob)).toBe('waiting')
    expect(events).toEqual([`${blob} uploading`, `${blob} sent`])
  })
  it('leaves an image whose blob document is being made', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b0b1')
    let release: () => void = () => {}
    const made = new Promise<void>((resolve) => {
      release = resolve
    })
    answer({ [blob]: () => stored(blob) })
    const queued = queueBlobUpload(png('a.png'), {
      blob,
      page: PAGE,
      owner: null,
      create: () => made,
    })
    await vi.waitFor(async () => expect(await queuedBlobCount()).toBe(1))
    await drainBlobQueue({ owner: null })
    expect(fetchMock).not.toHaveBeenCalled()
    release()
    await queued
    await drainBlobQueue({ owner: null })
    expect(requests()).toEqual([`POST ${blob}`])
  })
})

describe('after a server error', () => {
  it('sends the queue again at growing waits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const blob = documentId('0190a000-0000-7000-8000-00000000b0c1')
    await queueUpload(blob)
    let failures = 2
    answer({
      [blob]: () =>
        failures-- > 0 ? new Response('', { status: 500 }) : stored(blob),
    })
    let next: Promise<void> = Promise.resolve()
    const retry = vi.fn(() => {
      next = drainBlobQueue(options)
    })
    const options: BlobQueueDrain = { owner: null, retry }

    await drainBlobQueue(options)
    expect(requests()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(retry).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await next
    expect(requests()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(retry).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await next
    expect(requests()).toHaveLength(3)
    expect(await queuedBlobCount()).toBe(0)

    const later = documentId('0190a000-0000-7000-8000-00000000b0c2')
    await queueUpload(later)
    failures = 1
    answer({
      [later]: () =>
        failures-- > 0 ? new Response('', { status: 500 }) : stored(later),
    })
    await drainBlobQueue(options)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(retry).toHaveBeenCalledTimes(3)
    await next
    expect(await queuedBlobCount()).toBe(0)
  })
  it('stops waiting when the device goes offline or the queue was sent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const blob = documentId('0190a000-0000-7000-8000-00000000b0c3')
    await queueUpload(blob)
    answer({ [blob]: () => new Response('', { status: 502 }) })
    const retry = vi.fn()

    await drainBlobQueue({ owner: null, retry })
    window.dispatchEvent(new Event('offline'))
    await vi.advanceTimersByTimeAsync(LONGEST_WAIT)
    expect(retry).not.toHaveBeenCalled()

    await drainBlobQueue({ owner: null, retry })
    answer({ [blob]: () => stored(blob) })
    await drainBlobQueue({ owner: null })
    await vi.advanceTimersByTimeAsync(LONGEST_WAIT)
    expect(retry).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(0)
  })
  it('does not wait after a request got no answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const blob = documentId('0190a000-0000-7000-8000-00000000b0c4')
    await queueUpload(blob)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const retry = vi.fn()
    await drainBlobQueue({ owner: null, retry })
    await vi.advanceTimersByTimeAsync(LONGEST_WAIT)
    expect(retry).not.toHaveBeenCalled()
  })
  it('tries again through the workspace client, which sends nothing offline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let online = true
    const client = new WorkspaceClient({ isOnline: () => online })
    const blob = documentId('0190a000-0000-7000-8000-00000000b0c5')
    await queueUpload(blob)
    answer({ [blob]: () => new Response('', { status: 500 }) })

    await client.flushBlobQueue()
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()
    expect(requests()).toHaveLength(2)
    online = false
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(requests()).toHaveLength(2)
    expect(await queuedBlobCount()).toBe(1)
  })
  it('drops a record that keeps getting an answer the page cannot read', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b0c6')
    await queueUpload(blob)
    answer({ [blob]: () => new Response('not the blob', { status: 201 }) })
    const onRejected = vi.fn<(rejected: RejectedBlob[]) => void>()
    for (let attempt = 1; attempt < 5; attempt += 1) {
      await drainBlobQueue({ owner: null, onRejected })
      expect(await queuedBlobCount()).toBe(1)
    }
    expect(onRejected).not.toHaveBeenCalled()
    await drainBlobQueue({ owner: null, onRejected })
    expect(requests()).toHaveLength(5)
    expect(await queuedBlobCount()).toBe(0)
    expect(onRejected).toHaveBeenCalledTimes(1)
  })
})

describe('one tab at a time', () => {
  it('leaves the queue to the tab sending it, then looks again', async () => {
    const locks = useLocks()
    const blob = documentId('0190a000-0000-7000-8000-00000000b0d1')
    await queueUpload(blob)
    let locked = false
    answer({
      [blob]: () => {
        locked = locks.held.has('planrs-blob-queue')
        return stored(blob)
      },
    })
    let done: () => void = () => {}
    const otherTab = locks.request(
      'planrs-blob-queue',
      () => new Promise<void>((resolve) => (done = resolve)),
    )
    let next: Promise<void> = Promise.resolve()
    const retry = vi.fn(() => {
      next = drainBlobQueue({ owner: null })
    })

    await drainBlobQueue({ owner: null, retry })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(retry).not.toHaveBeenCalled()
    done()
    await otherTab
    await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(1))
    await next
    expect(requests()).toEqual([`POST ${blob}`])
    expect(locked).toBe(true)
  })
  it('leaves an image another tab is still preparing', async () => {
    const locks = useLocks()
    const blob = documentId('0190a000-0000-7000-8000-00000000b0d2')
    answer({ [blob]: () => stored(blob) })
    let made: () => void = () => {}
    const otherTab = locks.request(`planrs-blob-prepare:${blob}`, async () => {
      await putQueuedBlob({
        key: newUpdateKey(),
        kind: 'upload',
        blob,
        document: PAGE,
        name: 'a.png',
        media_type: 'image/png',
        size: 3,
        bytes: new Uint8Array([1, 2, 3]).buffer,
        owner: null,
        queuedAt: Date.now(),
      })
      await new Promise<void>((resolve) => (made = resolve))
    })
    await vi.waitFor(async () => expect(await queuedBlobCount()).toBe(1))

    await drainBlobQueue({ owner: null })
    expect(fetchMock).not.toHaveBeenCalled()
    made()
    await otherTab
    await drainBlobQueue({ owner: null })
    expect(requests()).toEqual([`POST ${blob}`])
  })

  it('holds the prepare lock from storing an image until its document is made', async () => {
    const locks = useLocks()
    const blob = documentId('0190a000-0000-7000-8000-00000000b0d3')
    const name = `planrs-blob-prepare:${blob}`
    let heldWhileMaking = false
    await queueBlobUpload(png('a.png'), {
      blob,
      page: PAGE,
      owner: null,
      create: async () => {
        heldWhileMaking =
          locks.held.has(name) && (await queuedBlobCount()) === 1
      },
    })
    expect(heldWhileMaking).toBe(true)
    expect(locks.held.has(name)).toBe(false)
  })
})

describe('in other tabs', () => {
  it('follows the uploads another tab sends', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b0e1')
    const tab = new BroadcastChannel('planrs-blob-queue')
    const events: string[] = []
    const stop = watchBlobQueue((changed, event) =>
      events.push(`${changed} ${event}`),
    )
    try {
      tab.postMessage({ blob, event: 'uploading' })
      await vi.waitFor(() => expect(queuedImageStatus(blob)).toBe('uploading'))
      tab.postMessage({ blob: '../users', event: 'uploading' })
      tab.postMessage({ blob, event: 'gone' })
      tab.postMessage({ blob, event: 'sent' })
      await vi.waitFor(() => expect(events).toHaveLength(2))
      expect(events).toEqual([`${blob} uploading`, `${blob} sent`])
      expect(queuedImageStatus(blob)).toBe('waiting')
    } finally {
      stop()
      tab.close()
    }
  })

  it('tells the other tabs how its uploads go', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000b0e2')
    await queueUpload(blob)
    answer({ [blob]: () => stored(blob) })
    const tab = new BroadcastChannel('planrs-blob-queue')
    const heard: unknown[] = []
    tab.onmessage = (message) => heard.push(message.data)
    try {
      await drainBlobQueue({ owner: null })
      await vi.waitFor(() =>
        expect(heard).toEqual([
          { blob, event: 'uploading' },
          { blob, event: 'sent' },
        ]),
      )
    } finally {
      tab.close()
    }
  })
})

describe('re-syncing cleaned-up blobs', () => {
  it('re-uploads a cleaned-up blob from local cache when a queued reference gets 404', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000f001')
    const payload = [137, 80, 78, 71, 42, 99]
    await queueBlobUpload(png('diagram.png', payload), {
      blob,
      page: PAGE,
      owner: 'u-ada',
      create: async () => {},
    })
    answer({ [blob]: () => stored(blob, 'diagram.png') })
    await drainBlobQueue({ owner: 'u-ada' })
    expect(await queuedBlobCount()).toBe(0)
    const cached = await readCachedBlob(blob, 'u-ada')
    expect(
      Array.from(new Uint8Array(cached?.bytes ?? new ArrayBuffer(0))),
    ).toEqual(payload)
    await queueBlobReference({ blob, document: OTHER_PAGE, owner: 'u-ada' })
    fetchMock.mockReset()
    const events: string[] = []
    const stop = watchBlobQueue((changed, event) =>
      events.push(`${changed} ${event}`),
    )
    const onRejected = vi.fn()
    answer({
      [blob]: () =>
        fetchMock.mock.calls.length === 1
          ? new Response('not found', { status: 404 })
          : stored(blob),
    })

    await drainBlobQueue({ owner: 'u-ada', onRejected })
    stop()

    expect(onRejected).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(0)
    expect(requests()).toEqual([`GQL ${blob} → ${OTHER_PAGE}`, `POST ${blob}`])
    const [postUrl, postInit] = fetchMock.mock.calls[1] as [
      string,
      RequestInit & { priority?: string },
    ]
    const query = new URL(postUrl, 'http://localhost').searchParams
    expect(query.get('document')).toBe(OTHER_PAGE)
    expect(query.get('id')).toBe(blob)
    expect(query.get('name')).toBe('diagram.png')
    expect(postInit.priority).toBe('low')
    expect(
      Array.from(new Uint8Array(await (postInit.body as Blob).arrayBuffer())),
    ).toEqual(payload)
    expect(events).toEqual([`${blob} uploading`, `${blob} sent`])
  })
  it('retries adding the reference once when re-upload returns 200 or 403', async () => {
    const sameUser = documentId('0190a000-0000-7000-8000-00000000f002')
    const otherUser = documentId('0190a000-0000-7000-8000-00000000f003')
    await cacheLocalBlob({
      blob: sameUser,
      bytes: new Uint8Array([1, 2, 3]).buffer,
      name: 'same.png',
      media_type: 'image/png',
      owner: 'u-ada',
    })
    await cacheLocalBlob({
      blob: otherUser,
      bytes: new Uint8Array([4, 5, 6]).buffer,
      name: 'other.png',
      media_type: 'image/png',
      owner: 'u-ada',
    })
    await queueBlobReference({
      blob: sameUser,
      document: OTHER_PAGE,
      owner: 'u-ada',
    })
    await queueBlobReference({
      blob: otherUser,
      document: OTHER_PAGE,
      owner: 'u-ada',
    })

    let sameCalls = 0
    let otherCalls = 0
    answer({
      [sameUser]: () => {
        sameCalls += 1
        if (sameCalls === 1) return new Response('', { status: 404 })
        if (sameCalls === 2) {
          return new Response(
            JSON.stringify({
              id: sameUser,
              name: 'same.png',
              media_type: 'image/png',
              size: 3,
              sha256: 'ab',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return gqlRefOk()
      },
      [otherUser]: () => {
        otherCalls += 1
        if (otherCalls === 1) return new Response('', { status: 404 })
        if (otherCalls === 2) {
          return new Response(
            JSON.stringify({
              planrs_error: true,
              code: 'FORBIDDEN',
              error: 'Forbidden',
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return gqlRefOk()
      },
    })
    const onRejected = vi.fn()
    await drainBlobQueue({ owner: 'u-ada', onRejected })
    expect(onRejected).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(0)
    expect(requests()).toEqual([
      `GQL ${sameUser} → ${OTHER_PAGE}`,
      `POST ${sameUser}`,
      `GQL ${sameUser} → ${OTHER_PAGE}`,
      `GQL ${otherUser} → ${OTHER_PAGE}`,
      `POST ${otherUser}`,
      `GQL ${otherUser} → ${OTHER_PAGE}`,
    ])
  })
  it('never re-uploads another account’s cached blob on 404', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000f004')
    await cacheLocalBlob({
      blob,
      bytes: new Uint8Array([7, 8, 9]).buffer,
      name: 'private.png',
      media_type: 'image/png',
      owner: 'u-ada',
    })
    await queueBlobReference({ blob, document: OTHER_PAGE, owner: 'u-bob' })
    answer({ [blob]: () => new Response('', { status: 404 }) })
    const onRejected = vi.fn()
    await drainBlobQueue({ owner: 'u-bob', onRejected })
    expect(requests()).toEqual([`GQL ${blob} → ${OTHER_PAGE}`])
    expect(onRejected).toHaveBeenCalledTimes(1)
  })
  it('falls back a queued upload to a surviving queued reference when its original page was purged', async () => {
    const purgedBoth = documentId('0190a000-0000-7000-8000-00000000f005')
    const strippedPending = documentId('0190a000-0000-7000-8000-00000000f006')
    await queueUpload(purgedBoth, 'u-ada', PAGE)
    await queueBlobReference({
      blob: purgedBoth,
      document: OTHER_PAGE,
      owner: 'u-ada',
    })
    await queueUpload(strippedPending, 'u-ada', PAGE)
    await queueBlobReference({
      blob: strippedPending,
      document: OTHER_PAGE,
      owner: 'u-ada',
    })

    const calls: string[] = []
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const parsed = new URL(url, 'http://localhost')
      const method = init.method ?? 'GET'
      const doc = parsed.searchParams.get('document')
      const id = parsed.searchParams.get('id')
      if (method === 'POST' && id === purgedBoth) {
        calls.push(`POST ${id} doc=${doc}`)
        return doc === PAGE ? new Response('', { status: 404 }) : stored(id)
      }
      if (method === 'POST' && id === strippedPending) {
        calls.push(`POST ${id} doc=${doc}`)
        return doc === PAGE
          ? new Response('not a referrer', { status: 400 })
          : stored(id)
      }
      if (parsed.pathname === '/api/graphql') {
        const body = JSON.parse(String(init.body)) as {
          variables?: { blobId?: string; documentId?: string }
        }
        calls.push(
          `GQL ${body.variables?.blobId} → ${body.variables?.documentId}`,
        )
        return new Response(
          JSON.stringify({ data: { addBlobReference: true }, errors: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      calls.push(`${method} ${parsed.pathname}`)
      return new Response(null, { status: 204 })
    })

    const onRejected = vi.fn()
    await drainBlobQueue({ owner: 'u-ada', onRejected })
    expect(onRejected).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(0)
    expect(calls).toEqual([
      `POST ${purgedBoth} doc=${PAGE}`,
      `POST ${purgedBoth} doc=${OTHER_PAGE}`,
      `GQL ${purgedBoth} → ${OTHER_PAGE}`,
      `POST ${strippedPending} doc=${PAGE}`,
      `GQL ${strippedPending} → ${OTHER_PAGE}`,
      `POST ${strippedPending} doc=${OTHER_PAGE}`,
      `GQL ${strippedPending} → ${OTHER_PAGE}`,
    ])
  })
  it('reconciles and re-syncs cleaned-up blobs referenced by a synced offline document', async () => {
    const cleaned = documentId('0190a000-0000-7000-8000-00000000f007')
    const alive = documentId('0190a000-0000-7000-8000-00000000f008')
    const uncached = documentId('0190a000-0000-7000-8000-00000000f009')
    const cleanedFile = documentId('0190a000-0000-7000-8000-00000000f00a')
    const syncedPage = documentId('0190a000-0000-7000-8000-00000000f010')
    await cacheBlobData(cleaned, png('cleaned.png', [11, 22, 33]), {
      owner: 'u-ada',
    })
    await cacheBlobData(alive, png('alive.png', [44, 55, 66]), {
      owner: 'u-ada',
    })
    await cacheBlobData(
      cleanedFile,
      new File([new Uint8Array([77, 88, 99])], 'spec.pdf', {
        type: 'application/pdf',
      }),
      { owner: 'u-ada' },
    )

    const doc = new WasmCrdtDocument()
    doc.setPageBlocks(
      JSON.stringify([
        {
          id: '0190a000-0000-7000-8000-00000000a101',
          type: 'image',
          image: { blob: cleaned },
        },
        {
          id: '0190a000-0000-7000-8000-00000000a102',
          type: 'image',
          image: { blob: alive },
        },
        {
          id: '0190a000-0000-7000-8000-00000000a103',
          type: 'image',
          image: { blob: uncached },
        },
        {
          id: '0190a000-0000-7000-8000-00000000a104',
          type: 'file',
          file: {
            blob: cleanedFile,
            name: 'spec.pdf',
            mediaType: 'application/pdf',
            size: 3,
          },
        },
      ]),
    )
    const state = doc.encodeState()
    doc.free()
    await cacheDocumentInitial(syncedPage, state)

    expect(await reconcileDocumentBlobs(syncedPage, 'u-ada')).toBe(true)
    expect(await reconcileDocumentBlobs(syncedPage, 'u-ada')).toBe(false)
    expect(await queuedBlobCount()).toBe(3)

    let cleanedCalls = 0
    let cleanedFileCalls = 0
    answer({
      [cleaned]: () => {
        cleanedCalls += 1
        return cleanedCalls === 1
          ? new Response('', { status: 404 })
          : stored(cleaned)
      },
      [alive]: () => gqlRefOk(),
      [cleanedFile]: () => {
        cleanedFileCalls += 1
        return cleanedFileCalls === 1
          ? new Response('', { status: 404 })
          : stored(cleanedFile, 'spec.pdf')
      },
    })
    const onRejected = vi.fn()
    await drainBlobQueue({ owner: 'u-ada', onRejected })
    expect(onRejected).not.toHaveBeenCalled()
    expect(requests()).toEqual([
      `GQL ${cleaned} → ${syncedPage}`,
      `POST ${cleaned}`,
      `GQL ${alive} → ${syncedPage}`,
      `GQL ${cleanedFile} → ${syncedPage}`,
      `POST ${cleanedFile}`,
    ])
  })
  it('drops a refused silent reconciliation check without notifying onRejected', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000f011')
    await cacheLocalBlob({
      blob,
      bytes: new Uint8Array([1, 2]).buffer,
      name: 'x.png',
      media_type: 'image/png',
      owner: 'u-ada',
    })
    await queueBlobReference({
      blob,
      document: OTHER_PAGE,
      owner: 'u-ada',
      silent: true,
    })
    answer({
      [blob]: () =>
        fetchMock.mock.calls.length === 2
          ? new Response(
              JSON.stringify({
                planrs_error: true,
                code: 'FORBIDDEN',
                error: 'Forbidden',
              }),
              { status: 403, headers: { 'Content-Type': 'application/json' } },
            )
          : new Response('', { status: 404 }),
    })
    const onRejected = vi.fn()
    await drainBlobQueue({ owner: 'u-ada', onRejected })
    expect(onRejected).not.toHaveBeenCalled()
    expect(await queuedBlobCount()).toBe(0)
  })
  it('attempts one-shot restore at most once per session on refusal, and restores on 201', async () => {
    const refusedBlob = documentId('0190a000-0000-7000-8000-00000000f012')
    const restoredBlob = documentId('0190a000-0000-7000-8000-00000000f013')
    await cacheLocalBlob({
      blob: refusedBlob,
      bytes: new Uint8Array([1]).buffer,
      media_type: 'image/png',
      owner: 'u-ada',
    })
    await cacheLocalBlob({
      blob: restoredBlob,
      bytes: new Uint8Array([2]).buffer,
      media_type: 'image/png',
      owner: 'u-ada',
    })
    answer({
      [refusedBlob]: () =>
        fetchMock.mock.calls.length === 1
          ? new Response('', { status: 403 })
          : new Response('', { status: 404 }),
      [restoredBlob]: () => stored(restoredBlob),
    })

    expect(await restoreMissingBlob(refusedBlob, PAGE, 'u-ada')).toBe(false)
    const callsAfterFirst = fetchMock.mock.calls.length
    expect(await restoreMissingBlob(refusedBlob, PAGE, 'u-ada')).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst)

    expect(await restoreMissingBlob(restoredBlob, PAGE, 'u-ada')).toBe(true)
  })
  it('preserves queued blob references on HTTP 200 GraphQL Unauthorized errors', async () => {
    const blob = documentId('0190a000-0000-7000-8000-00000000f099')
    await queueBlobReference({ blob, document: OTHER_PAGE, owner: 'u-ada' })
    answer({
      [blob]: () =>
        new Response(
          JSON.stringify({
            data: null,
            errors: [
              {
                message: 'Unauthorized',
                extensions: { code: 'FORBIDDEN', planrs_error: true },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    })
    const onRejected = vi.fn()
    await drainBlobQueue({ owner: 'u-ada', onRejected })
    expect(onRejected).not.toHaveBeenCalled()
    expect(sessionEnded).toHaveBeenCalledTimes(1)
    expect(await queuedBlobCount()).toBe(1)
  })
})
