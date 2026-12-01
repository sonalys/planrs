import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ShareOptions from './ShareOptions.svelte'
import { userId } from '@/lib/models/ids'

/*
 * Requirements: each direct grant can be set to Remove access (fall back to
 * inherited folder or parent access), Can view (read-only), or Can edit (read
 * and write). Folder grants inherit to descendant folders and to pages with
 * that folder property. A direct grant on a page takes precedence over
 * inherited access, so it can reduce or raise the effective role. New pages in
 * a folder and new subfolders inherit those folder relations. Checklist
 * documents carry a `parent` document id and inherit the parent page.
 */

const alice = userId('0190a000-0000-7000-8000-000000000301')
const bob = userId('0190a000-0000-7000-8000-000000000302')
const carol = userId('0190a000-0000-7000-8000-000000000303')

const users = [
  { id: alice, username: 'alice', role: 'admin' },
  { id: bob, username: 'bob', role: 'member' },
  { id: carol, username: 'carol', role: 'member' },
]

function setup(overrides: Record<string, unknown> = {}) {
  const onPublicChange = vi.fn()
  const onRoleChange = vi.fn()
  const onUserChange = vi.fn()
  const onOpenUser = vi.fn()
  render(ShareOptions, {
    publicRelation: '',
    users,
    relations: {},
    currentUserId: alice,
    saving: false,
    loading: false,
    error: '',
    onPublicChange,
    onRoleChange,
    onUserChange,
    onOpenUser,
    ...overrides,
  })
  return { onPublicChange, onRoleChange, onUserChange, onOpenUser }
}

