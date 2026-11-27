import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueEditor from './PropertyValueEditor.svelte'

/*
 * Requirements: dates are edited as selectable text (`YYYY-MM-DD`) rather than
 * a native date picker, including date values inside lists. The editor
 * validates and saves the text.
 */

describe('PropertyValueEditor dates', () => {
  it('uses a selectable text field instead of a native date picker', () => {
    render(PropertyValueEditor, {
      value: { type: 'date', value: '2026-11-26' },
      documents: [],
      onchange: vi.fn(),
    })

    const input = screen.getByRole('textbox', { name: 'Property value' })
    expect(input).toHaveAttribute('type', 'text')
    expect(input).toHaveAttribute('placeholder', 'YYYY-MM-DD')
    expect(input).toHaveValue('2026-11-26')
  })

  it('uses text fields for dates inside lists too', () => {
    render(PropertyValueEditor, {
      value: {
        type: 'list',
        item_type: 'date',
        value: ['2026-11-26', '2026-12-01'],
      },
      documents: [],
      onchange: vi.fn(),
    })

    const first = screen.getByRole('textbox', { name: 'List item 1' })
    expect(first).toHaveAttribute('type', 'text')
    expect(first).toHaveAttribute('placeholder', 'YYYY-MM-DD')
    expect(first).toHaveValue('2026-11-26')
  })

  it('uses the styled select control for reference and user values', () => {
    const { container } = render(PropertyValueEditor, {
      value: { type: 'reference', value: null },
      documents: [{ id: 'doc-1', title: 'Roadmap' }],
      users: [{ id: 'user-1', username: 'alice' }],
      onchange: vi.fn(),
    })

    expect(
      container.querySelector('.select-control select'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'Reference document' }),
    ).toHaveValue('')
  })

  it('still validates and saves the date text', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'date', value: '2026-11-26' },
      documents: [],
      onchange,
    })

    const input = screen.getByRole('textbox', { name: 'Property value' })
    await fireEvent.change(input, { target: { value: '2026-12-01' } })
    await fireEvent.blur(input)

    expect(onchange).toHaveBeenCalledWith({
      type: 'date',
      value: '2026-12-01',
    })
  })
})
