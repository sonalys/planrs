import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { newSectionId, userId } from '@/lib/models/ids'
import type { PollOptionState } from '@/lib/models/page/poll'
import type { UserDirectoryEntry } from '@/lib/models/types'
import PollBlock from './PollBlock.svelte'

const ALICE = userId('0190a000-0000-7000-8000-000000000301')
const BOB = userId('0190a000-0000-7000-8000-000000000302')
const CAROL = userId('0190a000-0000-7000-8000-000000000303')

const USERS: UserDirectoryEntry[] = [
  {
    id: ALICE,
    username: 'alice',
    first_name: 'Alice',
    last_name: 'Lovelace',
    avatar_url: 'https://example.com/alice.png',
  },
  { id: BOB, username: 'bob' },
  { id: CAROL, username: 'carol', first_name: 'Carol' },
]

function makeOptions(
  entries: Array<{ label: string; voters?: (typeof ALICE)[] }>,
): PollOptionState[] {
  return entries.map((entry) => ({
    id: newSectionId(),
    label: entry.label,
    voters: entry.voters ?? [],
  }))
}

describe('PollBlock', () => {
  // FR-POLL-001, FR-POLL-006, FR-POLL-015
  it('renders question, native radio options without list wrappers, counts, percentages, and fill bars', () => {
    const options = makeOptions([
      { label: 'Ramen', voters: [ALICE, BOB] },
      { label: 'Tacos', voters: [CAROL] },
    ])
    const { container } = render(PollBlock, {
      poll: { question: 'Team lunch?' },
      options,
      canWrite: true,
      currentUserId: ALICE,
      users: USERS,
    })

    const card = container.querySelector('article.poll-card')
    expect(card).not.toBeNull()
    expect(screen.getByRole('heading', { name: 'Team lunch?' })).toBeTruthy()
    expect(screen.getByText('Select one')).toBeTruthy()
    expect(screen.getByText('3 votes')).toBeTruthy()

    // Accessibility: no <ul>/<li> around radio or checkbox groups.
    expect(container.querySelector('.poll-options ul')).toBeNull()
    expect(container.querySelector('.poll-options li')).toBeNull()

    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect((radios[0] as HTMLInputElement).checked).toBe(true)
    expect((radios[1] as HTMLInputElement).checked).toBe(false)

    // Percentages & proportional fill bars.
    expect(screen.getByText('67%')).toBeTruthy()
    expect(screen.getByText('33%')).toBeTruthy()
    const fills = [
      ...container.querySelectorAll<HTMLElement>('.poll-option-fill'),
    ]
    expect(fills.map((el) => el.style.width)).toEqual(['67%', '33%'])
  })

  // FR-POLL-015
  it('renders tolerantly when poll config is null or empty', () => {
    render(PollBlock, {
      poll: null,
      options: makeOptions([{ label: 'Option 1' }, { label: 'Option 2' }]),
    })
    expect(screen.getByRole('heading', { name: 'Untitled poll' })).toBeTruthy()
    expect(screen.getByText('0 votes')).toBeTruthy()
  })

  // FR-POLL-003
  it('votes on a single-choice option and withdraws when clicking the already-selected option', async () => {
    const options = makeOptions([
      { label: 'Ramen', voters: [ALICE] },
      { label: 'Tacos', voters: [] },
    ])
    const onVote = vi.fn()
    render(PollBlock, {
      poll: { question: 'Lunch?' },
      options,
      canWrite: true,
      currentUserId: ALICE,
      onVote,
    })

    const ramen = screen.getByRole('radio', { name: /Ramen/ })
    const tacos = screen.getByRole('radio', { name: /Tacos/ })

    // Clicking the already-checked radio triggers withdrawal.
    await fireEvent.click(ramen)
    expect(onVote).toHaveBeenCalledTimes(1)
    expect(onVote).toHaveBeenLastCalledWith(options[0]?.id)

    // Selecting the other option triggers voting for it.
    await fireEvent.click(tacos)
    expect(onVote).toHaveBeenCalledTimes(2)
    expect(onVote).toHaveBeenLastCalledWith(options[1]?.id)
  })

  // FR-POLL-004
  it('renders native checkboxes for multiple-choice polls and toggles each independently', async () => {
    const options = makeOptions([
      { label: 'Mon', voters: [ALICE] },
      { label: 'Tue', voters: [] },
    ])
    const onVote = vi.fn()
    render(PollBlock, {
      poll: { question: 'Available days?', multiple: true },
      options,
      canWrite: true,
      currentUserId: ALICE,
      onVote,
    })

    expect(screen.getByText('Select any')).toBeTruthy()
    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(2)
    await fireEvent.click(checkboxes[1] as HTMLElement)
    expect(onVote).toHaveBeenCalledWith(options[1]?.id)
  })

  // FR-POLL-007
  it('shows voter avatars, expandable Voters breakdown, and invokes onOpenUser', async () => {
    const options = makeOptions([
      { label: 'Ramen', voters: [ALICE, BOB] },
      { label: 'Tacos', voters: [] },
    ])
    const onOpenUser = vi.fn()
    const { container } = render(PollBlock, {
      poll: { question: 'Lunch?' },
      options,
      canWrite: false,
      users: USERS,
      onOpenUser,
    })

    // Voter avatar container exposes role="group" alongside aria-label.
    const voterGroup = container.querySelector('.poll-option-voters')
    expect(voterGroup?.getAttribute('role')).toBe('group')

    // MemberAvatar renders image for Alice and initial for Bob.
    const avatarImg = container.querySelector('.poll-voter-avatar img')
    expect(avatarImg?.getAttribute('src')).toBe('https://example.com/alice.png')

    await fireEvent.click(
      screen.getByRole('button', { name: 'View profile for Alice Lovelace' }),
    )
    expect(onOpenUser).toHaveBeenCalledWith(ALICE)

    // Expandable Voters panel shows avatar outside clickable user-mention button.
    const votersToggle = screen.getByRole('button', { name: 'Voters' })
    expect(votersToggle.getAttribute('aria-expanded')).toBe('false')
    await fireEvent.click(votersToggle)
    expect(votersToggle.getAttribute('aria-expanded')).toBe('true')

    const votersPanel =
      container.querySelector<HTMLElement>('.poll-voters-panel')
    expect(votersPanel).not.toBeNull()
    if (!votersPanel) throw new Error('voters panel missing')
    const bobLink = within(votersPanel).getByRole('button', { name: 'bob' })
    const aliceLink = within(votersPanel).getByRole('button', {
      name: 'Alice Lovelace',
    })
    expect(aliceLink.querySelector('img')).toBeNull()
    await fireEvent.click(bobLink)
    expect(onOpenUser).toHaveBeenCalledWith(BOB)
  })

  // FR-POLL-012
  it('automatically locks voting when a live deadline expires', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-11T12:00:00.000Z'))
      const options = makeOptions([
        { label: 'Option A' },
        { label: 'Option B' },
      ])
      render(PollBlock, {
        poll: {
          question: 'Timed poll',
          deadline: '2026-12-11T12:00:05.000Z',
        },
        options,
        canWrite: true,
      })

      expect(screen.getByText(/^Closes in /)).toBeTruthy()
      for (const radio of screen.getAllByRole('radio')) {
        expect((radio as HTMLInputElement).disabled).toBe(false)
      }

      // Sub-minute countdown ticks every second before expiry.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(screen.getByText(/^Closes in /)).toBeTruthy()

      await vi.advanceTimersByTimeAsync(5_000)

      expect(screen.getByText(/^Ended /)).toBeTruthy()
      for (const radio of screen.getAllByRole('radio')) {
        expect((radio as HTMLInputElement).disabled).toBe(true)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  // FR-POLL-012, FR-POLL-013
  it('locks voting when manually closed or past deadline and lets writers close/reopen', async () => {
    const options = makeOptions([
      { label: 'Yes', voters: [] },
      { label: 'No', voters: [] },
    ])
    const onUpdatePoll = vi.fn()
    const { unmount } = render(PollBlock, {
      poll: { question: 'Ship it?' },
      options,
      canWrite: true,
      onUpdatePoll,
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Close poll' }))
    expect(onUpdatePoll).toHaveBeenCalledWith({
      question: 'Ship it?',
      closed: true,
    })
    unmount()

    // Manually closed poll disables inputs and offers Reopen poll.
    const onReopen = vi.fn()
    const closedView = render(PollBlock, {
      poll: { question: 'Ship it?', closed: true },
      options,
      canWrite: true,
      onUpdatePoll: onReopen,
    })
    for (const radio of screen.getAllByRole('radio')) {
      expect((radio as HTMLInputElement).disabled).toBe(true)
    }
    await fireEvent.click(screen.getByRole('button', { name: 'Reopen poll' }))
    expect(onReopen).toHaveBeenCalledWith({ question: 'Ship it?' })
    closedView.unmount()

    // Expired deadline locks voting automatically and hides Close/Reopen controls.
    render(PollBlock, {
      poll: {
        question: 'Past poll',
        deadline: '2020-01-01T12:00:00.000Z',
        closed: true,
      },
      options,
      canWrite: true,
    })
    expect(screen.getByText(/^Ended /)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reopen poll' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close poll' })).toBeNull()
    for (const radio of screen.getAllByRole('radio')) {
      expect((radio as HTMLInputElement).disabled).toBe(true)
    }
  })

  // FR-POLL-008, FR-POLL-009, FR-POLL-010, FR-POLL-011, FR-POLL-012
  it('lets writers edit settings, manage options (keeping 2+ minimum), and guards IME Enter', async () => {
    const options = makeOptions([
      { label: 'Option 1' },
      { label: 'Option 2' },
      { label: 'Option 3' },
    ])
    const onUpdatePoll = vi.fn()
    const onAddOption = vi.fn()
    const onRenameOption = vi.fn()
    const onRemoveOption = vi.fn()

    const { rerender } = render(PollBlock, {
      poll: { question: 'Old question' },
      options,
      canWrite: true,
      onUpdatePoll,
      onAddOption,
      onRenameOption,
      onRemoveOption,
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Edit poll' }))

    // Add option: IME composing Enter and keyCode 229 Enter must NOT submit.
    const newOptionInput = screen.getByLabelText('New option')
    await fireEvent.input(newOptionInput, { target: { value: 'Option 4' } })
    await fireEvent.keyDown(newOptionInput, { key: 'Enter', isComposing: true })
    await fireEvent.keyDown(newOptionInput, { key: 'Enter', keyCode: 229 })
    expect(onAddOption).not.toHaveBeenCalled()

    // Non-IME Enter submits cleanly.
    await fireEvent.keyDown(newOptionInput, { key: 'Enter' })
    expect(onAddOption).toHaveBeenCalledWith('Option 4')

    // Rename option via input + blur.
    const opt1Input = screen.getByLabelText('Option 1')
    await fireEvent.input(opt1Input, { target: { value: 'First choice' } })
    await fireEvent.blur(opt1Input)
    expect(onRenameOption).toHaveBeenCalledWith(options[0]?.id, 'First choice')

    // Remove option allowed when 3 options exist.
    const removeOpt3 = screen.getByRole('button', {
      name: 'Remove option Option 3',
    })
    expect((removeOpt3 as HTMLButtonElement).disabled).toBe(false)
    await fireEvent.click(removeOpt3)
    expect(onRemoveOption).toHaveBeenCalledWith(options[2]?.id)

    // With only 2 options, remove buttons are disabled.
    await rerender({
      poll: { question: 'Old question' },
      options: options.slice(0, 2),
      canWrite: true,
      onUpdatePoll,
      onAddOption,
      onRenameOption,
      onRemoveOption,
    })
    expect(
      (
        screen.getByRole('button', {
          name: 'Remove option Option 1',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true)

    // Update settings (question, multiple, deadline) and save.
    const questionInput = screen.getByLabelText('Question')
    await fireEvent.input(questionInput, { target: { value: 'New question?' } })
    await fireEvent.click(screen.getByLabelText('Allow multiple choices'))
    await fireEvent.input(screen.getByLabelText('Voting deadline (optional)'), {
      target: { value: '2027-05-01T14:30' },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))

    expect(onUpdatePoll).toHaveBeenCalledTimes(1)
    const saved = onUpdatePoll.mock.calls[0]?.[0]
    expect(saved.question).toBe('New question?')
    expect(saved.multiple).toBe(true)
    expect(typeof saved.deadline).toBe('string')

    // IME Escape in editor is ignored; normal Escape closes editor, stops propagation, and restores focus.
    const editBtn = screen.getByRole('button', { name: 'Edit poll' })
    await fireEvent.click(editBtn)
    const qInput = screen.getByLabelText('Question')
    await fireEvent.keyDown(qInput, { key: 'Escape', isComposing: true })
    await fireEvent.keyDown(qInput, { key: 'Escape', keyCode: 229 })
    expect(screen.getByLabelText('Question')).toBeTruthy()

    const parentEscape = vi.fn()
    document.addEventListener('keydown', parentEscape)
    await fireEvent.keyDown(qInput, { key: 'Escape' })
    document.removeEventListener('keydown', parentEscape)
    expect(parentEscape).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Question')).toBeNull()
    expect(document.activeElement).toBe(editBtn)
  })

  // FR-POLL-014
  it('renders read-only for viewers with voting disabled and writer controls hidden', () => {
    const options = makeOptions([
      { label: 'A', voters: [ALICE] },
      { label: 'B', voters: [] },
    ])
    render(PollBlock, {
      poll: { question: 'Viewer poll' },
      options,
      canWrite: false,
      users: USERS,
    })

    for (const radio of screen.getAllByRole('radio')) {
      expect((radio as HTMLInputElement).disabled).toBe(true)
    }
    expect(screen.queryByRole('button', { name: 'Edit poll' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close poll' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Voters' })).toBeTruthy()
  })
})
