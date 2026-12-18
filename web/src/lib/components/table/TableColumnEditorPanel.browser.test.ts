import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { TableColumnTypeChangeChoice } from '@/lib/table/tableCells'
import type { TableColumnEditorState } from '@/lib/table/tableEditors'
import TableColumnEditorPanel from './TableColumnEditorPanel.svelte'

async function setup(
  overrides: Partial<TableColumnEditorState> = {},
  choices: TableColumnTypeChangeChoice[] = [],
) {
  await page.viewport(640, 800)
  await vi.waitFor(() => {
    expect(window.innerWidth).toBe(640)
    expect(window.innerHeight).toBe(800)
  })
  window.scrollTo(0, 0)
  const anchor = document.createElement('button')
  anchor.dataset.testAnchor = ''
  anchor.style.cssText =
    'position: fixed; top: 16px; left: 16px; width: 80px; height: 28px;'
  document.body.append(anchor)
  const editor: TableColumnEditorState = {
    mode: 'new',
    columnId: null,
    anchor: '[data-test-anchor]',
    name: 'Status',
    type: 'string',
    wrap: true,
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
  const name = await screen.findByRole('textbox', { name: 'Column name' })
  await vi.waitFor(() => {
    const panel = document.querySelector<HTMLElement>('.table-column-editor')
    if (!panel) throw new Error('table column editor missing')
    const rect = panel.getBoundingClientRect()
    expect(rect.width).toBeGreaterThan(0)
    expect(rect.height).toBeGreaterThan(0)
    expect(rect.top).toBeGreaterThanOrEqual(0)
    expect(rect.left).toBeGreaterThanOrEqual(0)
    expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight)
    expect(rect.right).toBeLessThanOrEqual(window.innerWidth)
  })
  return { editor, name, onSave, onchange, unmount: rendered.unmount }
}

afterEach(() => {
  document.querySelector('[data-test-anchor]')?.remove()
})

describe('TableColumnEditorPanel', () => {
  it('saves when Enter is pressed in the name field', async () => {
    const { name, onSave } = await setup()

    name.focus()
    await userEvent.keyboard('{Enter}')
    expect(onSave).toHaveBeenCalledTimes(1)
  })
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

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'Column type' }),
      {
        target: { value: 'integer' },
      },
    )
    expect(onchange).toHaveBeenCalledWith({ type: 'integer' })
    expect(editor.type).toBe('string')

    const wrap = screen.getByRole('checkbox', { name: 'Wrap text' })
    expect(wrap).toBeChecked()
    await userEvent.click(wrap)
    expect(onchange).toHaveBeenCalledWith({ wrap: false })
  })
  it('hides the Wrap text checkbox for non-textual column types', async () => {
    await setup({ type: 'integer' })
    expect(screen.queryByRole('checkbox', { name: 'Wrap text' })).toBeNull()
  })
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
  it('asks what to do with the existing values when the type changes', async () => {
    const { onchange } = await setup({ mode: 'edit', type: 'integer' }, [
      { value: 'convert', unavailable: '' },
      { value: 'empty', unavailable: '' },
    ])

    const group = screen.getByRole('group', { name: 'Existing values' })
    const convert = screen.getByRole('radio', { name: 'Convert values' })
    const empty = screen.getByRole('radio', { name: 'Start empty' })
    for (const radio of [convert, empty]) {
      expect(group).toContainElement(radio)
    }
    expect(convert).toBeChecked()
    expect(convert).toHaveAccessibleDescription(
      'Values that cannot be read as integer become empty.',
    )

    await userEvent.click(empty)
    expect(onchange).toHaveBeenCalledWith({ change: 'empty' })
  })
  it('shows a choice with nothing to act on as unavailable, with the reason', async () => {
    await setup({ mode: 'edit', type: 'list' }, [
      {
        value: 'convert',
        unavailable: 'string values cannot become list values.',
      },
      { value: 'empty', unavailable: '' },
    ])

    const convert = screen.getByRole('radio', { name: 'Convert values' })
    expect(convert).toBeDisabled()
    expect(convert).toHaveAccessibleDescription(
      'string values cannot become list values.',
    )
    expect(screen.getByRole('radio', { name: 'Start empty' })).toBeChecked()
  })
  it('asks nothing when there is no choice to make', async () => {
    await setup({ mode: 'edit' })

    expect(screen.queryByRole('group', { name: 'Existing values' })).toBeNull()
    expect(screen.queryByRole('radio')).toBeNull()
  })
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