describe('ShareOptions', () => {
  it('chooses the general access role while members load', async () => {
    const { onPublicChange } = setup({
      loading: true,
      error: 'Could not load members.',
    })

    expect(screen.getByText('Loading members…')).toBeInTheDocument()
    expect(screen.getByText('Could not load members.')).toBeInTheDocument()
    const publicSelect = screen.getByRole('combobox', {
      name: 'General access',
    })
    expect(within(publicSelect).getAllByRole('option')).toHaveLength(2)
    expect(publicSelect).toHaveValue('')

    await fireEvent.change(publicSelect, { target: { value: 'viewer' } })
    expect(onPublicChange).toHaveBeenCalledWith('viewer')
  })

  // FR-SHARE-039
  it('offers read-only public links and shows a legacy editor grant as viewer', () => {
    setup({ publicRelation: 'editor' })

    const publicSelect = screen.getByRole('combobox', {
      name: 'General access',
    })
    expect(within(publicSelect).getAllByRole('option')).toHaveLength(2)
    expect(
      within(publicSelect).queryByRole('option', {
        name: 'Anyone with link can edit',
      }),
    ).toBeNull()
    expect(publicSelect).toHaveValue('viewer')
    expect(
      screen.getByText(
        'Anyone with the link can read; public links are read-only',
      ),
    ).toBeInTheDocument()
  })

  it('shows only roles with access and keeps role grants out of the people list', async () => {
    const { onRoleChange } = setup({
      relations: { 'role:member': 'viewer', 'role:admin': 'editor' },
    })

    expect(screen.getByText('Role access')).toBeInTheDocument()
    expect(screen.getByText('Admins')).toBeInTheDocument()
    expect(screen.getByText('Members')).toBeInTheDocument()
    expect(screen.queryByText('Full access')).toBeNull()
    expect(screen.queryByText('role:member')).toBeNull()
    expect(screen.queryByText('role:admin')).toBeNull()

    const adminSelect = screen.getByRole('combobox', {
      name: 'Access for admin',
    })
    expect(adminSelect).toHaveValue('editor')

    const memberSelect = screen.getByRole('combobox', {
      name: 'Access for member',
    })
    expect(memberSelect).toHaveValue('viewer')
    await fireEvent.change(memberSelect, { target: { value: 'editor' } })
    expect(onRoleChange).toHaveBeenCalledWith('member', 'editor')

    await fireEvent.change(adminSelect, { target: { value: '' } })
    expect(onRoleChange).toHaveBeenCalledWith('admin', '')

    await fireEvent.change(memberSelect, { target: { value: '' } })
    expect(onRoleChange).toHaveBeenCalledWith('member', '')
  })

  it('adds a role by selecting it and choosing access', async () => {
    const { onRoleChange } = setup({
      roles: ['admin', 'member', 'guest'],
      relations: {},
    })

    expect(screen.getByText('No roles have direct access yet. Add one below.')).toBeInTheDocument()
    expect(
      screen.queryByRole('combobox', { name: 'Access for guest' }),
    ).toBeNull()

    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Access for new role' }),
      'editor',
    )
    await userEvent.click(screen.getByRole('button', { name: 'Add role' }))
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Add role' }),
      'guest',
    )
    await userEvent.click(await screen.findByRole('option', { name: /Guest/ }))
    expect(onRoleChange).toHaveBeenCalledWith('guest', 'editor')
  })

  it('shows only the people with direct grants for the object', () => {
    setup({
      publicRelation: 'viewer',
      relations: { [bob]: 'editor', [carol]: 'viewer' },
    })

    expect(
      screen.getByText('People with direct access'),
    ).toBeInTheDocument()
    expect(screen.getByText('bob')).toBeInTheDocument()
    expect(screen.getByText('carol')).toBeInTheDocument()
    expect(screen.queryByText('alice')).toBeNull()
    expect(
      screen.getByRole('combobox', { name: 'Role for bob' }),
    ).toHaveValue('editor')
    expect(
      screen.getByRole('combobox', { name: 'Role for carol' }),
    ).toHaveValue('viewer')
  })

  it('changes or removes a direct grant', async () => {
    const { onUserChange, onOpenUser } = setup({
      relations: { [bob]: 'editor' },
    })

    const bobSelect = screen.getByRole('combobox', { name: 'Role for bob' })
    await fireEvent.change(bobSelect, { target: { value: 'viewer' } })
    expect(onUserChange).toHaveBeenCalledWith(bob, 'viewer')

    await fireEvent.change(bobSelect, { target: { value: '' } })
    expect(onUserChange).toHaveBeenCalledWith(bob, '')

    await userEvent.click(screen.getByRole('button', { name: 'bob' }))
    expect(onOpenUser).toHaveBeenCalledWith(bob)
  })

  it('searches users and adds them with the chosen role', async () => {
    const { onUserChange } = setup({
      relations: { [bob]: 'editor' },
    })

    expect(screen.queryByText('carol')).toBeNull()
    expect(screen.queryByText('bob')).not.toBeNull()

    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Role for new people' }),
      'editor',
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Search people' }),
    )
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search people' }),
      'car',
    )

    const result = await screen.findByRole('option', { name: /carol/ })
    expect(within(result).getByText('carol')).toBeInTheDocument()

    await userEvent.click(result)
    expect(onUserChange).toHaveBeenCalledWith(carol, 'editor')
  })

  it('explains when a search has no matches', async () => {
    setup({ relations: { [bob]: 'viewer' } })

    await userEvent.click(
      screen.getByRole('button', { name: 'Search people' }),
    )
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search people' }),
      'zed',
    )

    expect(await screen.findByText('No matching people.')).toBeInTheDocument()
  })

  // FR-PROFILE-060
  it('names people by their full name and still finds them by username', async () => {
    const named = [
      { id: alice, username: 'alice', role: 'admin' },
      {
        id: bob,
        username: 'bob',
        role: 'member',
        first_name: 'Robert',
        last_name: 'Zane',
      },
      {
        id: carol,
        username: 'carol',
        role: 'member',
        first_name: 'Carol',
        last_name: 'Ames',
      },
    ]
    const { onUserChange } = setup({
      users: named,
      relations: { [bob]: 'editor' },
    })

    expect(
      screen.getByRole('button', { name: 'Robert Zane' }),
    ).toBeInTheDocument()
    expect(screen.getByText('@bob · member')).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'Role for Robert Zane' }),
    ).toHaveValue('editor')

    await userEvent.click(
      screen.getByRole('button', { name: 'Search people' }),
    )
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search people' }),
      'carol',
    )
    const result = await screen.findByRole('option', { name: /Carol Ames/ })
    expect(within(result).getByText('@carol · member')).toBeInTheDocument()
    await userEvent.click(result)
    expect(onUserChange).toHaveBeenCalledWith(carol, 'viewer')
  })

  it('keeps an unknown grant subject visible so it can be revoked', () => {
    setup({
      relations: {
        '0190a000-0000-7000-8000-000000000399': 'viewer',
      },
    })

    expect(screen.getByText('Unknown user 0190a000')).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', {
        name: 'Role for Unknown user 0190a000',
      }),
    ).toHaveValue('viewer')
  })
})
