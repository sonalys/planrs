import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ShareOptions from './ShareOptions.svelte'
import { userId } from './ids'

const alice = userId('0190a000-0000-7000-8000-000000000301')
const bob = userId('0190a000-0000-7000-8000-000000000302')

const users = [
  { id: alice, username: 'alice', role: 'admin' },
  { id: bob, username: 'bob', role: 'member' },
]

function setup(overrides: Record<string, unknown> = {}) {
  const onPublicChange = vi.fn()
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
    onUserChange,
    onOpenUser,
    ...overrides,
  })
  return { onPublicChange, onUserChange, onOpenUser }
}

describe('ShareOptions', () => {
  it('keeps the public option visible while members are loading', () => {
    setup({ loading: true, error: 'Could not load members.' })

    expect(screen.getByText('Loading members…')).toBeInTheDocument()
    expect(screen.getByText('Could not load members.')).toBeInTheDocument()
    const publicSelect = screen.getByRole('combobox', {
      name: 'Public access',
    })
    expect(within(publicSelect).getAllByRole('option')).toHaveLength(4)
  })

  it('renders user access options and edits them', async () => {
    const { onPublicChange, onUserChange, onOpenUser } = setup({
      publicRelation: 'viewer',
      relations: { [bob]: 'editor' },
    })

    const publicSelect = screen.getByRole('combobox', {
      name: 'Public access',
    })
    expect(publicSelect).toHaveValue('viewer')
    await fireEvent.change(publicSelect, { target: { value: 'blocked' } })
    expect(onPublicChange).toHaveBeenCalledWith('blocked')

    expect(screen.getByText('alice')).toBeInTheDocument()
    expect(screen.getByText('admin · you')).toBeInTheDocument()

    const bobSelect = screen.getByRole('combobox', {
      name: 'Access for bob',
    })
    expect(bobSelect).toHaveValue('editor')
    await fireEvent.change(bobSelect, { target: { value: 'viewer' } })
    expect(onUserChange).toHaveBeenCalledWith(bob, 'viewer')

    await userEvent.click(screen.getByRole('button', { name: 'bob' }))
    expect(onOpenUser).toHaveBeenCalledWith(bob)
  })

  it('still renders member rows while a refresh is loading', () => {
    setup({ loading: true })

    expect(screen.getByRole('combobox', { name: 'Access for alice' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Access for bob' })).toBeInTheDocument()
  })
})
