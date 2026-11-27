import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ShareOptions from './ShareOptions.svelte'
import { userId } from './ids'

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
    expect(within(publicSelect).getAllByRole('option')).toHaveLength(4)
    expect(publicSelect).toHaveValue('')

    await fireEvent.change(publicSelect, { target: { value: 'editor' } })
    expect(onPublicChange).toHaveBeenCalledWith('editor')
  })

  it('chooses the member role permission and keeps role grants out of the people list', async () => {
    const { onRoleChange } = setup({
      relations: { 'role:member': 'viewer' },
    })

    expect(screen.getByText('Role permissions')).toBeInTheDocument()
    expect(screen.getByText('Admins')).toBeInTheDocument()
    expect(screen.getByText('Full access')).toBeInTheDocument()
    expect(screen.queryByText('role:member')).toBeNull()

    const memberSelect = screen.getByRole('combobox', {
      name: 'Access for members',
    })
    expect(memberSelect).toHaveValue('viewer')
    await fireEvent.change(memberSelect, { target: { value: 'editor' } })
    expect(onRoleChange).toHaveBeenCalledWith('member', 'editor')

    await fireEvent.change(memberSelect, { target: { value: '' } })
    expect(onRoleChange).toHaveBeenCalledWith('member', '')
  })

  it('shows only the people with direct grants for the object', () => {
    setup({
      publicRelation: 'viewer',
      relations: { [bob]: 'editor', [carol]: 'blocked' },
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
    ).toHaveValue('blocked')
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
      'blocked',
    )
    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Search people' }),
      'car',
    )

    const result = await screen.findByRole('button', { name: /carol/ })
    expect(within(result).getByText('carol')).toBeInTheDocument()

    await userEvent.click(result)
    expect(onUserChange).toHaveBeenCalledWith(carol, 'blocked')
  })

  it('explains when a search has no matches', async () => {
    setup({ relations: { [bob]: 'viewer' } })

    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Search people' }),
      'zed',
    )

    expect(await screen.findByText('No matching people.')).toBeInTheDocument()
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
