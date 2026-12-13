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
  UserCommentEntry,
  UserMentionEntry,
} from '@/lib/models/types'
import type { AccountControls } from '@/lib/models/workspace/users'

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
    groups: ['admin'],
    online: true,
    onSaveUsername: vi.fn(async () => null),
    onSavePassword: vi.fn(async () => null),
    ...overrides,
  }
}

function tagged(document: DocumentSummary): UserMentionEntry {
  return { document, mentioned_at: '2026-11-03T10:00:00Z' }
}

function commented(document: DocumentSummary): UserCommentEntry {
  return { document, commented_at: '2026-12-03T10:00:00Z' }
}

/** None of a list, as every list of a profile answers it. */
async function none<T>(): Promise<Page<T>> {
  return { items: [], next_cursor: null }
}

function setup(overrides: Partial<ComponentProps<typeof UserProfile>> = {}) {
  const roadmap = page('01', 'Roadmap')
  const notes = page('02', 'Notes')
  const standup = page('03', 'Standup')
  const retro = page('04', 'Retro')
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
    userMentions: vi.fn(
      async (): Promise<Page<UserMentionEntry>> => ({
        items: [tagged(standup)],
        next_cursor: null,
      }),
    ),
    userComments: vi.fn(
      async (): Promise<Page<UserCommentEntry>> => ({
        items: [commented(retro)],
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
  return { ...view, workspace, onOpenDocument, roadmap, notes, standup, retro }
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
        userActivity: vi.fn(none<UserActivityEntry>),
        userDocuments,
        userMentions: vi.fn(none<UserMentionEntry>),
        userComments: vi.fn(none<UserCommentEntry>),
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

  // FR-PROFILE-005, FR-PROFILE-002
  it('lists the pages that tag the member, with when, and opens one', async () => {
    const user = userEvent.setup()
    const { onOpenDocument, standup, workspace } = setup()

    const mentions = screen.getByRole('region', { name: 'Tagged in' })
    const entry = await within(mentions).findByRole('button', { name: /Standup/ })
    expect(workspace.userMentions).toHaveBeenCalledWith(alice, null, 20)
    expect(within(entry).getByText('Tagged')).toBeVisible()
    expect(entry.querySelector('time')).toHaveAttribute(
      'datetime',
      '2026-11-03T10:00:00Z',
    )
    expect(within(mentions).getByRole('list')).toBeVisible()

    await user.click(entry)
    expect(onOpenDocument).toHaveBeenCalledWith(standup.id)
  })

  // FR-PROFILE-003, FR-PROFILE-005
  it('appends the next pages that tag the member when asked for more', async () => {
    const user = userEvent.setup()
    const userMentions = vi
      .fn<() => Promise<Page<UserMentionEntry>>>()
      .mockResolvedValueOnce({
        items: [tagged(page('21', 'Newer'))],
        next_cursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        items: [tagged(page('22', 'Older'))],
        next_cursor: null,
      })
    setup({
      workspace: {
        userActivity: vi.fn(none<UserActivityEntry>),
        userDocuments: vi.fn(none<DocumentSummary>),
        userMentions,
        userComments: vi.fn(none<UserCommentEntry>),
      },
    })

    await user.click(
      await screen.findByRole('button', { name: 'Load more tagged pages' }),
    )

    expect(await screen.findByText('Older')).toBeVisible()
    expect(screen.getByText('Newer')).toBeVisible()
    expect(userMentions).toHaveBeenLastCalledWith(alice, 'cursor-2', 20)
  })

  // FR-PROFILE-006
  it('says no page tags the member, and offers a retry when the list fails', async () => {
    const user = userEvent.setup()
    const userMentions = vi
      .fn<() => Promise<Page<UserMentionEntry>>>()
      .mockRejectedValueOnce(new Error('Could not load.'))
      .mockResolvedValueOnce({ items: [], next_cursor: null })
    setup({
      workspace: {
        userActivity: vi.fn(none<UserActivityEntry>),
        userDocuments: vi.fn(none<DocumentSummary>),
        userMentions,
        userComments: vi.fn(none<UserCommentEntry>),
      },
    })
    const mentions = screen.getByRole('region', { name: 'Tagged in' })

    expect(await within(mentions).findByRole('alert')).toHaveTextContent(
      'Could not load.',
    )
    await user.click(
      within(mentions).getByRole('button', {
        name: 'Retry loading tagged pages',
      }),
    )
    expect(
      await within(mentions).findByText('No pages you can read tag this member.'),
    ).toBeVisible()
  })

  // FR-PROFILE-007, FR-PROFILE-002
  it('lists the pages where the member commented, with when, and opens one', async () => {
    const user = userEvent.setup()
    const { onOpenDocument, retro, workspace } = setup()

    const comments = screen.getByRole('region', { name: 'Commented on' })
    const entry = await within(comments).findByRole('button', { name: /Retro/ })
    expect(workspace.userComments).toHaveBeenCalledWith(alice, null, 20)
    expect(within(entry).getByText('Commented')).toBeVisible()
    expect(entry.querySelector('time')).toHaveAttribute(
      'datetime',
      '2026-12-03T10:00:00Z',
    )
    expect(within(comments).getByRole('list')).toBeVisible()

    await user.click(entry)
    expect(onOpenDocument).toHaveBeenCalledWith(retro.id)
  })

  // FR-PROFILE-003, FR-PROFILE-007
  it('appends the next pages where the member commented when asked for more', async () => {
    const user = userEvent.setup()
    const userComments = vi
      .fn<() => Promise<Page<UserCommentEntry>>>()
      .mockResolvedValueOnce({
        items: [commented(page('31', 'Recent thread'))],
        next_cursor: 'cursor-3',
      })
      .mockResolvedValueOnce({
        items: [commented(page('32', 'Earlier thread'))],
        next_cursor: null,
      })
    setup({
      workspace: {
        userActivity: vi.fn(none<UserActivityEntry>),
        userDocuments: vi.fn(none<DocumentSummary>),
        userMentions: vi.fn(none<UserMentionEntry>),
        userComments,
      },
    })

    await user.click(
      await screen.findByRole('button', { name: 'Load more commented pages' }),
    )

    expect(await screen.findByText('Earlier thread')).toBeVisible()
    expect(screen.getByText('Recent thread')).toBeVisible()
    expect(userComments).toHaveBeenLastCalledWith(alice, 'cursor-3', 20)
    expect(
      screen.queryByRole('button', { name: 'Load more commented pages' }),
    ).toBeNull()
  })

  // FR-PROFILE-008
  it('says no page has comments by the member, and offers a retry when the list fails', async () => {
    const user = userEvent.setup()
    const userComments = vi
      .fn<() => Promise<Page<UserCommentEntry>>>()
      .mockRejectedValueOnce(new Error('Could not load comments.'))
      .mockResolvedValueOnce({ items: [], next_cursor: null })
    setup({
      workspace: {
        userActivity: vi.fn(none<UserActivityEntry>),
        userDocuments: vi.fn(none<DocumentSummary>),
        userMentions: vi.fn(none<UserMentionEntry>),
        userComments,
      },
    })
    const comments = screen.getByRole('region', { name: 'Commented on' })

    const alert = await within(comments).findByRole('alert')
    expect(alert).toHaveTextContent('Could not load comments.')
    await user.click(
      within(comments).getByRole('button', {
        name: 'Retry loading commented pages',
      }),
    )
    expect(
      await within(comments).findByText(
        'No pages you can read have comments by this member.',
      ),
    ).toBeVisible()
  })

  // FR-PROFILE-008
  it('shows own-profile empty state when the member has no readable commented pages', async () => {
    setup({
      account: account(),
      workspace: {
        userActivity: vi.fn(none<UserActivityEntry>),
        userDocuments: vi.fn(none<DocumentSummary>),
        userMentions: vi.fn(none<UserMentionEntry>),
        userComments: vi.fn(none<UserCommentEntry>),
      },
    })
    const comments = screen.getByRole('region', { name: 'Commented on' })
    expect(
      await within(comments).findByText(
        'No pages you can read have your comments yet.',
      ),
    ).toBeVisible()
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
  it('shows the username, groups, and change controls on the own profile', async () => {
    setup({ account: account({ groups: ['admin', 'engineering'] }) })
    await screen.findByText('Notes')

    const section = screen.getByRole('region', { name: 'Account' })
    expect(within(section).getByText('alice')).toBeVisible()
    expect(within(section).getByText('Admin')).toBeVisible()
    expect(within(section).getByText('Engineering')).toBeVisible()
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

  // FR-NAV-024: Profile renders the shared top-right Back button when onBack is provided.
  it('renders a Back button when onBack is supplied and omits it otherwise', async () => {
    const user = userEvent.setup()
    const onBack = vi.fn()
    const { unmount } = setup({ onBack, backTitle: 'Back to settings' })
    await screen.findByText('Notes')

    const backButton = screen.getByRole('button', { name: 'Back to settings' })
    expect(backButton).toHaveTextContent('Back')
    expect(backButton).toHaveAttribute('title', 'Back to settings')
    await user.click(backButton)
    expect(onBack).toHaveBeenCalledOnce()
    unmount()

    setup()
    await screen.findByText('Notes')
    expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
  })
})
