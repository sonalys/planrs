import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CANVAS_BLOCK_KINDS, canvasBlockRect } from '@/lib/models/canvasBlock'

/*
 * Requirements: Insert → a kind adds a block object of that kind in the
 * middle of the view (FR-CANVAS-173); an image asks for its files first
 * (FR-CANVAS-179) and a link for its address (FR-CANVAS-180).
 */

const made = vi.hoisted(() => ({
  view: { type: 'view', view: null },
  listText: { type: 'list', item_type: 'string', value: [] },
  dictText: { type: 'dict', value: {} },
}))

vi.mock('./canvas.svelte', () => ({
  createCanvasBlockObject: vi.fn(async () => 'object'),
}))
vi.mock('./canvasMediaObjects.svelte', () => ({
  insertCanvasImages: vi.fn(async () => undefined),
  insertCanvasLink: vi.fn(async () => undefined),
  pickCanvasImages: vi.fn(),
}))
vi.mock('./canvasViewObjects.svelte', () => ({
  newCanvasValueText: vi.fn((kind: 'list' | 'dict') =>
    kind === 'list' ? made.listText : made.dictText,
  ),
  newCanvasViewBlock: vi.fn(() => made.view),
}))

const { insertCanvasBlock, pasteCanvasImages, pasteCanvasLink } = await import(
  './canvasBlocks.svelte'
)
const { createCanvasBlockObject } = await import('./canvas.svelte')
const media = await import('./canvasMediaObjects.svelte')

const at = { x: 400, y: 300 }

describe('inserting a block object', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // FR-CANVAS-173, FR-CANVAS-219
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
    expect(init?.blocks).toHaveLength(3)
    expect(init?.blocks?.[0]).toEqual({
      parent: 'canvas',
      block: { id: init?.id, type: 'table' },
    })
    expect(init?.blocks?.[1]).toMatchObject({
      parent: init?.id,
      block: { type: 'column', name: 'Name', columnType: 'string' },
    })
    expect(init?.blocks?.[2]).toMatchObject({
      parent: init?.id,
      block: { type: 'row' },
    })
  })

  // FR-CANVAS-173
  it.each([
    // FR-CANVAS-182, FR-CHECK-089: no list document is made.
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

  // FR-CANVAS-173, FR-CANVAS-179
  it('asks for the image files first, with the creator of this canvas', async () => {
    await insertCanvasBlock('canvas', 'image', at)
    expect(media.pickCanvasImages).toHaveBeenCalledWith(
      'canvas',
      at,
      expect.any(Function),
    )
    expect(createCanvasBlockObject).not.toHaveBeenCalled()
    // The creator it was handed makes objects on this canvas.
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

  // FR-CANVAS-173, FR-CANVAS-180
  it('adds a link object that asks for its address', async () => {
    await insertCanvasBlock('canvas', 'link', at)
    expect(media.insertCanvasLink).toHaveBeenCalledWith(
      'canvas',
      null,
      at,
      expect.any(Function),
    )
  })

  // FR-CANVAS-173
  it('handles every kind of the Insert menu', async () => {
    for (const kind of CANVAS_BLOCK_KINDS) {
      await insertCanvasBlock('canvas', kind, at)
    }
    expect(media.pickCanvasImages).toHaveBeenCalledTimes(1)
    expect(media.insertCanvasLink).toHaveBeenCalledTimes(1)
    expect(createCanvasBlockObject).toHaveBeenCalledTimes(5)
  })

  // FR-CANVAS-179, FR-CANVAS-180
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
  })
})
