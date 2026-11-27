import { fireEvent, render, screen } from '@testing-library/svelte'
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
  it('renders the public option and every member', () => {
    setup({ relations: { [bob]: 'editor' } })

    expect(
      screen.getByRole('combobox', { name: 'Public access' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'Access for alice' }),
    ).toBeInTheDocument()
    const bobSelect = screen.getByRole('combobox', {
      name: 'Access for bob',
    })
    expect(bobSelect).toHaveValue('editor')
  })

  it('lists members even when no direct relation exists yet', () => {
    setup({ relations: {} })

    expect(screen.getByText('alice')).toBeInTheDocument()
    expect(screen.getByText('bob')).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'Access for bob' }),
    ).toHaveValue('')
    expect(screen.queryByText('No members loaded.')).toBeNull()
  })

  it('keeps members visible while refreshing', () => {
    setup({ loading: true })

    expect(screen.getByText('Loading members…')).toBeInTheDocument()
    expect(screen.getByText('alice')).toBeInTheDocument()
    expect(screen.getByText('bob')).toBeInTheDocument()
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

  it('saves, closes, and reports access changes', async () => {
    const { onPublicChange, onUserChange, onClose, onSave } = setup({
      dirty: true,
    })

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'Public access' }),
      { target: { value: 'viewer' } },
    )
    expect(onPublicChange).toHaveBeenCalledWith('viewer')

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'Access for bob' }),
      { target: { value: 'editor' } },
    )
    expect(onUserChange).toHaveBeenCalledWith(bob, 'editor')

    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(onSave).toHaveBeenCalled()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Close share dialog' }),
    )
    expect(onClose).toHaveBeenCalled()
  })
})
