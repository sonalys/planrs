import { render, screen } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import {
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import CanvasTableEmbed from './CanvasTableEmbed.svelte'

/*
 * Requirements (DR-0060 stage 3): a table object is the page's table whose
 * `column` and `row` blocks live inside the canvas in the page CRDT, edited in
 * place by a writer (FR-CANVAS-181), and read only for a viewer who cannot
 * change it or in a view of the canvas (FR-CANVAS-188, FR-CANVAS-221).
 */

const OBJECT = newDocumentId()
const CANVAS_ID = newSectionId()
const COLUMN = newColumnId()
const ROW = newRowId()

vi.mock('@/lib/app/canvas/canvas.svelte', () => ({
  canvasBlockObjects: () => [
    {
      sectionId: CANVAS_ID,
      objectId: OBJECT,
      block: { type: 'table' },
    },
  ],
  saveCanvasBlock: async () => true,
  canvasDocumentIds: () => [],
  forgetCanvasState: () => {},
}))

const { pageDocumentState, refreshSnapshot } = await import(
  '@/lib/app/page/pageDocument.svelte'
)
const { pageSectionsState } = await import('@/lib/app/page/pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')

let crdt: WasmCrdtDocument | null = null

function seedCanvasTable(): void {
  crdt?.free()
  crdt = new WasmCrdtDocument()
  crdt.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  crdt.insertPageBlock(
    0,
    JSON.stringify({
      id: CANVAS_ID,
      type: 'canvas',
      canvas: { objects: [{ $ref: OBJECT }] },
    }),
  )
  crdt.addBlocks(
    JSON.stringify([
      { block: { id: OBJECT, type: 'table' }, parent: CANVAS_ID },
      {
        block: { id: COLUMN, type: 'column', name: 'Name', columnType: 'string' },
        parent: OBJECT,
      },
      { block: { id: ROW, type: 'row' }, parent: OBJECT },
    ]),
  )
  routingState.selectedId = newDocumentId()
  pageDocumentState.crdt = crdt
  refreshSnapshot()
  pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []
}

function context(
  overrides: Partial<CanvasEmbedContext> = {},
): CanvasEmbedContext {
  return {
    sectionId: CANVAS_ID,
    objectId: OBJECT,
    block: { type: 'table' },
    text: 'Tasks',
    canWrite: true,
    inView: false,
    width: 440,
    height: 192,
    zoom: 1,
    selected: false,
    ...overrides,
  }
}

describe('table object', () => {
  beforeAll(() => initWasm())

  afterEach(() => {
    crdt?.free()
    crdt = null
    pageDocumentState.crdt = null
  })

  // FR-CANVAS-181
  it('offers a writer the table block controls, scoped to the object', () => {
    seedCanvasTable()
    const { container } = render(CanvasTableEmbed, {
      props: { ctx: context() },
    })
    const region = screen.getByRole('region', { name: 'Tasks' })
    // The table modules find the table by the object's id (DR-0057).
    expect(region.dataset.pageSection).toBe(OBJECT)
    expect(screen.getByRole('button', { name: 'Add row' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add column' })).toBeTruthy()
    expect(
      container.querySelector(`[data-table-column="${COLUMN}"]`),
    ).not.toBeNull()
    expect(container.querySelector('.table-cell')).not.toBeNull()
  })

  // FR-CANVAS-188
  it('shows a viewer who cannot change it the read-only table', () => {
    seedCanvasTable()
    const { container } = render(CanvasTableEmbed, {
      props: { ctx: context({ canWrite: false, inView: true }) },
    })
    expect(screen.getByRole('region', { name: 'Tasks' })).toBeTruthy()
    expect(screen.getByText('Name')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add row' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add column' })).toBeNull()
    expect(container.querySelector('[data-table-column]')).toBeNull()
    expect(container.querySelector('[draggable="true"]')).toBeNull()
  })
})
