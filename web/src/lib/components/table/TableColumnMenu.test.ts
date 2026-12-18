import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TableColumnMenu from './TableColumnMenu.svelte'

let header: HTMLButtonElement
let after: HTMLButtonElement

beforeEach(() => {
  header = document.createElement('button')
  header.dataset.header = ''
  header.textContent = 'Status'
  after = document.createElement('button')
  after.textContent = 'Next control'
  document.body.append(header, after)
})

afterEach(() => {
  header.remove()
  after.remove()
})

function setup(props: Record<string, unknown> = {}) {
  const onclose = vi.fn()
  const onaction = vi.fn()
  const user = userEvent.setup()
  render(TableColumnMenu, {
    props: {
      anchor: '[data-header]',
      name: 'Status',
      enter: false,
      canMoveLeft: true,
      canMoveRight: true,
      hasWidth: false,
      anyWidth: false,
      onclose,
      onaction,
      ...props,
    },
  })
  return { onclose, onaction, user }
}

const names = () =>
  screen
    .getAllByRole('menuitem')
    .map((item) => item.textContent?.trim().replace(/\s+/g, ' '))
const action = (name: string | RegExp) => screen.getByRole('menuitem', { name })

describe('TableColumnMenu', () => {
  it('offers the Wrap text menuitemcheckbox only for textual columns', async () => {
    const { onaction, user } = setup({ canWrap: true, wrapText: true })
    const toggle = screen.getByRole('menuitemcheckbox', { name: /Wrap text/ })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    await user.click(toggle)
    expect(onaction).toHaveBeenCalledWith('toggle-wrap')
  })
  it('hides Wrap text when canWrap is false', () => {
    setup({ canWrap: false })
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull()
  })
  it('lists the column actions under the column name', () => {
    setup()

    expect(
      screen.getByRole('menu', { name: 'Column Status' }),
    ).toBeInTheDocument()
    expect(names()).toEqual([
      'Edit name and type…',
      'Insert column left',
      'Insert column right',
      'Move left Alt ←',
      'Move right Alt →',
      'Delete column',
    ])
  })
  it('offers the width actions only while there are widths', () => {
    setup({ hasWidth: true, anyWidth: true })
    expect(names()).toContain('Reset width')
    expect(names()).toContain('Reset all widths')
  })
  it('offers only the table-wide reset when this column has no width', () => {
    setup({ hasWidth: false, anyWidth: true })
    expect(names()).not.toContain('Reset width')
    expect(names()).toContain('Reset all widths')
  })
  it('focuses the first action when opened from the keyboard', () => {
    setup({ enter: true })
    expect(action('Edit name and type…')).toHaveFocus()
  })
  it('takes focus itself when opened with a pointer, and Down enters it', async () => {
    header.focus()
    const { user } = setup({ enter: false })
    expect(screen.getByRole('menu')).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    expect(action('Edit name and type…')).toHaveFocus()
  })
  it('asks to close on Escape before any action has focus', async () => {
    const { onclose, user } = setup({ enter: false })

    await user.keyboard('{Escape}')

    expect(onclose).toHaveBeenCalledWith(true)
  })
  it('moves through the actions with the arrows, Home, and End', async () => {
    const { user } = setup({ enter: true })

    await user.keyboard('{ArrowDown}')
    expect(action('Insert column left')).toHaveFocus()
    await user.keyboard('{ArrowUp}{ArrowUp}')
    expect(action('Delete column')).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(action('Edit name and type…')).toHaveFocus()
    await user.keyboard('{End}')
    expect(action('Delete column')).toHaveFocus()
    await user.keyboard('{Home}')
    expect(action('Edit name and type…')).toHaveFocus()
  })
  it('skips a move the column cannot make', async () => {
    const { onaction, user } = setup({ enter: true, canMoveLeft: false })

    expect(action(/^Move left/)).toBeDisabled()
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}')
    expect(action(/^Move right/)).toHaveFocus()
    await user.click(action(/^Move left/))
    expect(onaction).not.toHaveBeenCalled()
  })
  it('reports each chosen action', async () => {
    const { onaction, user } = setup({ hasWidth: true, anyWidth: true })

    for (const [name, expected] of [
      ['Edit name and type…', 'edit'],
      ['Insert column left', 'insert-left'],
      ['Insert column right', 'insert-right'],
      [/^Move left/, 'move-left'],
      [/^Move right/, 'move-right'],
      ['Reset width', 'reset-width'],
      ['Reset all widths', 'reset-all-widths'],
      ['Delete column', 'delete'],
    ] as const) {
      await user.click(action(name))
      expect(onaction).toHaveBeenLastCalledWith(expected)
    }
  })
  it('runs the focused action on Enter', async () => {
    const { onaction, user } = setup({ enter: true })

    await user.keyboard('{ArrowDown}{Enter}')

    expect(onaction).toHaveBeenCalledWith('insert-left')
  })
  it('asks to close and return focus on Escape', async () => {
    const { onclose, user } = setup({ enter: true })

    await user.keyboard('{Escape}')

    expect(onclose).toHaveBeenCalledWith(true)
  })
  it('closes on Tab and lets it move on from the header', async () => {
    const { onclose, user } = setup({ enter: true })

    await user.tab()

    expect(onclose).toHaveBeenCalledWith(false)
    expect(after).toHaveFocus()
  })
  it('closes on a press outside, but not on its header or itself', async () => {
    const { onclose } = setup()
    const press = (target: Element) =>
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))

    press(header)
    press(action('Delete column'))
    expect(onclose).not.toHaveBeenCalled()

    press(after)
    expect(onclose).toHaveBeenCalledWith(false)
  })
  it('closes when focus leaves for another control', async () => {
    const { onclose } = setup({ enter: true })

    after.focus()

    expect(onclose).toHaveBeenCalledWith(false)
  })
})
