import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { TableColumnEditorState } from '@/lib/table/tableEditors'
import TableColumnEditorPanel from './TableColumnEditorPanel.svelte'

/*
 * Requirements: the column dialog is a form. Enter in the name field saves
 * like the button, an empty name cannot be saved, and a problem with the name
 * is shown on the field. The dialog reports edits; the page owns the draft.
 */

async function setup(overrides: Partial<TableColumnEditorState> = {}) {
  // The panel floats next to the header control that opened it.
  const anchor = document.createElement('button')
  anchor.dataset.testAnchor = ''
  document.body.append(anchor)
  const editor: TableColumnEditorState = {
    mode: 'new',
    columnId: null,
    anchor: '[data-test-anchor]',
    name: 'Status',
    type: 'string',
    insertIndex: null,
    error: '',
    ...overrides,
  }
  const onSave = vi.fn()
  const onchange = vi.fn()
  render(TableColumnEditorPanel, {
    editor,
    unpublished: false,
    onclose: vi.fn(),
    onchange,
    onSave,
    onRemove: vi.fn(),
  })
  // The panel is shown once it has been placed next to its anchor.
  const name = await screen.findByRole('textbox', { name: 'Column name' })
  return { editor, name, onSave, onchange }
}

afterEach(() => {
  document.querySelector('[data-test-anchor]')?.remove()
})

describe('TableColumnEditorPanel', () => {
  // FR-TABLE-022
  it('saves when Enter is pressed in the name field', async () => {
    const { name, onSave } = await setup()

    name.focus()
    await userEvent.keyboard('{Enter}')
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  // FR-TABLE-022
  it('cannot be submitted without a name', async () => {
    const { name, onSave } = await setup({ name: '  ' })

    expect(screen.getByRole('button', { name: 'Add column' })).toBeDisabled()
    name.focus()
    await userEvent.keyboard('{Enter}')
    expect(onSave).not.toHaveBeenCalled()
  })

  it('reports edits instead of changing the draft it was given', async () => {
    const { editor, name, onchange } = await setup()

    await fireEvent.input(name, { target: { value: 'Owner' } })
    expect(onchange).toHaveBeenCalledWith({ name: 'Owner' })
    expect(editor.name).toBe('Status')

    await fireEvent.change(screen.getByRole('combobox', { name: 'Column type' }), {
      target: { value: 'integer' },
    })
    expect(onchange).toHaveBeenCalledWith({ type: 'integer' })
    expect(editor.type).toBe('string')
  })

  // FR-TABLE-021
  it('shows a name problem on the field', async () => {
    const { name } = await setup({
      error: 'This table already has a column named "Status".',
    })

    expect(name).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This table already has a column named "Status".',
    )
    expect(name).toHaveAccessibleDescription(
      'This table already has a column named "Status".',
    )
  })
})
