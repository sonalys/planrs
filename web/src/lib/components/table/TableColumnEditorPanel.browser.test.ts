import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { TableColumnTypeChangeChoice } from '@/lib/table/tableCells'
import type { TableColumnEditorState } from '@/lib/table/tableEditors'
import TableColumnEditorPanel from './TableColumnEditorPanel.svelte'

/*
 * Requirements: the column dialog is a form. Enter in the name field saves
 * like the button, an empty name cannot be saved, and a problem with the name
 * is shown on the field. The dialog reports edits; the page owns the draft.
 * When a column's type changes, it asks what to do with the existing values
 * (FR-TABLE-070), and says why a choice is unavailable (FR-TABLE-080).
 */

async function setup(
  overrides: Partial<TableColumnEditorState> = {},
  choices: TableColumnTypeChangeChoice[] = [],
) {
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
    change: null,
    insertIndex: null,
    error: '',
    ...overrides,
  }
  const onSave = vi.fn()
  const onchange = vi.fn()
  const rendered = render(TableColumnEditorPanel, {
    editor,
    unpublished: false,
    choices,
    onclose: vi.fn(),
    onchange,
    onSave,
    onRemove: vi.fn(),
  })
  // The panel is shown once it has been placed next to its anchor.
  const name = await screen.findByRole('textbox', { name: 'Column name' })
  return { editor, name, onSave, onchange, unmount: rendered.unmount }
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

  // FR-TABLE-070
  it('asks what to do with the existing values when the type changes', async () => {
    const { onchange } = await setup(
      { mode: 'edit', type: 'integer' },
      [
        { value: 'convert', unavailable: '' },
        { value: 'empty', unavailable: '' },
        { value: 'unlink', unavailable: '' },
      ],
    )

    const group = screen.getByRole('group', { name: 'Existing values' })
    const convert = screen.getByRole('radio', { name: 'Convert values' })
    const empty = screen.getByRole('radio', { name: 'Start empty' })
    const unlink = screen.getByRole('radio', { name: 'Unlink rows' })
    for (const radio of [convert, empty, unlink]) {
      expect(group).toContainElement(radio)
    }
    expect(convert).toBeChecked()
    expect(convert).toHaveAccessibleDescription(
      'Values that cannot be read as integer become empty.',
    )
    expect(unlink).toHaveAccessibleDescription(
      'Values stay on the row pages. Link each cell by hand.',
    )

    await userEvent.click(unlink)
    expect(onchange).toHaveBeenCalledWith({ change: 'unlink' })
  })

  // FR-TABLE-080
  it('shows a choice with nothing to act on as unavailable, with the reason', async () => {
    await setup({ mode: 'edit', type: 'list' }, [
      {
        value: 'convert',
        unavailable: 'string values cannot become list values.',
      },
      { value: 'empty', unavailable: '' },
      { value: 'unlink', unavailable: '' },
    ])

    const convert = screen.getByRole('radio', { name: 'Convert values' })
    expect(convert).toBeDisabled()
    expect(convert).toHaveAccessibleDescription(
      'string values cannot become list values.',
    )
    expect(screen.getByRole('radio', { name: 'Start empty' })).toBeChecked()
  })

  // FR-TABLE-070
  it('asks nothing when there is no choice to make', async () => {
    await setup({ mode: 'edit' })

    expect(screen.queryByRole('group', { name: 'Existing values' })).toBeNull()
    expect(screen.queryByRole('radio')).toBeNull()
  })

  // FR-TABLE-098
  it('labels the delete button Delete column and unmounts without derived_inert warnings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { name, unmount } = await setup({ mode: 'edit' })
      expect(
        screen.getByRole('button', { name: 'Delete column' }),
      ).toBeInTheDocument()
      name.focus()
      unmount()
      const inertWarnings = warnSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('derived_inert')),
      )
      expect(inertWarnings).toEqual([])
    } finally {
      warnSpy.mockRestore()
    }
  })
})
