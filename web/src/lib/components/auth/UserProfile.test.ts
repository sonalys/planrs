import { render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import UserProfile from './UserProfile.svelte'
import { documentId, userId } from '@/lib/models/ids'
import type {
  DocumentSummary,
  Page,
  UserActivityEntry,
} from '@/lib/models/types'
import type { AccountControls } from '@/lib/models/users'

const alice = userId('0190a000-0000-7000-8000-000000000401')

function page(suffix: string, title: string): DocumentSummary {
  return {
    id: documentId(`0190a000-0000-7000-8000-0000000005${suffix}`),
    created_at: '2026-11-01T10:00:00Z',
    updated_at: '2026-11-02T10:00:00Z',
    deleted_at: null,
    properties: { title },
  }
}

function edited(document: DocumentSummary, count: number): UserActivityEntry {
  return {
    document,
    last_activity_at: '2026-11-02T10:00:00Z',
    activity_count: count,
  }
}

function account(overrides: Partial<AccountControls> = {}): AccountControls {
  return {
    role: 'admin',
    online: true,
    onSaveUsername: vi.fn(async () => null),
    onSavePassword: vi.fn(async () => null),
    ...overrides,
  }
}

function setup(overrides: Partial<ComponentProps<typeof UserProfile>> = {}) {
  const roadmap = page('01', 'Roadmap')
  const notes = page('02', 'Notes')
  const workspace = {
    userActivity: vi.fn(
      async (): Promise<Page<UserActivityEntry>> => ({
        items: [edited(roadmap, 3)],
        next_cursor: null,
      }),
    ),
    userDocuments: vi.fn(
      async (): Promise<Page<DocumentSummary>> => ({
        items: [notes],
        next_cursor: null,
      }),
    ),
  }
  const onOpenDocument = vi.fn()
  const view = render(UserProfile, {
    userId: alice,
    username: 'alice',
    workspace,
    onOpenDocument,
    ...overrides,
  })
  return { ...view, workspace, onOpenDocument, roadmap, notes }
}

describe('UserProfile', () => {
  // FR-PROFILE-001, FR-PROFILE-002
  it('shows the member, both lists, and opens an entry', async () => {
    const user = userEvent.setup()
    const { onOpenDocument, roadmap, workspace } = setup()

    expect(screen.getByRole('heading', { level: 1, name: 'alice' })).toBeVisible()
    const activity = screen.getByRole('region', { name: 'Recent activity' })
    const created = screen.getByRole('region', { name: 'Created' })
    expect(await within(created).findByText('Notes')).toBeVisible()
    expect(workspace.userActivity).toHaveBeenCalledWith(alice, null, 20)
    expect(workspace.userDocuments).toHaveBeenCalledWith(alice, null, 20)

    await user.click(within(activity).getByRole('button', { name: /Roadmap/ }))
    expect(onOpenDocument).toHaveBeenCalledWith(roadmap.id)
  })

  // FR-PROFILE-003
  it('appends the next entries when asked for more', async () => {
    const user = userEvent.setup()
    const first = page('11', 'First')
    const second = page('12', 'Second')
    const userDocuments = vi
      .fn<() => Promise<Page<DocumentSummary>>>()
      .mockResolvedValueOnce({ items: [first], next_cursor: 'cursor-1' })
      .mockResolvedValueOnce({ items: [second], next_cursor: null })
    setup({
      workspace: {
        userActivity: vi.fn(async () => ({ items: [], next_cursor: null })),
        userDocuments,
      },
    })

    await user.click(
      await screen.findByRole('button', { name: 'Load more pages' }),
    )

    expect(await screen.findByText('Second')).toBeVisible()
    expect(screen.getByText('First')).toBeVisible()
    expect(userDocuments).toHaveBeenLastCalledWith(alice, 'cursor-1', 20)
    expect(screen.queryByRole('button', { name: 'Load more pages' })).toBeNull()
  })

  // FR-PROFILE-011
  it('shows no account section on another member profile', async () => {
    setup()
    await screen.findByText('Notes')

    expect(screen.queryByRole('region', { name: 'Account' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Change/ })).toBeNull()
    expect(screen.queryByText('You')).toBeNull()
  })

  // FR-PROFILE-010
  it('shows the username, role, and change controls on the own profile', async () => {
    setup({ account: account({ role: 'admin' }) })
    await screen.findByText('Notes')

    const section = screen.getByRole('region', { name: 'Account' })
    expect(within(section).getByText('alice')).toBeVisible()
    expect(within(section).getByText('Admin')).toBeVisible()
    expect(
      within(section).getByRole('button', { name: 'Change username' }),
    ).toBeEnabled()
    expect(
      within(section).getByRole('button', { name: 'Change password' }),
    ).toBeEnabled()
    expect(screen.getByText('You')).toBeVisible()
  })

  // FR-PROFILE-023
  it('follows a rename in the heading and the account section', async () => {
    const controls = account()
    const { rerender } = setup({ account: controls })
    await screen.findByText('Notes')

    await rerender({ username: 'alice_2', account: controls })

    expect(
      screen.getByRole('heading', { level: 1, name: 'alice_2' }),
    ).toBeVisible()
    const section = screen.getByRole('region', { name: 'Account' })
    expect(within(section).getByText('alice_2')).toBeVisible()
    expect(screen.queryByText('alice')).toBeNull()
  })

  // FR-PROFILE-060, FR-PROFILE-062
  it('shows the full name with the username beside it, and changes the username', async () => {
    const user = userEvent.setup()
    const { container } = setup({
      displayName: 'Alice Liddell',
      account: account(),
    })
    await screen.findByText('Notes')

    expect(
      screen.getByRole('heading', { level: 1, name: 'Alice Liddell' }),
    ).toBeVisible()
    expect(screen.getByText('@alice')).toBeVisible()
    expect(
      container.querySelector('.user-profile-avatar')?.textContent?.trim(),
    ).toBe('A')

    const section = screen.getByRole('region', { name: 'Account' })
    expect(within(section).getByText('alice')).toBeVisible()
    await user.click(
      within(section).getByRole('button', { name: 'Change username' }),
    )
    expect(within(section).getByRole('textbox')).toHaveValue('alice')
  })

  // FR-PROFILE-060
  it('shows no separate username when the member has no full name', async () => {
    setup()
    await screen.findByText('Notes')

    expect(screen.queryByText('@alice')).toBeNull()
  })

  // FR-PROFILE-061
  it('shows the account picture in the avatar', async () => {
    const { container } = setup({
      displayName: 'Alice Liddell',
      avatarUrl: 'https://images.example.test/alice.png',
    })
    await screen.findByText('Notes')

    const picture = container.querySelector('.user-profile-avatar img')
    expect(picture).toHaveAttribute(
      'src',
      'https://images.example.test/alice.png',
    )
  })
})
