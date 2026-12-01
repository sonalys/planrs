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
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#a5d8ff')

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
    expect(onchange).toHaveBeenCalledExactlyOnceWith('transparent')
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
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#778899')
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
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#a5d8ff')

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
    expect(onchange).toHaveBeenCalledExactlyOnceWith('#abcd')
  })

  // FR-PROP-054
  it('clears the colour when the hex text is emptied', async () => {
    const onchange = vi.fn()
    render(ColorPicker, { value: '#ffc9c9', ariaLabel: 'Fill', onchange })

    const hex = screen.getByRole('textbox', { name: 'Fill hex' })
    await fireEvent.input(hex, { target: { value: '  ' } })
    await fireEvent.keyDown(hex, { key: 'Enter' })
    expect(onchange).toHaveBeenCalledExactlyOnceWith('')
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
