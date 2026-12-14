import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import PageTitle from './PageTitle.svelte'

function setup(value = '📄 Hello', editable = true, onenter?: () => void) {
  const onchange = vi.fn()
  const oncommit = vi.fn()
  const onfocus = vi.fn()
  const oniconclick = vi.fn()
  const result = render(PageTitle, {
    value,
    editable,
    onchange,
    oncommit,
    onfocus,
    oniconclick,
    onenter,
  })
  return { ...result, onchange, oncommit, onfocus, oniconclick }
}

describe('PageTitle', () => {
  it('renders the full title including leading emoji in one input with a clickable emoji trigger preceding the input in Tab order', () => {
    const { container } = setup('🎉 Launch')
    expect(container.querySelector('.page-icon')).toBeNull()
    const input = screen.getByRole('textbox', { name: 'Page title' })
    const trigger = screen.getByRole('button', { name: 'Change page emoji' })
    expect(input).toHaveValue('🎉 Launch')
    expect(trigger).toBeEnabled()
    expect(
      Boolean(
        trigger.compareDocumentPosition(input) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true)
  })
  it('opens the emoji drawer in leading mode when the leading emoji trigger is clicked', async () => {
    const { oniconclick } = setup('🎉 Launch')
    const button = screen.getByRole('button', { name: 'Change page emoji' })
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.click(button)
    expect(oniconclick).toHaveBeenCalledOnce()
    expect(oniconclick).toHaveBeenCalledWith(button, {
      mode: 'leading',
      fallbackOpener: input,
    })
  })
  it('renders no emoji trigger and no placeholder icon when the title has no leading emoji', () => {
    const { container } = setup('Plain title')
    expect(container.querySelector('.page-icon')).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Change page emoji' }),
    ).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Page title' })).toHaveValue(
      'Plain title',
    )
  })
  it('opens the emoji picker in insert mode at caret 0 for a colon in an empty title', async () => {
    const { onchange, oniconclick } = setup('')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.type(input, ':')
    expect(oniconclick).toHaveBeenCalledOnce()
    expect(oniconclick).toHaveBeenCalledWith(input, {
      mode: 'insert',
      caret: 0,
      fallbackOpener: input,
    })
    expect(input).toHaveValue('')
    expect(onchange).toHaveBeenLastCalledWith('', 'shortcut')
  })
  it('opens the emoji picker in leading mode for a colon typed before existing title text', async () => {
    const { onchange, oniconclick } = setup('Roadmap')
    const input = screen.getByRole('textbox', {
      name: 'Page title',
    }) as HTMLInputElement
    input.focus()
    input.setSelectionRange(0, 0)
    await userEvent.type(input, ':', {
      initialSelectionStart: 0,
      initialSelectionEnd: 0,
    })
    expect(oniconclick).toHaveBeenCalledOnce()
    expect(oniconclick).toHaveBeenCalledWith(input, {
      mode: 'leading',
      caret: undefined,
      fallbackOpener: input,
    })
    expect(input).toHaveValue('Roadmap')
    expect(onchange).toHaveBeenLastCalledWith('Roadmap', 'shortcut')
  })
  it('opens the emoji picker in insert mode for a colon after whitespace mid-title', async () => {
    const { onchange, oniconclick } = setup('🎉 Hello ')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.type(input, ':')
    expect(oniconclick).toHaveBeenCalledOnce()
    expect(oniconclick).toHaveBeenCalledWith(input, {
      mode: 'insert',
      caret: '🎉 Hello '.length,
      fallbackOpener: input,
    })
    expect(input).toHaveValue('🎉 Hello ')
    expect(onchange).toHaveBeenLastCalledWith('🎉 Hello ', 'shortcut')
  })
  it('keeps a colon that is glued to preceding text', async () => {
    const { onchange, oniconclick } = setup('🎉 Hello')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.type(input, ':')
    expect(oniconclick).not.toHaveBeenCalled()
    expect(input).toHaveValue('🎉 Hello:')
    expect(onchange).toHaveBeenLastCalledWith('🎉 Hello:', 'input')
  })
  it('lets writers edit or delete the inline emoji directly inside the title input', async () => {
    const { onchange } = setup('🎉 Launch')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.type(input, '!')
    expect(onchange).toHaveBeenLastCalledWith('🎉 Launch!', 'input')

    await userEvent.clear(input)
    await userEvent.type(input, 'Plain')
    expect(onchange).toHaveBeenLastCalledWith('Plain', 'input')
  })

  it('commits on blur', async () => {
    const { oncommit } = setup()
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.click(input)
    await userEvent.tab()
    expect(oncommit).toHaveBeenCalledOnce()
  })
  it('commits and hands off to the body on Enter, ignoring IME composition', async () => {
    const onenter = vi.fn()
    const { oncommit } = setup('📄 Hello', true, onenter)
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.click(input)

    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(onenter).not.toHaveBeenCalled()

    await userEvent.keyboard('{Enter}')
    expect(oncommit).toHaveBeenCalledOnce()
    expect(onenter).toHaveBeenCalledOnce()
    expect(input).not.toHaveFocus()
  })
  it('hands ArrowDown to what is below, and leaves the key alone when nothing took it', () => {
    let moved = true
    const onarrowdown = vi.fn(() => moved)
    render(PageTitle, {
      value: '📄 Hello',
      editable: true,
      onchange: vi.fn(),
      oncommit: vi.fn(),
      onfocus: vi.fn(),
      oniconclick: vi.fn(),
      onarrowdown,
    })
    const input = screen.getByRole('textbox', { name: 'Page title' })
    const press = (init: KeyboardEventInit): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        bubbles: true,
        cancelable: true,
        ...init,
      })
      input.dispatchEvent(event)
      return event
    }

    expect(press({}).defaultPrevented).toBe(true)
    expect(onarrowdown).toHaveBeenCalledWith(input)

    moved = false
    expect(press({}).defaultPrevented).toBe(false)
    onarrowdown.mockClear()
    press({ shiftKey: true })
    press({ altKey: true })
    expect(onarrowdown).not.toHaveBeenCalled()
    ;(input as HTMLInputElement).setSelectionRange(0, 3)
    press({})
    expect(onarrowdown).not.toHaveBeenCalled()
  })
  it('omits the clickable emoji trigger for read-only pages', () => {
    setup('📄 Hello', false)
    expect(
      screen.queryByRole('button', { name: 'Change page emoji' }),
    ).toBeNull()
    const input = screen.getByRole('textbox', { name: 'Page title' })
    expect(input).toHaveValue('📄 Hello')
    expect(input).toHaveAttribute('readonly')
  })
})
