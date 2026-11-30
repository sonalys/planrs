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
  // `anchor` is also the name of a mount option, so the props are named as
  // props.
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
  screen.getAllByRole('menuitem').map((item) => item.textContent?.trim().replace(/\s+/g, ' '))
const action = (name: string | RegExp) => screen.getByRole('menuitem', { name })

describe('TableColumnMenu', () => {
  // FR-TABLE-049
  it('lists the column actions under the column name', () => {
    setup()

    expect(screen.getByRole('menu', { name: 'Column Status' })).toBeInTheDocument()
    expect(names()).toEqual([
      'Edit name and type…',
      'Insert column left',
      'Insert column right',
      'Move left Alt ←',
      'Move right Alt →',
      'Delete column',
    ])
  })

  // FR-TABLE-049
  it('offers the width actions only while there are widths', () => {
    setup({ hasWidth: true, anyWidth: true })
    expect(names()).toContain('Reset width')
    expect(names()).toContain('Reset all widths')
  })

  // FR-TABLE-049
  it('offers only the table-wide reset when this column has no width', () => {
    setup({ hasWidth: false, anyWidth: true })
    expect(names()).not.toContain('Reset width')
    expect(names()).toContain('Reset all widths')
  })

  // FR-TABLE-050
  it('focuses the first action when opened from the keyboard', () => {
    setup({ enter: true })
    expect(action('Edit name and type…')).toHaveFocus()
  })

  // FR-TABLE-050
  it('takes focus itself when opened with a pointer, and Down enters it', async () => {
    header.focus()
    const { user } = setup({ enter: false })
    expect(screen.getByRole('menu')).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    expect(action('Edit name and type…')).toHaveFocus()
  })

  // FR-TABLE-052
  it('asks to close on Escape before any action has focus', async () => {
    const { onclose, user } = setup({ enter: false })

    await user.keyboard('{Escape}')

    expect(onclose).toHaveBeenCalledWith(true)
  })

  // FR-TABLE-050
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

  // FR-TABLE-051
  it('skips a move the column cannot make', async () => {
    const { onaction, user } = setup({ enter: true, canMoveLeft: false })

    expect(action(/^Move left/)).toBeDisabled()
    // Insert left, insert right, then straight to Move right.
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}')
    expect(action(/^Move right/)).toHaveFocus()
    await user.click(action(/^Move left/))
    expect(onaction).not.toHaveBeenCalled()
  })

  // FR-TABLE-051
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

  // FR-TABLE-051
  it('runs the focused action on Enter', async () => {
    const { onaction, user } = setup({ enter: true })

    await user.keyboard('{ArrowDown}{Enter}')

    expect(onaction).toHaveBeenCalledWith('insert-left')
  })

  // FR-TABLE-052
  it('asks to close and return focus on Escape', async () => {
    const { onclose, user } = setup({ enter: true })

    await user.keyboard('{Escape}')

    expect(onclose).toHaveBeenCalledWith(true)
  })

  // FR-TABLE-052
  it('closes on Tab and lets it move on from the header', async () => {
    const { onclose, user } = setup({ enter: true })

    await user.tab()

    expect(onclose).toHaveBeenCalledWith(false)
    // Tab continued from the header, not from the menu's place in the page.
    expect(after).toHaveFocus()
  })

  // FR-TABLE-052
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

  // FR-TABLE-052
  it('closes when focus leaves for another control', async () => {
    const { onclose } = setup({ enter: true })

    after.focus()

    expect(onclose).toHaveBeenCalledWith(false)
  })
})
