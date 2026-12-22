import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CANVAS_BLOCK_KINDS,
  canvasBlockRect,
} from '@/lib/models/canvas/canvasBlock'

const made = vi.hoisted(() => ({
  view: { type: 'view', view: null },
  listText: { type: 'list', item_type: 'string', value: [] },
  dictText: { type: 'dict', value: {} },
}))

vi.mock('./canvas.svelte', () => ({
  createCanvasBlockObject: vi.fn(async () => 'object'),
}))
vi.mock('./canvasMediaObjects', () => ({
  insertCanvasDroppedFiles: vi.fn(async () => undefined),
  insertCanvasImageBlocks: vi.fn(async () => undefined),
  insertCanvasImages: vi.fn(async () => undefined),
  insertCanvasLink: vi.fn(async () => undefined),
  pickCanvasFiles: vi.fn(),
  pickCanvasImages: vi.fn(),
}))
vi.mock('./canvasViewObjects.svelte', () => ({
  newCanvasValueText: vi.fn((kind: 'list' | 'dict') =>
    kind === 'list' ? made.listText : made.dictText,
  ),
  newCanvasViewBlock: vi.fn(() => made.view),
}))

const {
  dropCanvasFiles,
  insertCanvasBlock,
  pasteCanvasImageBlocks,
  pasteCanvasImages,
  pasteCanvasLink,
} = await import('./canvasBlocks')
const { createCanvasBlockObject } = await import('./canvas.svelte')
const media = await import('./canvasMediaObjects')

const at = { x: 400, y: 300 }

describe('inserting a block object', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  it('adds a table object centred in the view with initial Name column and empty row blocks', async () => {
    await insertCanvasBlock('canvas', 'table', at)
    expect(createCanvasBlockObject).toHaveBeenCalledTimes(1)
    const call = vi.mocked(createCanvasBlockObject).mock.calls[0]
    if (!call) throw new Error('expected createCanvasBlockObject call')
    const [canvasId, value, rect, init] = call
    expect(canvasId).toBe('canvas')
    expect(value).toEqual({ type: 'table' })
    expect(rect).toEqual(canvasBlockRect('table', at))
    expect(init?.id).toBeTruthy()
    expect(init?.blocks).toHaveLength(2)
    expect(init?.blocks?.[0]).toMatchObject({
      parent: init?.id,
      block: { type: 'column', name: 'Name', columnType: 'string' },
    })
    expect(init?.blocks?.[1]).toMatchObject({
      parent: init?.id,
      block: { type: 'row' },
    })
  })
  it.each([
    ['checklist', () => ({ type: 'checklist' }), undefined],
    ['view', () => made.view, undefined],
    ['list', () => ({ type: 'list' }), { text: made.listText }],
    ['dict', () => ({ type: 'dict' }), { text: made.dictText }],
  ] as const)(
    'adds a %s object centred in the view',
    async (kind, value, init) => {
      await insertCanvasBlock('canvas', kind, at)
      expect(createCanvasBlockObject).toHaveBeenCalledTimes(1)
      expect(createCanvasBlockObject).toHaveBeenCalledWith(
        'canvas',
        value(),
        canvasBlockRect(kind, at),
        init,
      )
    },
  )
  it('asks for the image files first, with the creator of this canvas', async () => {
    await insertCanvasBlock('canvas', 'image', at)
    expect(media.pickCanvasImages).toHaveBeenCalledWith(
      'canvas',
      at,
      expect.any(Function),
    )
    expect(createCanvasBlockObject).not.toHaveBeenCalled()
    const create = vi.mocked(media.pickCanvasImages).mock.calls[0]?.[2]
    const rect = { x: 1, y: 2, width: 3, height: 4 }
    await create?.({ type: 'list' }, rect)
    expect(createCanvasBlockObject).toHaveBeenCalledWith(
      'canvas',
      { type: 'list' },
      rect,
      undefined,
    )
  })
  it('asks for files first when inserting a file block into a canvas', async () => {
    await insertCanvasBlock('canvas', 'file', at)
    expect(media.pickCanvasFiles).toHaveBeenCalledWith(
      'canvas',
      at,
      expect.any(Function),
    )
    expect(createCanvasBlockObject).not.toHaveBeenCalled()
  })
  it('adds a link object that asks for its address', async () => {
    await insertCanvasBlock('canvas', 'link', at)
    expect(media.insertCanvasLink).toHaveBeenCalledWith(
      'canvas',
      null,
      at,
      expect.any(Function),
    )
  })
  it('handles every kind of the Insert menu', async () => {
    for (const kind of CANVAS_BLOCK_KINDS) {
      await insertCanvasBlock('canvas', kind, at)
    }
    expect(media.pickCanvasImages).toHaveBeenCalledTimes(1)
    expect(media.pickCanvasFiles).toHaveBeenCalledTimes(1)
    expect(media.insertCanvasLink).toHaveBeenCalledTimes(1)
    expect(createCanvasBlockObject).toHaveBeenCalledTimes(5)
  })
  it('adds pasted image files and a pasted link where they were pasted', async () => {
    const files = [new File(['x'], 'plan.png', { type: 'image/png' })]
    await pasteCanvasImages('canvas', files, at)
    expect(media.insertCanvasImages).toHaveBeenCalledWith(
      'canvas',
      files,
      at,
      expect.any(Function),
    )
    await pasteCanvasLink('canvas', 'https://example.com', at)
    expect(media.insertCanvasLink).toHaveBeenCalledWith(
      'canvas',
      'https://example.com',
      at,
      expect.any(Function),
    )
    const toStoredRect = vi.fn((rect: { x: number; y: number; width: number; height: number }) => ({
      ...rect,
      ref_zoom: 12,
    }))
    await pasteCanvasImages('map-1', files, at, toStoredRect)
    expect(media.insertCanvasImages).toHaveBeenLastCalledWith(
      'map-1',
      files,
      at,
      expect.any(Function),
      toStoredRect,
    )
    const images = [
      { blob: '0190a000-0000-7000-8000-0000000000a1' as never, alt: 'Shot' },
    ]
    await pasteCanvasImageBlocks('map-1', images, at, toStoredRect)
    expect(media.insertCanvasImageBlocks).toHaveBeenCalledWith(
      'map-1',
      images,
      at,
      expect.any(Function),
      toStoredRect,
    )
    const dropped = [
      new File(['x'], 'plan.png', { type: 'image/png' }),
      new File(['pdf'], 'brief.pdf', { type: 'application/pdf' }),
    ]
    await dropCanvasFiles('canvas', dropped, at)
    expect(media.insertCanvasDroppedFiles).toHaveBeenCalledWith(
      'canvas',
      dropped,
      at,
      expect.any(Function),
    )
    await dropCanvasFiles('map-1', dropped, at, toStoredRect)
    expect(media.insertCanvasDroppedFiles).toHaveBeenLastCalledWith(
      'map-1',
      dropped,
      at,
      expect.any(Function),
      toStoredRect,
    )
  })
})
