import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import PageTitle from './PageTitle.svelte'

/*
 * Requirements: a page name is the `title` property, including its leading
 * emoji; there is no separate icon section. Changing the icon replaces that
 * prefix. Double-clicking a page row renames it inline, and a rename is
 * written into the reserved `properties` CRDT map so the sidebar and any open
 * tab update without opening the page. Leaving the rename input cancels.
 */

function setup(
  value = '📄 Hello',
  editable = true,
  onenter?: () => void,
) {
  const onchange = vi.fn()
  const oncommit = vi.fn()
  const onfocus = vi.fn()
  const oniconclick = vi.fn()
  render(PageTitle, {
    value,
    editable,
    onchange,
    oncommit,
    onfocus,
    oniconclick,
    onenter,
  })
  return { onchange, oncommit, onfocus, oniconclick }
}

describe('PageTitle', () => {
  it('renders the icon and title text separately', () => {
    setup('🎉 Launch')
    expect(
      screen.getByRole('button', { name: 'Change page icon' }),
    ).toHaveTextContent('🎉')
    expect(
      screen.getByRole('textbox', { name: 'Page title' }),
    ).toHaveValue('Launch')
  })

  it('opens the emoji picker when the icon is clicked', async () => {
    const { oniconclick } = setup('🎉 Launch')
    const button = screen.getByRole('button', { name: 'Change page icon' })
    await userEvent.click(button)
    expect(oniconclick).toHaveBeenCalledOnce()
    expect(oniconclick).toHaveBeenCalledWith(button)
  })

  it('opens the emoji picker for a colon at the start', async () => {
    const { onchange, oniconclick } = setup('📄 ')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.type(input, ':')
    expect(oniconclick).toHaveBeenCalledOnce()
    expect(input).toHaveValue('')
    expect(onchange).toHaveBeenLastCalledWith('📄 ', 'shortcut')
  })

  it('opens the emoji picker for a colon after whitespace', async () => {
    const { onchange, oniconclick } = setup('🎉 Hello ')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.type(input, ':')
    expect(oniconclick).toHaveBeenCalledOnce()
    expect(input).toHaveValue('Hello ')
    expect(onchange).toHaveBeenLastCalledWith('🎉 Hello ', 'shortcut')
  })

  it('keeps a colon that is glued to preceding text', async () => {
    const { onchange, oniconclick } = setup('🎉 Hello')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.type(input, ':')
    expect(oniconclick).not.toHaveBeenCalled()
    expect(input).toHaveValue('Hello:')
    expect(onchange).toHaveBeenLastCalledWith('🎉 Hello:', 'input')
  })

  it('keeps the icon when the title text is edited', async () => {
    const { onchange } = setup('🎉 Launch')
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.type(input, '!')
    expect(onchange).toHaveBeenLastCalledWith('🎉 Launch!', 'input')
  })

  it('commits on blur', async () => {
    const { oncommit } = setup()
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.click(input)
    await userEvent.tab()
    expect(oncommit).toHaveBeenCalledOnce()
  })

  // FR-SECTION-023
  it('commits and hands off to the body on Enter', async () => {
    const onenter = vi.fn()
    const { oncommit } = setup('📄 Hello', true, onenter)
    const input = screen.getByRole('textbox', { name: 'Page title' })
    await userEvent.click(input)
    await userEvent.keyboard('{Enter}')
    expect(oncommit).toHaveBeenCalledOnce()
    expect(onenter).toHaveBeenCalledOnce()
    expect(input).not.toHaveFocus()
  })

  it('disables the icon button for read-only pages', async () => {
    const { oniconclick } = setup('📄 Hello', false)
    const button = screen.getByRole('button', { name: 'Change page icon' })
    expect(button).toBeDisabled()
    await userEvent.click(button)
    expect(oniconclick).not.toHaveBeenCalled()
  })
})
