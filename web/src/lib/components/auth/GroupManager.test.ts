import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import GroupManager from './GroupManager.svelte'
import type { GroupSummary } from '@/lib/models/types'

const admin: GroupSummary = { name: 'admin', builtin: true }
const member: GroupSummary = { name: 'member', builtin: true }
const engineering: GroupSummary = { name: 'engineering', builtin: false }
const design: GroupSummary = { name: 'design', builtin: false }

function setup(overrides: Record<string, unknown> = {}) {
  const callbacks = {
    onCreate: vi.fn<(name: string) => Promise<boolean>>(async () => true),
    onDelete: vi.fn<(group: GroupSummary) => void>(),
  }
  render(GroupManager, {
    groups: [admin, member, engineering, design],
    memberCounts: new Map([
      ['admin', 1],
      ['member', 2],
      ['engineering', 1],
    ]),
    invitedGroups: new Set<string>(),
    online: true,
    busy: null,
    error: '',
    notice: '',
    ...callbacks,
    ...overrides,
  })
  return callbacks
}

describe('GroupManager', () => {
  // FR-MEMBER-011
  it('lists groups cleanly without repeated built-in chips and shows built-in delete blocker as a tooltip', async () => {
    const user = userEvent.setup()
    const { onDelete } = setup()

    expect(screen.getByRole('heading', { name: /Groups/ })).toHaveTextContent(
      '4',
    )
    const list = screen.getByRole('list', { name: 'Groups' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(4)

    // Built-in rows keep "Built in" and user counts, without redundant ADMIN/MEMBER chips.
    const adminRow = rows[0]
    expect(within(adminRow).getByText('admin')).toBeVisible()
    expect(within(adminRow).getByText('Built in')).toBeVisible()
    expect(within(adminRow).getByText('1 user')).toBeVisible()
    expect(adminRow.querySelectorAll('.chip')).toHaveLength(0)

    const memberRow = rows[1]
    expect(within(memberRow).getByText('member')).toBeVisible()
    expect(within(memberRow).getByText('Built in')).toBeVisible()
    expect(within(memberRow).getByText('2 users')).toBeVisible()
    expect(memberRow.querySelectorAll('.chip')).toHaveLength(0)

    // No inline "Built-in groups cannot be deleted." prose; it lives in a tooltip on Delete.
    const adminDelete = screen.getByRole('button', {
      name: 'Delete the admin group',
    })
    expect(adminDelete).toBeEnabled()
    expect(adminDelete).toHaveAttribute('aria-disabled', 'true')
    expect(adminDelete).toHaveAccessibleDescription(
      'Built-in groups cannot be deleted.',
    )
    const tipId = adminDelete.getAttribute('aria-describedby')
    if (!tipId) throw new Error('missing aria-describedby on admin delete')
    expect(adminDelete).toHaveAttribute('interestfor', tipId)
    const tip = document.getElementById(tipId) as HTMLElement
    expect(tip).toHaveAttribute('role', 'tooltip')
    expect(tip).toHaveAttribute('popover', 'hint')
    expect(tip).not.toBeVisible()

    // Hovering opens the tooltip; Escape dismisses it (WCAG 1.4.13).
    await fireEvent.mouseEnter(adminDelete)
    expect(tip).toBeVisible()
    expect(tip).toHaveAttribute('data-open', 'true')
    expect(tip).toHaveTextContent('Built-in groups cannot be deleted.')

    await user.keyboard('{Escape}')
    expect(tip).not.toBeVisible()
    expect(tip).not.toHaveAttribute('data-open')

    // Keyboard focus also opens the tooltip; clicking a blocked Delete does nothing.
    adminDelete.focus()
    expect(tip).toBeVisible()
    expect(tip).toHaveAttribute('data-open', 'true')
    await user.click(adminDelete)
    expect(onDelete).not.toHaveBeenCalled()
  })

  // FR-MEMBER-010, FR-MEMBER-011
  it('blocks deletion of custom groups held by members or active invitations via tooltip and deletes unused ones', async () => {
    const user = userEvent.setup()
    const { onDelete } = setup({
      invitedGroups: new Set(['design']),
      groups: [admin, member, engineering, design, { name: 'unused', builtin: false }],
    })

    const engDelete = screen.getByRole('button', {
      name: 'Delete the engineering group',
    })
    expect(engDelete).toHaveAttribute('aria-disabled', 'true')
    expect(engDelete).toHaveAccessibleDescription(
      'Held by 1 user; remove them from this group first.',
    )
    await user.click(engDelete)
    expect(onDelete).not.toHaveBeenCalled()

    const designDelete = screen.getByRole('button', {
      name: 'Delete the design group',
    })
    expect(designDelete).toHaveAttribute('aria-disabled', 'true')
    expect(designDelete).toHaveAccessibleDescription(
      'An active invitation includes this group; cancel it first.',
    )

    const unusedDelete = screen.getByRole('button', {
      name: 'Delete the unused group',
    })
    expect(unusedDelete).not.toHaveAttribute('aria-disabled')
    await user.click(unusedDelete)
    expect(onDelete).toHaveBeenCalledWith({ name: 'unused', builtin: false })
  })

  // FR-MEMBER-008
  it('creates a group from the inline input and button without an admin checkbox', async () => {
    const user = userEvent.setup()
    const { onCreate } = setup()

    expect(
      screen.queryByRole('checkbox', { name: /administers/i }),
    ).toBeNull()
    const input = screen.getByLabelText('New group')
    const button = screen.getByRole('button', { name: 'Create group' })
    expect(input.parentElement).toBe(button.parentElement)

    await user.type(input, 'qa_team')
    await user.click(button)
    expect(onCreate).toHaveBeenCalledWith('qa_team')
    expect(input).toHaveValue('')
  })

  // FR-MEMBER-011
  it('consumes Escape only while a delete tooltip is open so Settings stays open', async () => {
    setup()
    const adminDelete = screen.getByRole('button', {
      name: 'Delete the admin group',
    })
    const tipId = adminDelete.getAttribute('aria-describedby')
    if (!tipId) throw new Error('expected aria-describedby on built-in delete')
    const tip = document.getElementById(tipId)
    expect(tip).not.toBeNull()

    const bubbleSpy = vi.fn()
    window.addEventListener('keydown', bubbleSpy)
    try {
      adminDelete.focus()
      expect(tip).toBeVisible()

      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }),
      )
      expect(tip).not.toBeVisible()
      expect(bubbleSpy).not.toHaveBeenCalled()

      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }),
      )
      expect(bubbleSpy).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', bubbleSpy)
    }
  })

  // FR-MEMBER-008
  it('keeps the input draft when creation is refused', async () => {
    const user = userEvent.setup()
    setup({ onCreate: vi.fn(async () => false) })

    const input = screen.getByLabelText('New group')
    await user.type(input, 'engineering')
    await user.click(screen.getByRole('button', { name: 'Create group' }))
    expect(input).toHaveValue('engineering')
  })
})
