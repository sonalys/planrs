import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { tick } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueEditor from './PropertyValueEditor.svelte'
import PropertyValueEditorPairHarness from '@/test/PropertyValueEditorPairHarness.svelte'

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
    expect(screen.getByLabelText('Pick a date for list item 1')).toHaveValue(
      '2026-11-26',
    )
    expect(screen.getByLabelText('Pick a date for list item 2')).toHaveValue(
      '2026-12-01',
    )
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

    await fireEvent.click(screen.getByRole('option', { name: /Roadmap/ }))
    await fireEvent.click(await screen.findByRole('option', { name: /Status/ }))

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
    await fireEvent.click(screen.getByRole('option', { name: /Roadmap/ }))
    await fireEvent.click(await screen.findByRole('option', { name: /title/ }))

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
    const first = within(
      container.querySelector('[data-cell="1"]') as HTMLElement,
    )
    const second = within(
      container.querySelector('[data-cell="2"]') as HTMLElement,
    )

    expect(second.getByRole('textbox', { name: 'Property value' })).toHaveValue(
      '2026-12-01',
    )

    await fireEvent.change(
      first.getByRole('textbox', { name: 'Property value' }),
      { target: { value: '2026-12-03' } },
    )
    await fireEvent.blur(first.getByRole('textbox', { name: 'Property value' }))

    expect(first.getByRole('textbox', { name: 'Property value' })).toHaveValue(
      '2026-12-03',
    )
    expect(first.getByLabelText('Pick a date')).toHaveValue('2026-12-03')
    expect(second.getByRole('textbox', { name: 'Property value' })).toHaveValue(
      '2026-12-01',
    )
    expect(second.getByLabelText('Pick a date')).toHaveValue('2026-12-01')
  })
})

describe('PropertyValueEditor booleans', () => {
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
  it('edits boolean items inside a list', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'list', item_type: 'boolean', value: [true, false] },
      documents: [],
      onchange,
    })

    const first = screen.getByRole('checkbox', { name: 'List item 1' })
    expect(first).toBeChecked()
    expect(
      screen.getByRole('checkbox', { name: 'List item 2' }),
    ).not.toBeChecked()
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

describe('PropertyValueEditor drafts', () => {
  it('abandons the draft on Escape instead of saving it on blur', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'string', value: 'draft' },
      documents: [],
      onchange,
    })

    const input = screen.getByRole('textbox', { name: 'Property value' })
    await fireEvent.input(input, { target: { value: 'published' } })
    await fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveValue('draft')
    await fireEvent.blur(input)

    expect(onchange).not.toHaveBeenCalled()
  })
  it('saves nothing when the field is left unchanged', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'integer', value: 42 },
      documents: [],
      onchange,
    })

    await fireEvent.blur(
      screen.getByRole('textbox', { name: 'Property value' }),
    )

    expect(onchange).not.toHaveBeenCalled()
  })
  it('keeps an invalid draft in the field with its reason', async () => {
    const onchange = vi.fn()
    const ondone = vi.fn()
    const oninvalid = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'integer', value: 42 },
      documents: [],
      commitInPlace: true,
      ondone,
      oninvalid,
      onchange,
    })

    const input = screen.getByRole('textbox', { name: 'Property value' })
    await fireEvent.input(input, { target: { value: 'abc' } })
    await fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.getByRole('alert')).toHaveTextContent('Enter a number')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveValue('abc')
    expect(ondone).not.toHaveBeenCalled()
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.blur(input)
    expect(oninvalid).toHaveBeenCalledWith(input, 'Enter a number')
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveValue('42')
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('saves once on Enter and reports that the edit is done', async () => {
    const onchange = vi.fn()
    const ondone = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'integer', value: 42 },
      documents: [],
      commitInPlace: true,
      ondone,
      onchange,
    })

    const input = screen.getByRole('textbox', { name: 'Property value' })
    await fireEvent.input(input, { target: { value: '43' } })
    await fireEvent.keyDown(input, { key: 'Enter' })
    await fireEvent.blur(input)

    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange).toHaveBeenCalledWith({ type: 'integer', value: 43 })
    expect(ondone).toHaveBeenCalledOnce()
  })
  it('rejects impossible dates and invalid URLs with the shared messages', async () => {
    const onchange = vi.fn()
    const { unmount } = render(PropertyValueEditor, {
      value: { type: 'date', value: '2026-11-26' },
      documents: [],
      onchange,
    })
    const date = screen.getByRole('textbox', { name: 'Property value' })
    await fireEvent.input(date, { target: { value: '2026-02-31' } })
    await fireEvent.blur(date)
    expect(screen.getByRole('alert')).toHaveTextContent(
      'That date does not exist',
    )
    unmount()

    render(PropertyValueEditor, {
      value: { type: 'url', value: { href: 'https://example.com/' } },
      documents: [],
      onchange,
    })
    const url = screen.getByRole('textbox', { name: 'Property value' })
    expect(url).toHaveValue('https://example.com/')
    await fireEvent.input(url, { target: { value: 'example.com' } })
    await fireEvent.blur(url)
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a valid URL')
    expect(onchange).not.toHaveBeenCalled()
  })
})

