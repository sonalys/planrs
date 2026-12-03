import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CANVAS_BLOCK_KINDS, canvasBlockRect } from '@/lib/models/canvasBlock'

/*
 * Requirements: Insert → a kind adds a block object of that kind in the
 * middle of the view (FR-CANVAS-173); an image asks for its files first
 * (FR-CANVAS-179) and a link for its address (FR-CANVAS-180).
 */

const made = vi.hoisted(() => ({
  table: { type: 'table', table: { columns: [], rows: [] } },
  checklist: { type: 'checklist', checklist: { $ref: 'list' } } as {
    type: 'checklist'
    checklist: { $ref: string }
  } | null,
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
vi.mock('./canvasSections.svelte', () => ({
  newCanvasChecklistBlock: vi.fn(async () => made.checklist),
  newCanvasTableBlock: vi.fn(() => made.table),
}))
vi.mock('./canvasViewObjects.svelte', () => ({
  newCanvasValueText: vi.fn((kind: 'list' | 'dict') =>
    kind === 'list' ? made.listText : made.dictText,
  ),
  newCanvasViewBlock: vi.fn(() => made.view),
}))
vi.mock('./connection.svelte', () => ({
  workspace: { deleteDocument: vi.fn(async () => undefined) },
}))

const { insertCanvasBlock, pasteCanvasImages, pasteCanvasLink } = await import(
  './canvasBlocks.svelte'
)
const { createCanvasBlockObject } = await import('./canvas.svelte')
const { newCanvasChecklistBlock } = await import('./canvasSections.svelte')
const { workspace } = await import('./connection.svelte')
const media = await import('./canvasMediaObjects.svelte')

const at = { x: 400, y: 300 }

describe('inserting a block object', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    made.checklist = { type: 'checklist', checklist: { $ref: 'list' } }
  })

  // FR-CANVAS-173
  it.each([
    ['table', () => made.table, undefined],
    ['checklist', () => made.checklist, { id: expect.any(String) }],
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

  // FR-CANVAS-173
  it('adds no checklist object when its list could not be made', async () => {
    made.checklist = null
    await insertCanvasBlock('canvas', 'checklist', at)
    expect(createCanvasBlockObject).not.toHaveBeenCalled()
  })

  // FR-CANVAS-182, FR-CANVAS-186
  it('makes a checklist list for the object id it then creates', async () => {
    await insertCanvasBlock('canvas', 'checklist', at)
    const id = vi.mocked(newCanvasChecklistBlock).mock.calls[0]?.[0]
    expect(id).toEqual(expect.any(String))
    expect(vi.mocked(createCanvasBlockObject).mock.calls[0]?.[3]).toEqual({
      id,
    })
    expect(workspace.deleteDocument).not.toHaveBeenCalled()
  })

  // FR-CANVAS-182
  it('trashes the list it made when the checklist object is not created', async () => {
    vi.mocked(createCanvasBlockObject).mockResolvedValueOnce(null)
    await insertCanvasBlock('canvas', 'checklist', at)
    expect(workspace.deleteDocument).toHaveBeenCalledWith('list')
  })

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
