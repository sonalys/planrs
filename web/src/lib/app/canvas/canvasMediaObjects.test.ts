import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CANVAS_TILE_GAP,
  type Rect,
  rectsOverlapWithGap,
  tileRects,
} from '@/lib/models/canvas/canvas'
import type { CanvasBlockValue } from '@/lib/models/canvas/canvasBlock'
import { canvasObjectId, documentId } from '@/lib/models/ids'
import type { MapStoredRect } from '@/lib/models/map/mapProjection'

const PAGE = documentId('0190a000-0000-7000-8000-0000000000a1')
const OBJECT = canvasObjectId('0190a000-0000-7000-8000-0000000000b1')
const BLOB_A = documentId('0190a000-0000-7000-8000-0000000000c1')
const BLOB_B = documentId('0190a000-0000-7000-8000-0000000000c2')

const fake = vi.hoisted(() => ({
  writable: true,
  selectedId: null as string | null,
  online: true,
  unsynced: new Set<string>(),

  uploads: {} as Record<
    string,
    { blob: string; width?: number; height?: number; queued?: boolean }
  >,
  uploadCalls: [] as Array<{ files: File[]; page: string }>,

  leaveDuringUpload: null as string | null,
  errors: [] as string[],
  warnings: [] as string[],
  dropped: [] as string[],
  flushes: 0,
  saves: [] as Array<{ id: string; value: unknown }>,
  objects: [] as Array<{ sectionId: string; objectId: string; block: unknown }>,
  obstacles: [] as Rect[],
  mapObstacles: [] as MapStoredRect[],
  selections: [] as Array<{ sectionId: string; ids: string[] }>,
  shared: true,
  shareCalls: [] as Array<{
    blocks: unknown[]
    document: string
    extraBlobs: unknown[]
  }>,
  previews: [] as Array<{ href: string; document: string }>,
  preview: null as unknown,

  gate: null as Promise<void> | null,
  picked: null as ((files: File[]) => void) | null,
  pickedFiles: null as ((files: File[]) => void) | null,
  fileUploadCalls: [] as Array<{ files: File[]; page: string }>,
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: {
    get pageCanWrite() {
      return fake.writable
    },
  },
  requirePageWrite: () => fake.writable,
}))
vi.mock('@/lib/app/core/routing.svelte', () => ({
  routingState: {
    get selectedId() {
      return fake.selectedId
    },
  },
}))
vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: {
    get networkOnline() {
      return fake.online
    },
  },
  workspace: {
    flushDocumentMutations: async () => {
      fake.flushes += 1
      return true
    },
  },
}))
vi.mock('@/lib/app/core/notices.svelte', () => ({
  showError: (message: string) => fake.errors.push(message),
  showWarning: (message: string) => fake.warnings.push(message),
}))
vi.mock('@/lib/api/blobQueue', () => ({
  dropQueuedUpload: async (blob: string) => {
    fake.dropped.push(blob)
  },
}))
vi.mock('@/lib/api/offline', () => ({
  isUnsyncedDocument: (id: string) => fake.unsynced.has(id),
}))
vi.mock('@/lib/editor/imageFiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/editor/imageFiles')>()),
  pickImageFiles: (onFiles: (files: File[]) => void) => {
    fake.picked = onFiles
  },
  pickAnyFiles: (onFiles: (files: File[]) => void) => {
    fake.pickedFiles = onFiles
  },
}))
vi.mock('@/lib/app/page/fileUpload.svelte', () => ({
  uploadFileEntries: async (files: readonly File[], page: string) => {
    fake.fileUploadCalls.push({ files: [...files], page })
    if (fake.leaveDuringUpload !== null)
      fake.selectedId = fake.leaveDuringUpload
    return {
      uploaded: files.map((file) => {
        const entry = fake.uploads[file.name] ?? { blob: BLOB_A }
        return {
          file,
          blob: entry.blob,
          queued: Boolean(entry.queued),
          block: {
            id: 'file-sec',
            type: 'file' as const,
            file: {
              blob: entry.blob,
              name: file.name,
              mediaType: file.type || 'application/octet-stream',
              size: file.size,
            },
          },
        }
      }),
      errors: [],
    }
  },
}))
vi.mock('@/lib/app/page/imageUpload.svelte', async () => {
  const { imageFilesOf } = await import('@/lib/editor/imageFiles')
  return {
    uploadImageFiles: async (files: File[], page: string) => {
      fake.uploadCalls.push({ files, page })
      if (fake.leaveDuringUpload !== null)
        fake.selectedId = fake.leaveDuringUpload
      return {
        uploaded: imageFilesOf(files).map((file) => {
          const {
            blob,
            queued = false,
            ...size
          } = fake.uploads[file.name] ?? {
            blob: BLOB_A,
          }
          return { file, queued, image: { blob, ...size, alt: file.name } }
        }),
        errors: [],
      }
    },
    imagesNotAddedError: (files: File[], reason: string, place = 'the page') =>
      `${files.map((file) => file.name).join(', ')}: ${reason} (${place})`,
    IMAGE_SHARE_WARNING: 'share warning',
    shareImagesWith: async (
      blocks: unknown[],
      document: string,
      extraBlobs: unknown[] = [],
    ) => {
      fake.shareCalls.push({ blocks, document, extraBlobs })
      return fake.shared
    },
  }
})
vi.mock('./canvas.svelte', () => ({
  saveCanvasBlock: async (id: string, value: unknown) => {
    fake.saves.push({ id, value })
  },
  canvasBlockObjects: () => fake.objects,
  canvasObstacleRects: () => fake.obstacles,
  mapObstacleRects: () => fake.mapObstacles,
}))
vi.mock('./canvasViewport', () => ({
  requestCanvasSelection: (sectionId: string, ids: string[]) => {
    fake.selections.push({ sectionId, ids })
  },
}))
vi.mock('@/lib/app/page/linkPreviews', () => ({
  fetchLinkPreview: async (href: string, document: string) => {
    fake.previews.push({ href, document })
    const gate = fake.gate
    fake.gate = null
    if (gate) await gate
    return fake.preview
  },
}))

