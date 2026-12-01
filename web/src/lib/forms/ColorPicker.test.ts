import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ColorPicker from './ColorPicker.svelte'

describe('ColorPicker', () => {
  // FR-PROP-052
  it('emits the preset that is pressed and marks the current one', async () => {
    const onchange = vi.fn()
    const { container } = render(ColorPicker, {
      value: '#FFC9C9',
      ariaLabel: 'Fill',
      onchange,
    })

    expect(container.firstElementChild).toHaveClass('color-picker')
    const current = screen.getByRole('button', { name: 'Fill #ffc9c9' })
    expect(current).toHaveClass('color-picker-swatch')
    expect(current).toHaveAttribute('type', 'button')
    expect(current).toHaveAttribute('aria-pressed', 'true')
    const other = screen.getByRole('button', { name: 'Fill #a5d8ff' })
    expect(other).toHaveAttribute('aria-pressed', 'false')

    await userEvent.click(other)
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#a5d8ff', 'preset')

    // Pressing the colour already chosen writes nothing.
    await userEvent.click(current)
    expect(onchange).toHaveBeenCalledTimes(1)
  })

  // FR-PROP-052
  it('shows the presets it is given, in lowercase', () => {
    render(ColorPicker, {
      value: '',
      ariaLabel: 'Stroke',
      presets: ['#FF0000', '#00ff00'],
      allowTransparent: false,
      onchange: vi.fn(),
    })

    expect(
      screen.getAllByRole('button').map((button) => button.ariaLabel),
    ).toEqual(['Stroke #ff0000', 'Stroke #00ff00'])
  })

  // FR-PROP-052
  it('offers transparent unless told not to', async () => {
    const onchange = vi.fn()
    const { unmount } = render(ColorPicker, {
      value: '#1e1e1e',
      ariaLabel: 'Fill',
      onchange,
    })

    await userEvent.click(
      screen.getByRole('button', { name: 'Fill transparent' }),
    )
    expect(onchange).toHaveBeenCalledExactlyOnceWith('transparent', 'preset')
    unmount()

    render(ColorPicker, {
      value: 'transparent',
      ariaLabel: 'Fill',
      allowTransparent: false,
      onchange,
    })
    expect(screen.queryByRole('button', { name: 'Fill transparent' })).toBeNull()
  })

  // FR-PROP-052
  it('marks transparent as the current choice', () => {
    render(ColorPicker, {
      value: 'transparent',
      ariaLabel: 'Fill',
      onchange: vi.fn(),
    })

    expect(
      screen.getByRole('button', { name: 'Fill transparent' }),
    ).toHaveAttribute('aria-pressed', 'true')
  })

  // FR-PROP-053
  it('emits a custom colour when the native picker settles, not while it moves', async () => {
    const onchange = vi.fn()
    render(ColorPicker, { value: '#ffc9c9', ariaLabel: 'Fill', onchange })

    const custom = screen.getByLabelText('Fill custom')
    expect(custom).toHaveAttribute('type', 'color')
    expect(custom).toHaveValue('#ffc9c9')

    await fireEvent.input(custom, { target: { value: '#112233' } })
    await fireEvent.input(custom, { target: { value: '#445566' } })
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.change(custom, { target: { value: '#778899' } })
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#778899', 'custom')
  })

  // FR-PROP-053
  it('shows black in the native picker for a value it cannot hold', () => {
    for (const value of ['', 'transparent', '#abc', '#11223344']) {
      const { unmount } = render(ColorPicker, {
        value,
        ariaLabel: 'Fill',
        onchange: vi.fn(),
      })
      expect(screen.getByLabelText('Fill custom')).toHaveValue('#000000')
      unmount()
    }
  })

  // FR-PROP-054
  it('emits a typed hex colour on Enter, once', async () => {
    const onchange = vi.fn()
    render(ColorPicker, { value: '', ariaLabel: 'Fill', onchange })

    const hex = screen.getByRole('textbox', { name: 'Fill hex' })
    await fireEvent.input(hex, { target: { value: ' #A5D8FF ' } })
    expect(onchange).not.toHaveBeenCalled()
    await fireEvent.keyDown(hex, { key: 'Enter' })
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#a5d8ff', 'text')

    // The blur that follows Enter must not save the same text again.
    await fireEvent.blur(hex)
    expect(onchange).toHaveBeenCalledTimes(1)
  })

  // FR-PROP-054
  it('emits a typed hex colour on blur', async () => {
    const onchange = vi.fn()
    render(ColorPicker, { value: '#ffc9c9', ariaLabel: 'Fill', onchange })

    const hex = screen.getByRole('textbox', { name: 'Fill hex' })
    expect(hex).toHaveValue('#ffc9c9')
    await fireEvent.blur(hex)
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.input(hex, { target: { value: '#abcd' } })
    await fireEvent.blur(hex)
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#abcd', 'text')
  })

  // FR-PROP-054
  it('clears the colour when the hex text is emptied', async () => {
    const onchange = vi.fn()
    render(ColorPicker, { value: '#ffc9c9', ariaLabel: 'Fill', onchange })

    const hex = screen.getByRole('textbox', { name: 'Fill hex' })
    await fireEvent.input(hex, { target: { value: '  ' } })
    await fireEvent.keyDown(hex, { key: 'Enter' })
    expect(onchange).toHaveBeenCalledExactlyOnceWith('', 'text')
  })

  // FR-PROP-054
  it('keeps text that is not a colour, marked invalid, and emits nothing', async () => {
    const onchange = vi.fn()
    render(ColorPicker, { value: '#ffc9c9', ariaLabel: 'Fill', onchange })

    const hex = screen.getByRole('textbox', { name: 'Fill hex' })
    expect(hex).not.toHaveAttribute('aria-invalid')
    await fireEvent.input(hex, { target: { value: 'red' } })
    await fireEvent.keyDown(hex, { key: 'Enter' })
    expect(hex).toHaveAttribute('aria-invalid', 'true')
    expect(hex).toHaveValue('red')
    await fireEvent.blur(hex)
    expect(hex).toHaveAttribute('aria-invalid', 'true')
    expect(onchange).not.toHaveBeenCalled()

    // Typing again clears the mark until the text is next committed.
    await fireEvent.input(hex, { target: { value: '#12' } })
    expect(hex).not.toHaveAttribute('aria-invalid')

    await fireEvent.keyDown(hex, { key: 'Escape' })
    expect(hex).toHaveValue('#ffc9c9')
    await fireEvent.blur(hex)
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-052
  it('disables every control', async () => {
    const onchange = vi.fn()
    render(ColorPicker, {
      value: '#ffc9c9',
      ariaLabel: 'Fill',
      disabled: true,
      onchange,
    })

    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled()
    }
    expect(screen.getByLabelText('Fill custom')).toBeDisabled()
    expect(screen.getByLabelText('Fill hex')).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Fill #a5d8ff' }))
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-052
  it('follows a value changed from outside', async () => {
    const { rerender } = render(ColorPicker, {
      value: '#ffc9c9',
      ariaLabel: 'Fill',
      onchange: vi.fn(),
    })

    await rerender({ value: '#a5d8ff' })
    expect(
      screen.getByRole('button', { name: 'Fill #a5d8ff' }),
    ).toHaveAttribute('aria-pressed', 'true')
    expect(
      screen.getByRole('button', { name: 'Fill #ffc9c9' }),
    ).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByLabelText('Fill hex')).toHaveValue('#a5d8ff')
    expect(screen.getByLabelText('Fill custom')).toHaveValue('#a5d8ff')
  })
})

describe('ColorPicker expanded', () => {
  // FR-PROP-059
  it('shows a colour area and hue slider instead of the native control', () => {
    const { container } = render(ColorPicker, {
      value: '#ff0000',
      ariaLabel: 'Fill',
      expanded: true,
      onchange: vi.fn(),
    })

    expect(container.querySelector('input[type="color"]')).toBeNull()
    const area = screen.getByRole('slider', {
      name: 'Fill saturation and brightness',
    })
    expect(area).toHaveAttribute('aria-valuetext', 'Saturation 100%, brightness 100%')
    const hue = screen.getByRole('slider', { name: 'Fill hue' })
    expect(hue).toHaveValue('0')
    expect(hue).toHaveAttribute('aria-valuetext', '0 degrees')
    // A cell editor starts in the hex field (FR-PROP-063).
    expect(screen.getByLabelText('Fill hex')).toHaveAttribute(
      'data-editor-start',
    )
  })

  // FR-PROP-053
  it('saves an arrow-key move on the colour area once, when the key is let go', async () => {
    const onchange = vi.fn()
    render(ColorPicker, {
      value: '#ff0000',
      ariaLabel: 'Fill',
      expanded: true,
      onchange,
    })

    const area = screen.getByRole('slider', {
      name: 'Fill saturation and brightness',
    })
    await fireEvent.keyDown(area, { key: 'ArrowDown', shiftKey: true })
    await fireEvent.keyDown(area, { key: 'ArrowDown', shiftKey: true })
    await fireEvent.keyDown(area, { key: 'ArrowLeft' })
    expect(onchange).not.toHaveBeenCalled()
    expect(area).toHaveAttribute('aria-valuetext', 'Saturation 99%, brightness 80%')
    expect(screen.getByLabelText('Fill hex')).toHaveValue('#cc0202')

    await fireEvent.keyUp(area, { key: 'ArrowLeft' })
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#cc0202', 'custom')
  })

  // FR-PROP-053
  it('saves a hue once it is set, not while it moves', async () => {
    const onchange = vi.fn()
    render(ColorPicker, {
      value: '#ff0000',
      ariaLabel: 'Fill',
      expanded: true,
      onchange,
    })

    const hue = screen.getByRole('slider', { name: 'Fill hue' })
    await fireEvent.input(hue, { target: { value: '60' } })
    await fireEvent.input(hue, { target: { value: '120' } })
    expect(onchange).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Fill hex')).toHaveValue('#00ff00')

    await fireEvent.change(hue, { target: { value: '120' } })
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#00ff00', 'custom')
  })

  // FR-PROP-053
  it('saves a hue moved by a held key once, when the key is let go', async () => {
    const onchange = vi.fn()
    render(ColorPicker, {
      value: '#ff0000',
      ariaLabel: 'Fill',
      expanded: true,
      onchange,
    })

    // A native range input sends input and change for every step a key takes.
    const hue = screen.getByRole('slider', { name: 'Fill hue' })
    for (const value of ['1', '2', '3']) {
      await fireEvent.keyDown(hue, { key: 'ArrowRight' })
      await fireEvent.input(hue, { target: { value } })
      await fireEvent.change(hue, { target: { value } })
    }
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.keyUp(hue, { key: 'ArrowRight' })
    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange.mock.calls[0][1]).toBe('custom')
  })

  // FR-PROP-053
  it('takes saturation to its ends and brightness by tens with the paging keys', async () => {
    const onchange = vi.fn()
    render(ColorPicker, {
      value: '#ff0000',
      ariaLabel: 'Fill',
      expanded: true,
      onchange,
    })

    const area = screen.getByRole('slider', {
      name: 'Fill saturation and brightness',
    })
    await fireEvent.keyDown(area, { key: 'Home' })
    expect(area).toHaveAttribute('aria-valuetext', 'Saturation 0%, brightness 100%')
    await fireEvent.keyDown(area, { key: 'End' })
    await fireEvent.keyDown(area, { key: 'PageDown' })
    expect(area).toHaveAttribute('aria-valuetext', 'Saturation 100%, brightness 90%')
    await fireEvent.keyUp(area, { key: 'PageDown' })
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#e60000', 'custom')
  })

  // FR-PROP-054
  it('clears a refused hex mark once the colour area moves', async () => {
    render(ColorPicker, {
      value: '#ff0000',
      ariaLabel: 'Fill',
      expanded: true,
      onchange: vi.fn(),
    })

    const hex = screen.getByLabelText('Fill hex')
    await fireEvent.input(hex, { target: { value: 'red' } })
    await fireEvent.keyDown(hex, { key: 'Enter' })
    expect(hex).toHaveAttribute('aria-invalid', 'true')

    await fireEvent.keyDown(
      screen.getByRole('slider', { name: 'Fill saturation and brightness' }),
      { key: 'ArrowLeft' },
    )
    expect(hex).not.toHaveAttribute('aria-invalid')
    expect(hex).toHaveValue('#ff0303')
  })

  // FR-PROP-053
  it('keeps the alpha of the stored colour and the hue of a grey', async () => {
    const onchange = vi.fn()
    const { rerender } = render(ColorPicker, {
      value: '#ff000080',
      ariaLabel: 'Fill',
      expanded: true,
      onchange,
    })

    const hue = screen.getByRole('slider', { name: 'Fill hue' })
    await fireEvent.change(hue, { target: { value: '240' } })
    expect(onchange).toHaveBeenLastCalledWith('#0000ff80', 'custom')

    // A grey has no hue of its own; the slider stays where it was.
    await rerender({ value: '#808080' })
    expect(hue).toHaveValue('240')
  })

  // FR-PROP-052
  it('disables the colour area and hue slider for a reader', async () => {
    const onchange = vi.fn()
    render(ColorPicker, {
      value: '#ff0000',
      ariaLabel: 'Fill',
      expanded: true,
      disabled: true,
      onchange,
    })

    const area = screen.getByRole('slider', {
      name: 'Fill saturation and brightness',
    })
    expect(area).toHaveAttribute('aria-disabled', 'true')
    expect(area).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('slider', { name: 'Fill hue' })).toBeDisabled()
    await fireEvent.keyDown(area, { key: 'ArrowLeft' })
    await fireEvent.keyUp(area, { key: 'ArrowLeft' })
    expect(onchange).not.toHaveBeenCalled()
  })
})
