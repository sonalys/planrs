import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ShareDialog from './ShareDialog.svelte'
import { userId } from './ids'

const alice = userId('0190a000-0000-7000-8000-000000000601')
const bob = userId('0190a000-0000-7000-8000-000000000602')

const users = [
  { id: alice, username: 'alice', role: 'admin' },
  { id: bob, username: 'bob', role: 'member' },
]

function setup(overrides: Record<string, unknown> = {}) {
  const callbacks = {
    onPublicChange: vi.fn(),
    onRoleChange: vi.fn(),
    onUserChange: vi.fn(),
    onOpenUser: vi.fn(),
    onReloadUsers: vi.fn(),
    onClose: vi.fn(),
    onSave: vi.fn(),
  }
  render(ShareDialog, {
    shareTarget: { kind: 'document', id: 'doc-1', label: 'Roadmap' },
    users,
    relations: {},
    currentUserId: alice,
    saving: false,
    dirty: false,
    loading: false,
    error: '',
    membersError: '',
    notice: '',
    ...callbacks,
    ...overrides,
  })
  return callbacks
}

describe('ShareDialog', () => {
  it('shows general access and the people with direct grants', () => {
    setup({ relations: { [bob]: 'editor' } })

    expect(
      screen.getByRole('combobox', { name: 'General access' }),
    ).toBeInTheDocument()
    const bobSelect = screen.getByRole('combobox', {
      name: 'Role for bob',
    })
    expect(bobSelect).toHaveValue('editor')
    expect(screen.getByText('bob')).toBeInTheDocument()
  })

  it('finds members with no direct grant through search', async () => {
    const { onUserChange } = setup({ relations: {} })

    expect(screen.getByText('No one has direct access yet. Search below to add someone.')).toBeInTheDocument()

    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Search people' }),
      'ali',
    )
    const result = await screen.findByRole('button', { name: /alice/ })
    expect(within(result).getByText('alice')).toBeInTheDocument()
    await userEvent.click(result)
    expect(onUserChange).toHaveBeenCalledWith(alice, 'viewer')
  })

  it('keeps the member search available while refreshing', async () => {
    setup({ loading: true })

    expect(screen.getByText('Loading members…')).toBeInTheDocument()
    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Search people' }),
      'bob',
    )
    expect(
      await screen.findByRole('button', { name: /bob/ }),
    ).toBeInTheDocument()
  })

  it('offers a reload instead of rendering an empty member list', async () => {
    const { onReloadUsers } = setup({ users: [] })

    expect(screen.getByText('No members loaded.')).toBeInTheDocument()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Reload members' }),
    )
    expect(onReloadUsers).toHaveBeenCalled()
  })

  it('shows share and member errors separately', () => {
    setup({
      error: 'Could not save sharing changes.',
      membersError: 'Could not load members.',
    })

    expect(
      screen.getByText('Could not save sharing changes.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Could not load members.')).toBeInTheDocument()
  })

  it('toggles the private flag for documents', async () => {
    const onPrivateChange = vi.fn()
    setup({ isPrivate: false, onPrivateChange })

    const checkbox = screen.getByRole('checkbox', { name: 'Private' })
    expect(checkbox).not.toBeChecked()
    await fireEvent.click(checkbox)
    expect(onPrivateChange).toHaveBeenCalledWith(true)
  })

  it('saves, closes, and reports access changes', async () => {
    const { onPublicChange, onUserChange, onClose, onSave } = setup({
      relations: { [bob]: 'editor' },
      dirty: true,
    })

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'General access' }),
      { target: { value: 'viewer' } },
    )
    expect(onPublicChange).toHaveBeenCalledWith('viewer')

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'Role for bob' }),
      { target: { value: 'viewer' } },
    )
    expect(onUserChange).toHaveBeenCalledWith(bob, 'viewer')

    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(onSave).toHaveBeenCalled()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Close share dialog' }),
    )
    expect(onClose).toHaveBeenCalled()
  })
})
