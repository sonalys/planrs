import { render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'
import { newColumnId, newDocumentId, newLocalRowId } from '@/lib/models/ids'
import CanvasTableEmbed from './CanvasTableEmbed.svelte'

/*
 * Requirements: a table object is the page's table, edited in place by a
 * writer (FR-CANVAS-181), and read only for a viewer who cannot change it
 * or in a view of the canvas (FR-CANVAS-188).
 */

vi.mock('@/lib/app/canvas.svelte', () => ({
  canvasBlockObjects: () => [],
  saveCanvasBlock: async () => true,
  canvasDocumentIds: () => [],
  forgetCanvasState: () => {},
}))

const OBJECT = newDocumentId()
const COLUMN = newColumnId()

function context(
  overrides: Partial<CanvasEmbedContext> = {},
): CanvasEmbedContext {
  return {
    sectionId: 'canvas',
    objectId: OBJECT,
    block: {
      type: 'table',
      table: {
        columns: [{ id: COLUMN, name: 'Name', type: 'string' }],
        rows: [{ $ref: newLocalRowId() }],
        cells: {},
      },
    },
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
  // FR-CANVAS-181
  it('offers a writer the table block controls, scoped to the object', () => {
    const { container } = render(CanvasTableEmbed, {
      props: { ctx: context() },
    })
    const region = screen.getByRole('region', { name: 'Tasks' })
    // The table modules find the table by the object's id (DR-0056).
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
