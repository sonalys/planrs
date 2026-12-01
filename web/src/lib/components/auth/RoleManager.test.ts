import { render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import RoleManager from './RoleManager.svelte'
import type { RoleSummary } from '@/lib/models/types'

/*
 * Requirements: the settings members tab lists the roles with their level and
 * how many members hold each, and lets an administrator create a role, change
 * a role's level, and delete a role, saying why a built-in role or a role in
 * use cannot be deleted.
 */

const roles: RoleSummary[] = [
  { name: 'reviewers', is_admin: false, builtin: false },
  { name: 'member', is_admin: false, builtin: true },
  { name: 'editors', is_admin: true, builtin: false },
  { name: 'admin', is_admin: true, builtin: true },
  { name: 'guests', is_admin: false, builtin: false },
]

function setup(overrides: Record<string, unknown> = {}) {
  const callbacks = {
    onCreate: vi.fn(async () => true),
    onSetLevel: vi.fn(),
    onDelete: vi.fn(),
  }
  render(RoleManager, {
    roles,
    memberCounts: new Map([
      ['admin', 1],
      ['member', 3],
      ['editors', 2],
      ['reviewers', 1],
    ]),
    invitedRoles: new Set(['guests']),
    online: true,
    busy: null,
    error: '',
    notice: '',
    ...callbacks,
    ...overrides,
  })
  return callbacks
}

function roleRow(name: string): HTMLElement {
  const row = screen
    .getAllByRole('listitem')
    .find((item) => within(item).queryByText(name, { selector: 'strong' }))
  if (!row) throw new Error(`No row for ${name}`)
  return row
}

function deleteButton(name: string): HTMLElement {
  return screen.getByRole('button', { name: `Delete the ${name} role` })
}

describe('RoleManager', () => {
  // FR-MEMBER-011
  it('lists the roles with their level and how many members hold each', () => {
    setup({ invitedRoles: new Set(), roles: roles.slice(0, 4) })

    const names = screen
      .getAllByRole('listitem')
      .map((item) => item.querySelector('strong')?.textContent)
    expect(names).toEqual(['admin', 'member', 'editors', 'reviewers'])
    expect(within(roleRow('admin')).getByText('Admin')).toBeVisible()
    expect(within(roleRow('admin')).getByText('1 member')).toBeVisible()
    expect(within(roleRow('member')).getByText('Member')).toBeVisible()
    expect(within(roleRow('member')).getByText('3 members')).toBeVisible()
    expect(within(roleRow('member')).getByText('Built in')).toBeVisible()
    expect(within(roleRow('editors')).getByText('2 members')).toBeVisible()
    expect(
      within(roleRow('editors')).getByRole('button', { name: 'Admin' }),
    ).toHaveAttribute('aria-pressed', 'true')
    expect(
      within(roleRow('reviewers')).getByRole('button', { name: 'Member' }),
    ).toHaveAttribute('aria-pressed', 'true')
  })

  // FR-MEMBER-009, FR-MEMBER-011
  it('switches the level of a role that is not built in', async () => {
    const user = userEvent.setup()
    const { onSetLevel } = setup()

    expect(
      within(roleRow('admin')).queryByRole('group'),
    ).toBeNull()
    expect(
      within(roleRow('member')).queryByRole('group'),
    ).toBeNull()
    await user.click(
      within(
        screen.getByRole('group', { name: 'Level of the reviewers role' }),
      ).getByRole('button', { name: 'Admin' }),
    )
    expect(onSetLevel).toHaveBeenCalledWith(roles[0], true)
    await user.click(
      within(
        screen.getByRole('group', { name: 'Level of the editors role' }),
      ).getByRole('button', { name: 'Member' }),
    )
    expect(onSetLevel).toHaveBeenCalledWith(roles[2], false)
  })

  // FR-MEMBER-010, FR-MEMBER-011
  it('says why a built-in role or a role in use cannot be deleted', () => {
    setup()

    for (const name of ['admin', 'member']) {
      expect(deleteButton(name)).toBeDisabled()
      expect(deleteButton(name)).toHaveAccessibleDescription(
        'Built-in roles cannot be deleted.',
      )
    }
    expect(deleteButton('editors')).toBeDisabled()
    expect(deleteButton('editors')).toHaveAccessibleDescription(
      'Held by 2 members; move them to another role first.',
    )
    expect(within(roleRow('reviewers')).getByText(
      'Held by 1 member; move them to another role first.',
    )).toBeVisible()
    expect(deleteButton('guests')).toBeDisabled()
    expect(deleteButton('guests')).toHaveAccessibleDescription(
      'An active invitation offers this role; cancel it first.',
    )
  })

  // FR-MEMBER-010
  it('deletes a role nobody holds', async () => {
    const user = userEvent.setup()
    const { onDelete } = setup({ invitedRoles: new Set() })

    expect(deleteButton('guests')).toBeEnabled()
    await user.click(deleteButton('guests'))
    expect(onDelete).toHaveBeenCalledWith(roles[4])
  })

  // FR-MEMBER-008
  it('creates a role at the chosen level and clears the form', async () => {
    const user = userEvent.setup()
    const { onCreate } = setup()

    await user.type(screen.getByLabelText('New role'), 'auditors')
    await user.click(screen.getByLabelText('Administers the workspace'))
    await user.click(screen.getByRole('button', { name: 'Create role' }))
    expect(onCreate).toHaveBeenCalledWith('auditors', true)
    expect(screen.getByLabelText('New role')).toHaveValue('')
    expect(screen.getByLabelText('Administers the workspace')).not.toBeChecked()
  })

  // FR-MEMBER-008
  it('keeps the form when the role is refused and shows the reason', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn(async () => false)
    setup({ onCreate, error: 'Role already exists' })

    await user.type(screen.getByLabelText('New role'), 'editors')
    await user.click(screen.getByRole('button', { name: 'Create role' }))
    expect(screen.getByLabelText('New role')).toHaveValue('editors')
    expect(screen.getByRole('alert')).toHaveTextContent('Role already exists')
    expect(onCreate).toHaveBeenCalledWith('editors', false)
  })

  // FR-MEMBER-011
  it('disables every role action offline or while a request runs', () => {
    setup({ online: false, invitedRoles: new Set() })

    expect(screen.getByText('Changing roles needs a connection.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Create role' })).toBeDisabled()
    expect(deleteButton('guests')).toBeDisabled()
    for (const button of within(
      screen.getByRole('group', { name: 'Level of the guests role' }),
    ).getAllByRole('button')) {
      expect(button).toBeDisabled()
    }
  })

  // FR-MEMBER-011
  it('names the request in flight', () => {
    setup({
      busy: { kind: 'delete', name: 'guests' },
      invitedRoles: new Set(),
    })

    expect(deleteButton('guests')).toHaveTextContent('Deleting…')
    expect(deleteButton('guests')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Create role' })).toBeDisabled()
  })
})