describe('PropertyValueEditor links', () => {
  const stored = {
    href: 'https://example.com/',
    display: 'preview',
    preview: { title: 'Example' },
  }
  it('switches across link, side preview, and stacked preview while keeping the href and preview', async () => {
    const onchange = vi.fn()
    const { rerender } = render(PropertyValueEditor, {
      value: { type: 'url', value: stored },
      documents: [],
      linkDisplayToggle: true,
      onchange,
    })
    const asLink = screen.getByRole('button', { name: 'Show as link' })
    const side = screen.getByRole('button', { name: 'Image beside text' })
    const stacked = screen.getByRole('button', { name: 'Image on top' })
    expect(side).toHaveAttribute('aria-pressed', 'true')
    expect(asLink).toHaveAttribute('aria-pressed', 'false')
    expect(stacked).toHaveAttribute('aria-pressed', 'false')

    await fireEvent.click(stacked)
    const stackedVal = {
      type: 'url',
      value: { ...stored, display: 'preview', layout: 'stacked' },
    }
    expect(onchange).toHaveBeenLastCalledWith(stackedVal)

    await rerender({ value: stackedVal })
    expect(stacked).toHaveAttribute('aria-pressed', 'true')

    await fireEvent.click(asLink)
    const compact = { type: 'url', value: { ...stored, display: 'compact' } }
    expect(onchange).toHaveBeenLastCalledWith(compact)

    await rerender({ value: compact })
    expect(asLink).toHaveAttribute('aria-pressed', 'true')
    await fireEvent.click(side)
    expect(onchange).toHaveBeenLastCalledWith({
      type: 'url',
      value: { ...stored, display: 'preview' },
    })
  })
  it('offers the 3-way display chooser only where it is asked for, disabled for a reader', async () => {
    const { unmount } = render(PropertyValueEditor, {
      value: { type: 'url', value: stored },
      documents: [],
      onchange: vi.fn(),
    })
    expect(screen.queryByRole('group', { name: 'Link display' })).toBeNull()
    unmount()

    render(PropertyValueEditor, {
      value: { type: 'url', value: stored },
      documents: [],
      readOnly: true,
      linkDisplayToggle: true,
      onchange: vi.fn(),
    })
    for (const label of ['Show as link', 'Image beside text', 'Image on top']) {
      expect(screen.getByRole('button', { name: label })).toBeDisabled()
    }
  })
  it('keeps the display layout chosen before a link is entered', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'url', value: null },
      documents: [],
      linkDisplayToggle: true,
      onchange,
    })
    const stacked = screen.getByRole('button', { name: 'Image on top' })
    expect(
      screen.getByRole('button', { name: 'Show as link' }),
    ).toHaveAttribute('aria-pressed', 'true')
    await fireEvent.click(stacked)
    expect(stacked).toHaveAttribute('aria-pressed', 'true')
    expect(onchange).not.toHaveBeenCalled()

    const field = screen.getByRole('textbox', { name: 'URL' })
    const textField = screen.getByRole('textbox', { name: 'Text' })
    await fireEvent.input(textField, { target: { value: 'Draft Docs' } })
    await fireEvent.blur(textField)
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.input(field, { target: { value: 'https://a.test' } })
    await fireEvent.blur(field)
    expect(onchange).toHaveBeenCalledWith({
      type: 'url',
      value: {
        href: 'https://a.test/',
        label: 'Draft Docs',
        display: 'preview',
        layout: 'stacked',
      },
    })
  })
  it('edits and clears custom display text while preserving href, layout, and preview', async () => {
    const onchange = vi.fn()
    const { rerender } = render(PropertyValueEditor, {
      value: { type: 'url', value: stored },
      documents: [],
      linkDisplayToggle: true,
      onchange,
    })
    const textField = screen.getByRole('textbox', { name: 'Text' })
    expect(textField).toHaveValue('')

    await fireEvent.input(textField, { target: { value: 'Custom Title' } })
    await fireEvent.blur(textField)
    const labeled = {
      type: 'url',
      value: { ...stored, label: 'Custom Title' },
    }
    expect(onchange).toHaveBeenLastCalledWith(labeled)

    await rerender({ value: labeled })
    expect(textField).toHaveValue('Custom Title')

    await fireEvent.input(textField, { target: { value: '   ' } })
    await fireEvent.blur(textField)
    expect(onchange).toHaveBeenLastCalledWith({ type: 'url', value: stored })
  })
  it('keeps the stored preview for the same href and drops it for a new one', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'url', value: stored },
      documents: [],
      linkDisplayToggle: true,
      onchange,
    })
    const field = screen.getByRole('textbox', { name: 'URL' })
    await fireEvent.input(field, { target: { value: 'https://example.com' } })
    await fireEvent.blur(field)
    expect(onchange).toHaveBeenLastCalledWith({ type: 'url', value: stored })

    await fireEvent.input(field, { target: { value: 'https://other.test/' } })
    await fireEvent.blur(field)
    expect(onchange).toHaveBeenLastCalledWith({
      type: 'url',
      value: { href: 'https://other.test/', display: 'preview' },
    })
  })
  it('saves an emptied link as null', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'url', value: stored },
      documents: [],
      onchange,
    })
    const field = screen.getByRole('textbox', { name: 'Property value' })
    await fireEvent.input(field, { target: { value: '' } })
    await fireEvent.blur(field)
    expect(onchange).toHaveBeenCalledWith({ type: 'url', value: null })
  })
})

