import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueEditor from './PropertyValueEditor.svelte'
import PropertyValueEditorPairHarness from '@/test/PropertyValueEditorPairHarness.svelte'

/*
 * Requirements: dates are edited as selectable `YYYY-MM-DD` text with a native
 * date picker beside the field, including date values inside lists. Both
 * controls stay in sync with the committed value, and editing one item must
 * not clear the other items. The editor validates and saves the text.
 * Reference values open the same picker used by rich text, so a reference can
 * point at a page, section, or property.
 */

describe('PropertyValueEditor dates', () => {
  it('keeps a selectable text field and a date picker beside it', () => {
    render(PropertyValueEditor, {
      value: { type: 'date', value: '2026-11-26' },
      documents: [],
      onchange: vi.fn(),
    })

    const input = screen.getByRole('textbox', { name: 'Property value' })
    expect(input).toHaveAttribute('type', 'text')
    expect(input).toHaveAttribute('placeholder', 'YYYY-MM-DD')
    expect(input).toHaveValue('2026-11-26')
    const picker = screen.getByLabelText('Pick a date')
    expect(picker).toHaveAttribute('type', 'date')
    expect(picker).toHaveValue('2026-11-26')
  })

  it('uses text fields and date pickers for dates inside lists too', () => {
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
    expect(
      screen.getByLabelText('Pick a date for list item 1'),
    ).toHaveValue('2026-11-26')
    expect(
      screen.getByLabelText('Pick a date for list item 2'),
    ).toHaveValue('2026-12-01')
  })

  it('uses the rich text reference picker for page and property references', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'reference', value: null },
      documents: [
        {
          id: 'doc-1',
          title: 'Roadmap',
          properties: [
            {
              path: 'status',
              label: 'Status',
              depth: 0,
              value: 'Active',
              type: 'string',
            },
          ],
        },
      ],
      users: [{ id: 'user-1', username: 'alice' }],
      onchange,
    })

    expect(
      screen.queryByRole('combobox', { name: 'Reference document' }),
    ).not.toBeInTheDocument()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Reference target' }),
    )
    expect(
      await screen.findByRole('dialog', { name: 'Insert reference' }),
    ).toBeInTheDocument()

    await fireEvent.click(screen.getByRole('button', { name: /Roadmap/ }))
    await fireEvent.click(
      await screen.findByRole('button', { name: /Status/ }),
    )

    expect(onchange).toHaveBeenCalledWith({
      type: 'reference',
      value: { $ref: 'doc-1', property: 'status' },
    })
  })

  it('links a reference to the target page title', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'reference', value: null },
      documents: [{ id: 'doc-1', title: 'Roadmap' }],
      onchange,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Reference target' }),
    )
    await fireEvent.click(screen.getByRole('button', { name: /Roadmap/ }))
    await fireEvent.click(
      await screen.findByRole('button', { name: /title/ }),
    )

    expect(onchange).toHaveBeenCalledWith({
      type: 'reference',
      value: { $ref: 'doc-1' },
    })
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

  it('keeps the text field and date picker in sync', async () => {
    const onchange = vi.fn()
    const { rerender } = render(PropertyValueEditor, {
      value: { type: 'date', value: '2026-11-26' },
      documents: [],
      onchange,
    })
    const input = screen.getByRole('textbox', { name: 'Property value' })
    const picker = screen.getByLabelText('Pick a date')

    await fireEvent.change(input, { target: { value: '2026-12-01' } })
    await fireEvent.blur(input)
    await rerender({
      value: { type: 'date', value: '2026-12-01' },
      documents: [],
      onchange,
    })

    expect(input).toHaveValue('2026-12-01')
    expect(picker).toHaveValue('2026-12-01')

    await fireEvent.change(picker, { target: { value: '2026-12-02' } })
    await rerender({
      value: { type: 'date', value: '2026-12-02' },
      documents: [],
      onchange,
    })

    expect(input).toHaveValue('2026-12-02')
    expect(picker).toHaveValue('2026-12-02')
  })

  it('picking a date for one list item leaves the other items alone', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: {
        type: 'list',
        item_type: 'date',
        value: ['2026-11-26', '2026-12-01'],
      },
      documents: [],
      onchange,
    })

    const firstPicker = screen.getByLabelText('Pick a date for list item 1')
    await fireEvent.change(
      screen.getByLabelText('Pick a date for list item 2'),
      { target: { value: '2026-12-05' } },
    )

    expect(onchange).toHaveBeenCalledWith({
      type: 'list',
      item_type: 'date',
      value: ['2026-11-26', '2026-12-05'],
    })
    expect(firstPicker).toHaveValue('2026-11-26')
  })

  it('editing one date cell does not clear the other cell', async () => {
    const { container } = render(PropertyValueEditorPairHarness)
    const first = within(container.querySelector('[data-cell="1"]') as HTMLElement)
    const second = within(
      container.querySelector('[data-cell="2"]') as HTMLElement,
    )

    expect(
      second.getByRole('textbox', { name: 'Property value' }),
    ).toHaveValue('2026-12-01')

    await fireEvent.change(
      first.getByRole('textbox', { name: 'Property value' }),
      { target: { value: '2026-12-03' } },
    )
    await fireEvent.blur(
      first.getByRole('textbox', { name: 'Property value' }),
    )

    expect(
      first.getByRole('textbox', { name: 'Property value' }),
    ).toHaveValue('2026-12-03')
    expect(
      first.getByLabelText('Pick a date'),
    ).toHaveValue('2026-12-03')
    expect(
      second.getByRole('textbox', { name: 'Property value' }),
    ).toHaveValue('2026-12-01')
    expect(second.getByLabelText('Pick a date')).toHaveValue('2026-12-01')
  })
})

describe('PropertyValueEditor booleans', () => {
  // FR-PROP-004
  it('edits a boolean value through a checkbox', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'boolean', value: true },
      documents: [],
      onchange,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Property value' })
    expect(checkbox).toBeChecked()
    await fireEvent.click(checkbox)
    expect(onchange).toHaveBeenCalledWith({ type: 'boolean', value: false })
  })

  // FR-PROP-005
  it('edits boolean items inside a list', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'list', item_type: 'boolean', value: [true, false] },
      documents: [],
      onchange,
    })

    const first = screen.getByRole('checkbox', { name: 'List item 1' })
    expect(first).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'List item 2' })).not.toBeChecked()
    await fireEvent.click(first)
    expect(onchange).toHaveBeenCalledWith({
      type: 'list',
      item_type: 'boolean',
      value: [false, false],
    })
  })

  it('starts a boolean property unchecked when its type changes', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'string', value: 'old value' },
      documents: [],
      onchange,
    })

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'Property value type' }),
      { target: { value: 'boolean' } },
    )

    expect(onchange).toHaveBeenCalledWith({ type: 'boolean', value: false })
  })
})