const {
  CANVAS_LINK_ADDRESS_ERROR,
  canvasImageSize,
  canvasLinkAddress,
  canvasLinkAwaitingPreview,
  canvasLinkLoading,
  insertCanvasDroppedFiles,
  insertCanvasFiles,
  insertCanvasImageBlocks,
  insertCanvasImages,
  insertCanvasLink,
  pickCanvasFiles,
  pickCanvasImages,
  requestCanvasLinkPreview,
  setCanvasImageFit,
  setCanvasLinkAddress,
  setCanvasLinkLayout,
} = await import('./canvasMediaObjects')

const preview = { title: 'Example article', site: 'Example' }

function png(name: string): File {
  return new File(['png'], name, { type: 'image/png' })
}

function creator(answer: (index: number) => string | null = () => OBJECT) {
  const calls: Array<{
    value: CanvasBlockValue
    rect: unknown
    init?: unknown
  }> = []
  const create = vi.fn(
    async (value: CanvasBlockValue, rect: unknown, init?: unknown) => {
      calls.push({ value, rect, init })
      return answer(calls.length - 1) as ReturnType<
        typeof canvasObjectId
      > | null
    },
  )
  return { create, calls }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

beforeEach(() => {
  fake.writable = true
  fake.selectedId = PAGE
  fake.online = true
  fake.unsynced = new Set()
  fake.pickedFiles = null
  fake.fileUploadCalls = []
  fake.uploads = {}
  fake.uploadCalls = []
  fake.leaveDuringUpload = null
  fake.errors = []
  fake.warnings = []
  fake.dropped = []
  fake.flushes = 0
  fake.saves = []
  fake.objects = []
  fake.obstacles = []
  fake.mapObstacles = []
  fake.selections = []
  fake.shared = true
  fake.shareCalls = []
  fake.previews = []
  fake.preview = null
  fake.gate = null
  fake.picked = null
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('image object size and place', () => {
  it('scales the natural size to fit 480 by 360 without adding a header bar', () => {
    expect(canvasImageSize({ width: 960, height: 720 })).toEqual({
      width: 480,
      height: 360,
    })
    expect(canvasImageSize({ width: 400, height: 2000 })).toEqual({
      width: 120,
      height: 360,
    })
    expect(canvasImageSize({ width: 200, height: 30 })).toEqual({
      width: 200,
      height: 72,
    })
  })
  it('uses the default image size while the natural size is unknown', () => {
    expect(canvasImageSize(null)).toEqual({ width: 320, height: 240 })
    expect(canvasImageSize({ width: 300 })).toEqual({ width: 320, height: 240 })
  })
  it('tiles multiple images without overlapping each other or existing obstacles', async () => {
    fake.uploads = {
      'a.png': { blob: BLOB_A, width: 960, height: 720 },
      'b.png': { blob: BLOB_B },
    }
    const { create, calls } = creator()
    await insertCanvasImages(
      'canvas',
      [png('a.png'), png('b.png')],
      { x: 0, y: 0 },
      create,
    )
    expect(fake.uploadCalls).toHaveLength(1)
    expect(fake.uploadCalls[0]?.page).toBe(PAGE)
    expect(calls.map((call) => call.value)).toEqual([
      {
        type: 'image',
        image: { blob: BLOB_A, width: 960, height: 720, alt: 'a.png' },
      },
      { type: 'image', image: { blob: BLOB_B, alt: 'b.png' } },
    ])
    expect(calls.map((call) => call.rect)).toEqual(
      tileRects({ x: 0, y: 0 }, [
        { width: 480, height: 360 },
        { width: 320, height: 240 },
      ]),
    )
    expect(
      rectsOverlapWithGap(
        calls[0]!.rect as Rect,
        calls[1]!.rect as Rect,
        CANVAS_TILE_GAP,
      ),
    ).toBe(false)
    expect(fake.errors).toEqual([])

    const existing: Rect = { x: -240, y: -180, width: 480, height: 360 }
    fake.obstacles = [existing]
    const second = creator()
    await insertCanvasImages(
      'canvas',
      [png('a.png'), png('b.png')],
      { x: 0, y: 0 },
      second.create,
    )
    for (const placed of second.calls) {
      expect(
        rectsOverlapWithGap(placed.rect as Rect, existing, CANVAS_TILE_GAP),
      ).toBe(false)
    }
  })
  it('ignores files that are not images', async () => {
    const { create } = creator()
    const text = new File(['hi'], 'notes.txt', { type: 'text/plain' })
    await insertCanvasImages('canvas', [text], { x: 0, y: 0 }, create)
    expect(fake.uploadCalls).toEqual([])
    expect(create).not.toHaveBeenCalled()
    await insertCanvasImages(
      'canvas',
      [text, png('a.png')],
      { x: 0, y: 0 },
      create,
    )
    expect(create).toHaveBeenCalledTimes(1)
  })
  it('adds nothing for a member who cannot write the page', async () => {
    fake.writable = false
    const { create } = creator()
    await insertCanvasImages('canvas', [png('a.png')], { x: 0, y: 0 }, create)
    expect(fake.uploadCalls).toEqual([])
    expect(create).not.toHaveBeenCalled()
  })
  it('names the images the canvas did not take and drops their queued bytes', async () => {
    fake.online = false
    fake.uploads = {
      'a.png': { blob: BLOB_A, queued: true },
      'b.png': { blob: BLOB_B, queued: true },
    }
    const { create } = creator((index) => (index === 0 ? OBJECT : null))
    await insertCanvasImages(
      'canvas',
      [png('a.png'), png('b.png')],
      { x: 0, y: 0 },
      create,
    )
    expect(fake.errors).toEqual(['b.png: refused (the canvas)'])
    expect(fake.dropped).toEqual([BLOB_B])
    expect(fake.flushes).toBe(0)
  })
  it('sends a queued image at once when only its upload failed', async () => {
    fake.uploads = { 'a.png': { blob: BLOB_A, queued: true } }
    const { create } = creator()
    await insertCanvasImages('canvas', [png('a.png')], { x: 0, y: 0 }, create)
    expect(fake.flushes).toBe(1)
  })
  it('adds nothing on another page left to while uploading', async () => {
    fake.leaveDuringUpload = documentId('0190a000-0000-7000-8000-0000000000a2')
    fake.uploads = { 'a.png': { blob: BLOB_A, queued: true } }
    const { create } = creator()
    await insertCanvasImages('canvas', [png('a.png')], { x: 0, y: 0 }, create)
    expect(create).not.toHaveBeenCalled()
    expect(fake.errors).toEqual(['a.png: left (the page)'])
    expect(fake.dropped).toEqual([BLOB_A])
  })
  it('tiles pasted map images around existing map obstacles and selects all created objects', async () => {
    const idA = canvasObjectId('0190a000-0000-7000-8000-0000000000b2')
    const idB = canvasObjectId('0190a000-0000-7000-8000-0000000000b3')
    fake.uploads = {
      'a.png': { blob: BLOB_A, width: 640, height: 480 },
      'b.png': { blob: BLOB_B, width: 640, height: 480 },
    }
    fake.mapObstacles = [
      { x: 0.5, y: 0.5, width: 320, height: 240, ref_zoom: 12 },
    ]
    const toStoredRect = vi.fn((rect: Rect): MapStoredRect => ({
      x: 0.5 + rect.x * 1e-6,
      y: 0.5 + rect.y * 1e-6,
      width: rect.width,
      height: rect.height,
      ref_zoom: 12,
    }))
    const { create, calls } = creator((index) => (index === 0 ? idA : idB))
    await insertCanvasImages(
      'map-1',
      [png('a.png'), png('b.png')],
      { x: 300, y: 200 },
      create,
      toStoredRect,
    )
    expect(calls).toHaveLength(2)
    expect(calls[0]?.init).toEqual({ ref_zoom: 12 })
    expect(calls[1]?.init).toEqual({ ref_zoom: 12 })
    expect(calls[0]?.rect).not.toEqual(calls[1]?.rect)
    expect(fake.selections).toEqual([{ sectionId: 'map-1', ids: [idA, idB] }])
    expect(fake.errors).toEqual([])
  })
  it('reuses copied page image blocks on canvases and maps and shares blob references', async () => {
    const idA = canvasObjectId('0190a000-0000-7000-8000-0000000000b4')
    const { create, calls } = creator(() => idA)
    fake.shared = false
    await insertCanvasImageBlocks(
      'canvas',
      [{ blob: BLOB_A, width: 800, height: 600, alt: 'Plan' }],
      { x: 100, y: 100 },
      create,
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]?.value).toEqual({
      type: 'image',
      image: { blob: BLOB_A, width: 800, height: 600, alt: 'Plan' },
    })
    expect(fake.shareCalls).toEqual([
      { blocks: [], document: PAGE, extraBlobs: [BLOB_A] },
    ])
    expect(fake.warnings).toEqual(['share warning'])
  })
  it('opens the image picker for a writer and adds the chosen images', async () => {
    const { create } = creator()
    pickCanvasImages('canvas', { x: 10, y: 20 }, create)
    expect(fake.picked).not.toBeNull()
    fake.picked?.([png('a.png')])
    await settle()
    expect(create).toHaveBeenCalledTimes(1)

    fake.picked = null
    fake.writable = false
    pickCanvasImages('canvas', { x: 10, y: 20 }, create)
    expect(fake.picked).toBeNull()
  })
})

describe('link objects', () => {
  it('reads an http or https address, or a bare host as https', () => {
    expect(canvasLinkAddress(' https://example.com/a ')).toBe(
      'https://example.com/a',
    )
    expect(canvasLinkAddress('http://example.com')).toBe('http://example.com/')
    expect(canvasLinkAddress('example.com/docs?q=1')).toBe(
      'https://example.com/docs?q=1',
    )
    for (const text of [
      '',
      'example',
      'javascript:alert(1)',
      'ftp://example.com',
      'a b.com',
    ]) {
      expect(canvasLinkAddress(text)).toBeNull()
    }
  })
  it('makes an empty link object from Insert → Link', async () => {
    const { create, calls } = creator()
    await insertCanvasLink('canvas', null, { x: 180, y: 84 }, create)
    expect(calls).toEqual([
      {
        value: { type: 'link', link: null },
        rect: { x: 0, y: 0, width: 360, height: 168 },
      },
    ])
    expect(fake.previews).toEqual([])
  })
  it('makes a pasted link an object and stores its preview, asked with the page document', async () => {
    fake.preview = preview
    fake.objects = [
      {
        sectionId: 'canvas',
        objectId: OBJECT,
        block: { type: 'link', link: { href: 'https://example.com/a' } },
      },
    ]
    const { create, calls } = creator()
    await insertCanvasLink(
      'canvas',
      'https://example.com/a',
      { x: 0, y: 0 },
      create,
    )
    await settle()
    expect(calls[0]?.value).toEqual({
      type: 'link',
      link: { href: 'https://example.com/a' },
    })
    expect(fake.previews).toEqual([
      { href: 'https://example.com/a', document: PAGE },
    ])
    expect(fake.saves).toEqual([
      {
        id: OBJECT,
        value: {
          type: 'link',
          link: { href: 'https://example.com/a', preview },
        },
      },
    ])
  })
  it('adds nothing for pasted text that is not a link', async () => {
    const { create } = creator()
    await insertCanvasLink('canvas', 'not a link', { x: 0, y: 0 }, create)
    expect(create).not.toHaveBeenCalled()
  })
  it('keeps the field for an address that is not a link, and stores one that is', async () => {
    expect(await setCanvasLinkAddress(OBJECT, 'nonsense')).toBe(
      CANVAS_LINK_ADDRESS_ERROR,
    )
    expect(fake.saves).toEqual([])
    expect(await setCanvasLinkAddress(OBJECT, 'example.com')).toBeNull()
    expect(fake.saves).toEqual([
      {
        id: OBJECT,
        value: { type: 'link', link: { href: 'https://example.com/' } },
      },
    ])
    await settle()
    expect(fake.previews).toEqual([
      { href: 'https://example.com/', document: PAGE },
    ])
  })
  it('replaces the link and its preview with a new address, keeping the layout; the same address changes nothing', async () => {
    fake.objects = [
      {
        sectionId: 'canvas',
        objectId: OBJECT,
        block: {
          type: 'link',
          link: { href: 'https://example.com/a', preview, layout: 'stacked' },
        },
      },
    ]
    expect(
      await setCanvasLinkAddress(OBJECT, ' https://example.com/a '),
    ).toBeNull()
    expect(fake.saves).toEqual([])
    expect(await setCanvasLinkAddress(OBJECT, 'example.com/b')).toBeNull()
    expect(fake.saves).toEqual([
      {
        id: OBJECT,
        value: {
          type: 'link',
          link: { href: 'https://example.com/b', layout: 'stacked' },
        },
      },
    ])
    await settle()
    expect(fake.previews).toEqual([
      { href: 'https://example.com/b', document: PAGE },
    ])
  })
  it("asks for a new address's preview while the old one's is still loading, and stores only the new one", async () => {
    const holding = (href: string) => [
      {
        sectionId: 'canvas',
        objectId: OBJECT,
        block: { type: 'link', link: { href } },
      },
    ]
    fake.preview = preview
    let release = () => {}
    fake.gate = new Promise((resolve) => {
      release = resolve
    })
    fake.objects = holding('https://old.example/')
    const first = requestCanvasLinkPreview(OBJECT, 'https://old.example/')
    await settle()
    expect(canvasLinkLoading(OBJECT)).toBe(true)
    fake.objects = holding('https://example.com/b')
    expect(
      await requestCanvasLinkPreview(OBJECT, 'https://example.com/b'),
    ).toBe(true)
    release()
    expect(await first).toBe(false)
    expect(fake.previews.map((asked) => asked.href)).toEqual([
      'https://old.example/',
      'https://example.com/b',
    ])
    expect(fake.saves).toEqual([
      {
        id: OBJECT,
        value: {
          type: 'link',
          link: { href: 'https://example.com/b', preview },
        },
      },
    ])
    expect(canvasLinkLoading(OBJECT)).toBe(false)
  })
  it('stores no preview for a link the object no longer holds', async () => {
    fake.preview = preview
    fake.objects = [
      {
        sectionId: 'canvas',
        objectId: OBJECT,
        block: { type: 'link', link: { href: 'https://other.example/' } },
      },
    ]
    expect(
      await requestCanvasLinkPreview(OBJECT, 'https://example.com/a'),
    ).toBe(false)
    expect(fake.saves).toEqual([])
  })
  it('asks for the preview of a link added offline once back online', async () => {
    fake.online = false
    fake.preview = preview
    fake.objects = [
      {
        sectionId: 'canvas',
        objectId: OBJECT,
        block: { type: 'link', link: { href: 'https://example.com/a' } },
      },
    ]
    expect(
      await requestCanvasLinkPreview(OBJECT, 'https://example.com/a'),
    ).toBe(false)
    expect(fake.previews).toEqual([])
    expect(canvasLinkAwaitingPreview(OBJECT)).toBe(true)

    fake.online = true
    fake.unsynced.add(PAGE)
    expect(
      await requestCanvasLinkPreview(OBJECT, 'https://example.com/a'),
    ).toBe(false)
    expect(fake.flushes).toBe(1)
    expect(fake.previews).toEqual([])
    expect(canvasLinkAwaitingPreview(OBJECT)).toBe(true)

    fake.unsynced.clear()
    expect(
      await requestCanvasLinkPreview(OBJECT, 'https://example.com/a'),
    ).toBe(true)
    expect(canvasLinkAwaitingPreview(OBJECT)).toBe(false)
    expect(fake.saves).toHaveLength(1)
  })
  it('stores a chosen layout, side included, only for a writer', async () => {
    await setCanvasLinkLayout(OBJECT, { href: 'https://example.com/' }, 'side')
    expect(fake.saves).toEqual([
      {
        id: OBJECT,
        value: {
          type: 'link',
          link: { href: 'https://example.com/', layout: 'side' },
        },
      },
    ])
    fake.writable = false
    await setCanvasLinkLayout(
      OBJECT,
      { href: 'https://example.com/' },
      'stacked',
    )
    expect(fake.saves).toHaveLength(1)
  })
})

describe('the fit of an image object', () => {
  const image = { blob: BLOB_A, width: 640, height: 480 }
  const holding = (block: CanvasBlockValue) => {
    fake.objects = [{ sectionId: 'canvas', objectId: OBJECT, block }]
  }
  it('stores fill in one write, and fit as no fit', async () => {
    holding({ type: 'image', image })
    await setCanvasImageFit(OBJECT, 'fill')
    expect(fake.saves).toEqual([
      { id: OBJECT, value: { type: 'image', image, fit: 'fill' } },
    ])
    holding({ type: 'image', image, fit: 'fill' })
    await setCanvasImageFit(OBJECT, 'fit')
    expect(fake.saves).toHaveLength(2)
    expect(fake.saves[1]).toEqual({
      id: OBJECT,
      value: { type: 'image', image },
    })
  })
  it('writes nothing for the fit it has, for a reader, or for another kind', async () => {
    holding({ type: 'image', image })
    await setCanvasImageFit(OBJECT, 'fit')
    holding({ type: 'image', image, fit: 'fill' })
    await setCanvasImageFit(OBJECT, 'fill')
    holding({ type: 'link', link: null })
    await setCanvasImageFit(OBJECT, 'fill')
    holding({ type: 'image', image })
    fake.writable = false
    await setCanvasImageFit(OBJECT, 'fill')
    expect(fake.saves).toEqual([])
  })
})

describe('inserting file objects into a canvas', () => {
  it('uploads and inserts cascaded file blocks at the target coordinates', async () => {
    const { create, calls } = creator()
    fake.uploads = {
      'report.pdf': { blob: BLOB_A },
      'notes.txt': { blob: BLOB_B, queued: true },
    }
    const files = [
      new File(['pdf'], 'report.pdf', { type: 'application/pdf' }),
      new File(['txt'], 'notes.txt', { type: 'text/plain' }),
    ]

    await insertCanvasFiles('canvas', files, { x: 400, y: 300 }, create)

    expect(fake.fileUploadCalls).toEqual([{ files, page: PAGE }])
    expect(calls).toHaveLength(2)
    expect(calls[0].value).toEqual({
      type: 'file',
      file: {
        blob: BLOB_A,
        name: 'report.pdf',
        mediaType: 'application/pdf',
        size: 3,
      },
    })
    expect(calls[1].value).toEqual({
      type: 'file',
      file: {
        blob: BLOB_B,
        name: 'notes.txt',
        mediaType: 'text/plain',
        size: 3,
      },
    })
    expect(fake.flushes).toBe(1)
  })

  it('opens the file picker and inserts picked files into the canvas', async () => {
    const { create, calls } = creator()
    pickCanvasFiles('canvas', { x: 200, y: 150 }, create)
    expect(fake.pickedFiles).not.toBeNull()
    fake.pickedFiles?.([
      new File(['abc'], 'spec.pdf', { type: 'application/pdf' }),
    ])
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].value).toMatchObject({
      type: 'file',
      file: { name: 'spec.pdf' },
    })
  })

  it('drops mixed image and non-image files together in original order avoiding overlap', async () => {
    const { create, calls } = creator()
    fake.uploads = {
      'shot.png': { blob: BLOB_A, width: 320, height: 240 },
      'brief.pdf': { blob: BLOB_B },
    }
    const imageFile = png('shot.png')
    const pdfFile = new File(['pdf'], 'brief.pdf', { type: 'application/pdf' })

    await insertCanvasDroppedFiles(
      'canvas',
      [imageFile, pdfFile],
      { x: 400, y: 300 },
      create,
    )

    expect(calls).toHaveLength(2)
    expect(calls[0]?.value).toMatchObject({
      type: 'image',
      image: { blob: BLOB_A },
    })
    expect(calls[1]?.value).toMatchObject({
      type: 'file',
      file: { blob: BLOB_B, name: 'brief.pdf' },
    })
    const firstRect = calls[0]?.rect as { x: number; width: number }
    const secondRect = calls[1]?.rect as { x: number; width: number }
    expect(secondRect.x).toBeGreaterThan(firstRect.x + firstRect.width)
    expect(fake.selections).toHaveLength(1)
  })
})