describe('PropertyValueEditor lists and dictionaries', () => {
  it('saves a list item on Enter and keeps focus in it', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'list', item_type: 'string', value: [''] },
      documents: [],
      commitInPlace: true,
      onchange,
    })

    const item = screen.getByRole('textbox', { name: 'List item 1' })
    await user.click(item)
    await user.keyboard('alpha{Enter}')

    expect(onchange).toHaveBeenCalledWith({
      type: 'list',
      item_type: 'string',
      value: ['alpha'],
    })
    expect(item).toHaveFocus()
  })
  it('always applies a list item type change', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'list', item_type: 'string', value: ['7', 'alpha'] },
      documents: [],
      onchange,
    })

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'List item type' }),
      { target: { value: 'integer' } },
    )

    expect(onchange).toHaveBeenCalledWith({
      type: 'list',
      item_type: 'integer',
      value: [7, 0],
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('adds a dictionary entry on Enter and moves to its value', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    const { rerender } = render(PropertyValueEditor, {
      value: { type: 'dict', value: {} },
      documents: [],
      onchange,
    })

    const key = screen.getByRole('textbox', { name: 'New dictionary key' })
    await user.click(key)
    await user.keyboard('owner{Enter}')

    const added = {
      type: 'dict',
      value: { owner: { type: 'string', value: '' } },
    }
    expect(onchange).toHaveBeenCalledWith(added)
    expect(key).toHaveValue('')
    expect(key).toHaveFocus()

    await rerender({ value: added })
    await tick()
    expect(
      screen.getByRole('textbox', { name: 'Property value' }),
    ).toHaveFocus()
  })
  it('keeps focus in the editor when Add is clicked', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'dict', value: {} },
      documents: [],
      onchange,
    })

    const key = screen.getByRole('textbox', { name: 'New dictionary key' })
    await user.type(key, 'owner')
    await user.click(screen.getByRole('button', { name: 'Add entry' }))

    expect(onchange).toHaveBeenCalledOnce()
    expect(key).toHaveFocus()
  })
})

