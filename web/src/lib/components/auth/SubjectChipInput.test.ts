import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import SubjectChipInput from './SubjectChipInput.svelte'
import { userId } from '@/lib/models/ids'
import type { GroupSummary, UserDirectoryEntry } from '@/lib/models/types'

const alice = userId('0190a000-0000-7000-8000-000000000701')
const bob = userId('0190a000-0000-7000-8000-000000000702')
const former = userId('0190a000-0000-7000-8000-000000000703')

const USERS: UserDirectoryEntry[] = [
  { id: alice, username: 'alice', first_name: 'Alice', last_name: 'Smith', groups: ['admin'] },
  { id: bob, username: 'bob', groups: ['member', 'engineering'] },
  {
    id: former,
    username: 'former_member',
    groups: [],
    deleted_at: '2026-12-20T10:00:00Z',
  },
]

const GROUPS: GroupSummary[] = [
  { name: 'admin', builtin: true },
  { name: 'member', builtin: true },
  { name: 'engineering', builtin: false },
]

function setup(
  overrides: Partial<{
    selected: string[]
    excludedSubjects: ReadonlySet<string>
    otherBucketLabels: ReadonlyMap<string, string>
    onadd: (subject: string) => void
    onremove: (subject: string) => void
  }> = {},
) {
  const onadd = overrides.onadd ?? vi.fn()
  const onremove = overrides.onremove ?? vi.fn()
  render(SubjectChipInput, {
    label: 'Can edit',
    tone: 'accent',
    users: USERS,
    groups: GROUPS,
    selected: overrides.selected ?? [],
    excludedSubjects: overrides.excludedSubjects ?? new Set<string>(),
    otherBucketLabels: overrides.otherBucketLabels ?? new Map<string, string>(),
    onadd,
    onremove,
  })
  return { onadd, onremove }
}

describe('SubjectChipInput', () => {
  it('renders both group and user chips and fuzzy-filters mixed options', async () => {
    const user = userEvent.setup()
    const { onadd, onremove } = setup({
      selected: ['group:engineering', bob],
      excludedSubjects: new Set([alice]),
      otherBucketLabels: new Map([['group:member', 'Can view']]),
    })

    expect(
      screen.getByRole('button', { name: 'Remove Engineering from Can edit' }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Remove bob from Can edit' }),
    ).toBeVisible()

    const input = screen.getByRole('combobox', { name: 'Can edit' })
    await user.click(input)
    const listbox = screen.getByRole('listbox', { name: 'Can edit options' })
    const options = within(listbox).getAllByRole('option')
    expect(options.map((el) => el.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Admins Everyone in the admin group Built-in group',
      'Members Everyone in the member group From Can view Built-in group',
    ])

    await user.type(input, 'mem')
    const filtered = within(listbox).getAllByRole('option')
    expect(filtered).toHaveLength(1)
    await user.click(filtered[0])
    expect(onadd).toHaveBeenCalledWith('group:member')

    await user.click(
      screen.getByRole('button', { name: 'Remove bob from Can edit' }),
    )
    expect(onremove).toHaveBeenCalledWith(bob)
  })

  it('supports keyboard navigation, Backspace removal, Escape handling, and removable deleted chips', async () => {
    const user = userEvent.setup()
    const { onadd, onremove } = setup({
      selected: [former],
    })

    expect(
      screen.getByRole('button', { name: 'Remove former_member from Can edit' }),
    ).toBeVisible()

    const input = screen.getByRole('combobox', { name: 'Can edit' })
    await user.click(input)
    const listbox = screen.getByRole('listbox', { name: 'Can edit options' })
    expect(within(listbox).queryByText(/former_member/)).toBeNull()

    await user.type(input, 'bob')
    await user.keyboard('{Enter}')
    expect(onadd).toHaveBeenCalledWith(bob)

    await user.keyboard('{Backspace}')
    expect(onremove).toHaveBeenCalledWith(former)

    await user.click(input)
    expect(screen.getByRole('listbox', { name: 'Can edit options' })).toBeVisible()
    await fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})
