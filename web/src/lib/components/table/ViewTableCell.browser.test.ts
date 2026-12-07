import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import ViewTableCellHarness from '@/test/ViewTableCellHarness.svelte'
import ViewTableCellRowHarness from '@/test/ViewTableCellRowHarness.svelte'
import { documentId, newColumnId } from '@/lib/models/ids'

/*
 * Requirements: a linked table view cell takes focus on the first press
 * instead of moving the page editor's caret, and a reference inside it follows
 * on the next press.
 */

const rowRef = documentId('0190a000-0000-7000-8000-000000000a01')
const columnId = newColumnId()

function setup(
  onOpenReference?: () => void,
  remoteSelectionColor: string | null = null,
) {
  const result = render(ViewTableCellHarness, {
    rowRef,
    columnId,
    onOpenReference,
    remoteSelectionColor,
  })
  return result.container
}

async function cellAndEditor(container: HTMLElement) {
  const cell = await waitFor(() => {
    const element = container.querySelector<HTMLElement>('.table-cell')
    if (!element) throw new Error('view cell missing')
    return element
  })
  const editor = container.querySelector<HTMLElement>(
    '[data-testid="page-editor"]',
  )
  if (!editor) throw new Error('page editor missing')
  return { cell, editor }
}

describe('linked table view cell', () => {
  // FR-TABLE-009
  it('focuses the cell instead of the page editor on the first press', async () => {
    const container = setup()
    const { cell, editor } = await cellAndEditor(container)
    editor.focus()
    expect(document.activeElement).toBe(editor)

    await userEvent.click(cell)

    expect(document.activeElement).toBe(cell)
    expect(editor.contains(document.activeElement)).toBe(false)
  })

  // FR-TABLE-009, FR-TABLE-010
  it('focuses first and follows a reference on the next press', async () => {
    const onOpenReference = vi.fn()
    const container = setup(onOpenReference)
    const { cell, editor } = await cellAndEditor(container)
    const reference = container.querySelector<HTMLElement>(
      '[data-testid="reference"]',
    )
    if (!reference) throw new Error('reference missing')
    editor.focus()

    await userEvent.click(reference)

    expect(onOpenReference).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(cell)

    await userEvent.click(reference)

    expect(onOpenReference).toHaveBeenCalledOnce()
  })

  // FR-PRESENCE-014
  it('tints a reference-only remote selection without a text tag', async () => {
    const container = setup(undefined, '#ff0066')
    const { cell } = await cellAndEditor(container)

    expect(cell).toHaveClass('remote-selection-tint')
    expect(cell.style.getPropertyValue('--remote-selection-color')).toBe(
      '#ff0066',
    )
  })

  // FR-TABLE-011
  it('fills the row height so the blank part of a short cell takes the press', async () => {
    const result = render(ViewTableCellRowHarness, {
      rowRef: documentId('0190a000-0000-7000-8000-000000000a02'),
      columnIds: [newColumnId(), newColumnId()],
    })
    const cells = await waitFor(() => {
      const found = [
        ...result.container.querySelectorAll<HTMLElement>('.table-cell'),
      ]
      expect(found).toHaveLength(2)
      return found
    })
    const short = cells[0]
    const tall = cells[1]
    if (!short || !tall) throw new Error('cells missing')

    await waitFor(() => {
      expect(short.getBoundingClientRect().height).toBeCloseTo(
        tall.getBoundingClientRect().height,
        0,
      )
    })

    const rect = short.getBoundingClientRect()
    const hit = document.elementFromPoint(
      rect.left + 4,
      rect.bottom - 3,
    )
    expect(hit && short.contains(hit)).toBe(true)
  })

  // FR-TABLE-027
  it('reports arrow keys with the cell they were pressed on', async () => {
    const onNavigate = vi.fn()
    const result = render(ViewTableCellHarness, {
      rowRef,
      columnId,
      onNavigate,
    })
    const { cell } = await cellAndEditor(result.container)
    cell.focus()

    await userEvent.keyboard('{ArrowDown}')
    expect(onNavigate).toHaveBeenLastCalledWith('down', cell)
    await userEvent.keyboard('{ArrowLeft}')
    expect(onNavigate).toHaveBeenLastCalledWith('left', cell)

    // Modified arrows keep their own meaning.
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}')
    expect(onNavigate).toHaveBeenCalledTimes(2)
  })

  // FR-SECTION-129
  it('omits button semantics and stays out of Tab order on read-only view cells', async () => {
    const container = setup()
    const { cell } = await cellAndEditor(container)

    expect(cell.getAttribute('role')).toBeNull()
    expect(cell.getAttribute('tabindex')).toBe('-1')
  })
})
