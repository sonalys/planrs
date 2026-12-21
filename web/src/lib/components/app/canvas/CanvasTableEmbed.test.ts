import { render, screen } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import {
  newCanvasObjectId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import CanvasTableEmbed from './CanvasTableEmbed.svelte'

const OBJECT = newCanvasObjectId()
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
    }),
  )
  crdt.addBlocks(
    JSON.stringify([
      {
        block: {
          id: OBJECT,
          type: 'table',
          shape: 'block',
          block: { type: 'table' },
        },
        parent: CANVAS_ID,
      },
      {
        block: {
          id: COLUMN,
          type: 'column',
          name: 'Name',
          columnType: 'string',
        },
        parent: OBJECT,
      },
      { block: { id: ROW, type: 'row' }, parent: OBJECT },
    ]),
  )
  routingState.selectedId = newDocumentId()
  pageDocumentState.crdt = crdt
  refreshSnapshot()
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
  it('offers a writer the table block controls, scoped to the object', () => {
    seedCanvasTable()
    const { container } = render(CanvasTableEmbed, {
      props: { ctx: context() },
    })
    const region = screen.getByRole('region', { name: 'Tasks' })
    expect(region.dataset.pageSection).toBe(OBJECT)
    expect(screen.getByRole('button', { name: 'Add row' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add column' })).toBeTruthy()
    expect(
      container.querySelector(`[data-table-column="${COLUMN}"]`),
    ).not.toBeNull()
    expect(container.querySelector('.table-cell')).not.toBeNull()
    expect(container.querySelector('.block-layout-gear')).toBeNull()
  })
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
