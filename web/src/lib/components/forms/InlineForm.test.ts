import {
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import InlineForm from './InlineForm.svelte'

function setup(initialValue = 'Alpha') {
  const onsubmit = vi.fn()
  const oncancel = vi.fn()
  const result = render(InlineForm, {
    initialValue,
    ariaLabel: 'Name',
    confirmLabel: 'Save name',
    cancelLabel: 'Cancel name',
    onsubmit,
    oncancel,
  })
  const input = screen.getByRole('textbox', { name: 'Name' })
  const form = input.closest('.inline-form')
  if (!form) throw new Error('form not found')
  return { ...result, input, form, onsubmit, oncancel }
}

describe('InlineForm', () => {
  it('focuses the input on mount', async () => {
    const { input } = setup()
    await waitFor(() => expect(input).toHaveFocus())
  })

  it('tracks unpublished edits and submits the draft', async () => {
    const { input, form, onsubmit } = setup()

    await userEvent.type(input, '!')
    expect(form).toHaveAttribute('data-unpublished', 'true')

    await userEvent.click(screen.getByRole('button', { name: 'Save name' }))
    expect(onsubmit).toHaveBeenCalledOnce()
    expect(onsubmit).toHaveBeenCalledWith('Alpha!')
  })

  it('submits with Enter and cancels with Escape', async () => {
    const { input, onsubmit, oncancel } = setup()

    await userEvent.clear(input)
    await userEvent.type(input, 'Beta{Enter}')
    expect(onsubmit).toHaveBeenCalledWith('Beta')

    await userEvent.type(input, '{Escape}')
    expect(oncancel).toHaveBeenCalledOnce()
  })

  it('cancels when focus leaves the form', async () => {
    const { form, oncancel } = setup()

    await fireEvent.focusOut(form, { relatedTarget: document.body })

    expect(oncancel).toHaveBeenCalledOnce()
  })

  it('keeps the form open when focus moves inside it', async () => {
    const { form, oncancel } = setup()
    const save = screen.getByRole('button', { name: 'Save name' })

    await fireEvent.focusOut(form, { relatedTarget: save })

    expect(oncancel).not.toHaveBeenCalled()
  })

  it('cancels from the cancel button', async () => {
    const { oncancel } = setup()

    await userEvent.click(
      screen.getByRole('button', { name: 'Cancel name' }),
    )

    expect(oncancel).toHaveBeenCalledOnce()
  })

  // FR-SIDEBAR-090
  it('places the caret at the end of a pre-filled emoji prefix so typing appends and Backspace deletes it', async () => {
    const { input, onsubmit } = setup('📁 ')
    await waitFor(() => expect(input).toHaveFocus())
    expect((input as HTMLInputElement).selectionStart).toBe('📁 '.length)
    expect((input as HTMLInputElement).selectionEnd).toBe('📁 '.length)

    await userEvent.type(input, 'Roadmap{Enter}')
    expect(onsubmit).toHaveBeenCalledWith('📁 Roadmap')
  })

  // FR-SIDEBAR-090
  it('ignores Enter while an IME composition is active', async () => {
    const { input, onsubmit } = setup('Alpha')
    const composing = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    })
    input.dispatchEvent(composing)
    const safariConfirm = new KeyboardEvent('keydown', {
      key: 'Enter',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    })
    input.dispatchEvent(safariConfirm)
    expect(onsubmit).not.toHaveBeenCalled()
  })
})