describe('PropertyValueEditor colours', () => {
  it('shows a colour as a circle and a button that opens the picker', () => {
    const { container } = render(PropertyValueEditor, {
      value: { type: 'color', value: '#ffc9c9' },
      documents: [],
      showType: false,
      onchange: vi.fn(),
    })

    const button = screen.getByRole('button', {
      name: 'Property value: #ffc9c9',
    })
    expect(button).toHaveAttribute('popovertarget')
    expect(button.querySelector('.color-field-swatch')).not.toBeNull()
    expect(container.querySelector('.color-picker')).toBeNull()
  })
  it('disables the colour picker button for a reader', () => {
    render(PropertyValueEditor, {
      value: { type: 'color', value: '#ffc9c9' },
      documents: [],
      readOnly: true,
      onchange: vi.fn(),
    })

    expect(
      screen.getByRole('button', { name: 'Property value: #ffc9c9' }),
    ).toBeDisabled()
  })
  it('shows the whole picker in place for a cell editor', async () => {
    const onchange = vi.fn()
    const { container } = render(PropertyValueEditor, {
      value: { type: 'color', value: '#ffc9c9' },
      documents: [],
      showType: false,
      colorInline: true,
      onchange,
    })

    expect(container.querySelector('.color-field')).toBeNull()
    expect(container.querySelector('.color-picker.expanded')).not.toBeNull()
    expect(
      screen.getByRole('button', { name: 'Property value #ffc9c9' }),
    ).toHaveAttribute('aria-pressed', 'true')
    expect(
      screen.getByRole('slider', { name: 'Property value hue' }),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Property value hex')).toHaveValue('#ffc9c9')

    await userEvent.click(
      screen.getByRole('button', { name: 'Property value transparent' }),
    )
    expect(onchange).toHaveBeenCalledExactlyOnceWith({
      type: 'color',
      value: 'transparent',
    })
  })
  it('saves a typed colour once on Enter and reports that the edit is done', async () => {
    const onchange = vi.fn()
    const ondone = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'color', value: '' },
      documents: [],
      commitInPlace: true,
      colorInline: true,
      ondone,
      onchange,
    })

    const hex = screen.getByLabelText('Property value hex')
    await fireEvent.input(hex, { target: { value: ' #A5D8FF ' } })
    await fireEvent.keyDown(hex, { key: 'Enter' })
    await fireEvent.blur(hex)

    expect(onchange).toHaveBeenCalledExactlyOnceWith({
      type: 'color',
      value: '#a5d8ff',
    })
    expect(ondone).toHaveBeenCalledTimes(1)
  })
  it('keeps text that is not a colour, with the reason, and saves nothing', async () => {
    const onchange = vi.fn()
    const ondone = vi.fn()
    const oninvalid = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'color', value: '#ffc9c9' },
      documents: [],
      commitInPlace: true,
      colorInline: true,
      ondone,
      oninvalid,
      onchange,
    })

    const hex = screen.getByLabelText('Property value hex')
    await fireEvent.input(hex, { target: { value: 'red' } })
    await fireEvent.keyDown(hex, { key: 'Enter' })

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Enter a color as #rrggbb',
    )
    expect(hex).toHaveAttribute('aria-invalid', 'true')
    expect(hex).toHaveValue('red')
    expect(oninvalid).toHaveBeenCalledWith(hex, 'Enter a color as #rrggbb')
    expect(ondone).not.toHaveBeenCalled()
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.keyDown(hex, { key: 'Escape' })
    expect(hex).toHaveValue('#ffc9c9')
    expect(hex).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('disables the in-place picker for a reader', () => {
    render(PropertyValueEditor, {
      value: { type: 'color', value: '#ffc9c9' },
      documents: [],
      readOnly: true,
      colorInline: true,
      onchange: vi.fn(),
    })

    expect(
      screen.getByRole('button', { name: 'Property value #ffc9c9' }),
    ).toBeDisabled()
    expect(
      screen.getByRole('slider', { name: 'Property value hue' }),
    ).toBeDisabled()
    expect(screen.getByLabelText('Property value hex')).toBeDisabled()
  })
  it('starts a property changed to a colour with no colour', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'string', value: 'hello' },
      documents: [],
      onchange,
    })

    await userEvent.selectOptions(
      screen.getByLabelText('Property value type'),
      'color',
    )
    expect(onchange).toHaveBeenCalledWith({ type: 'color', value: '' })
  })
  it('types the colours of a list as text', async () => {
    const onchange = vi.fn()
    render(PropertyValueEditor, {
      value: { type: 'list', item_type: 'color', value: ['#ffc9c9'] },
      documents: [],
      onchange,
    })

    expect(screen.getByRole('textbox', { name: 'List item 1' })).toHaveValue(
      '#ffc9c9',
    )
    expect(
      screen.getByRole('textbox', { name: 'New list item' }),
    ).toHaveAttribute('placeholder', '#rrggbb')
  })
})
