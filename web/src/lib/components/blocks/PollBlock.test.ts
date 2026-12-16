import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { documentId, newSectionId, userId } from '@/lib/models/ids'
import type { PollBlockConfig, PollOptionState } from '@/lib/models/page/poll'
import type {
  ReferenceDocumentOption,
  ReferenceTargetDetails,
} from '@/lib/models/page/referencePicker'
import {
  OFFLINE_REFERENCE,
  REDACTED_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'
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
    expect(container.querySelector('.poll-options ul')).toBeNull()
    expect(container.querySelector('.poll-options li')).toBeNull()

    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect((radios[0] as HTMLInputElement).checked).toBe(true)
    expect((radios[1] as HTMLInputElement).checked).toBe(false)
    expect(screen.getByText('67%')).toBeTruthy()
    expect(screen.getByText('33%')).toBeTruthy()
    const fills = [
      ...container.querySelectorAll<HTMLElement>('.poll-option-fill'),
    ]
    expect(fills.map((el) => el.style.width)).toEqual(['67%', '33%'])
  })
  it('renders tolerantly when poll config is null or empty', () => {
    render(PollBlock, {
      poll: null,
      options: makeOptions([{ label: 'Option 1' }, { label: 'Option 2' }]),
    })
    expect(screen.getByRole('heading', { name: 'Untitled poll' })).toBeTruthy()
    expect(screen.getByText('0 votes')).toBeTruthy()
  })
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
    await fireEvent.click(ramen)
    expect(onVote).toHaveBeenCalledTimes(1)
    expect(onVote).toHaveBeenLastCalledWith(options[0]?.id)
    await fireEvent.click(tacos)
    expect(onVote).toHaveBeenCalledTimes(2)
    expect(onVote).toHaveBeenLastCalledWith(options[1]?.id)
  })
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
  it('shows inline voter avatars without a bottom Voters breakdown, expands overflow inline, and invokes onOpenUser', async () => {
    const DAVE = userId('0190a000-0000-7000-8000-000000000004')
    const EVE = userId('0190a000-0000-7000-8000-000000000005')
    const FRANK = userId('0190a000-0000-7000-8000-000000000006')
    const options = makeOptions([
      { label: 'Ramen', voters: [ALICE, BOB, CAROL, DAVE, EVE, FRANK] },
      { label: 'Tacos', voters: [] },
    ])
    const onOpenUser = vi.fn()
    const { container } = render(PollBlock, {
      poll: { question: 'Lunch?' },
      options,
      canWrite: false,
      users: [
        ...USERS,
        { id: DAVE, username: 'dave' },
        { id: EVE, username: 'eve' },
        { id: FRANK, username: 'frank' },
      ],
      onOpenUser,
    })
    const voterGroup = container.querySelector('.poll-option-voters')
    expect(voterGroup?.getAttribute('role')).toBe('group')
    const avatarImg = container.querySelector('.poll-voter-avatar img')
    expect(avatarImg?.getAttribute('src')).toBe('https://example.com/alice.png')

    expect(screen.queryByRole('button', { name: 'Voters' })).toBeNull()
    expect(container.querySelector('.poll-voters-panel')).toBeNull()

    await fireEvent.click(
      screen.getByRole('button', { name: 'View profile for Alice Lovelace' }),
    )
    expect(onOpenUser).toHaveBeenCalledWith(ALICE)
    await fireEvent.click(
      screen.getByRole('button', { name: 'View profile for bob' }),
    )
    expect(onOpenUser).toHaveBeenCalledWith(BOB)

    const overflowBtn = screen.getByRole('button', {
      name: 'Show all 6 voters for Ramen',
    })
    await fireEvent.click(overflowBtn)
    await fireEvent.click(
      screen.getByRole('button', { name: 'View profile for frank' }),
    )
    expect(onOpenUser).toHaveBeenCalledWith(FRANK)
    expect(container.querySelector('.poll-voters-panel')).toBeNull()
  })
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
    const newOptionInput = screen.getByLabelText('New option')
    await fireEvent.input(newOptionInput, { target: { value: 'Option 4' } })
    await fireEvent.keyDown(newOptionInput, { key: 'Enter', isComposing: true })
    await fireEvent.keyDown(newOptionInput, { key: 'Enter', keyCode: 229 })
    expect(onAddOption).not.toHaveBeenCalled()
    await fireEvent.keyDown(newOptionInput, { key: 'Enter' })
    expect(onAddOption).toHaveBeenCalledWith('Option 4')
    const opt1Input = screen.getByLabelText('Option 1')
    await fireEvent.input(opt1Input, { target: { value: 'First choice' } })
    await fireEvent.blur(opt1Input)
    expect(onRenameOption).toHaveBeenCalledWith(options[0]?.id, 'First choice')
    const removeOpt3 = screen.getByRole('button', {
      name: 'Remove option Option 3',
    })
    expect((removeOpt3 as HTMLButtonElement).disabled).toBe(false)
    await fireEvent.click(removeOpt3)
    expect(onRemoveOption).toHaveBeenCalledWith(options[2]?.id)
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
    expect(screen.queryByRole('button', { name: 'Voters' })).toBeNull()
  })
  describe('linked deadline property references (FR-POLL-016–FR-POLL-019)', () => {
    const launchPageId = documentId('0190a000-0000-7000-8000-00000000bb01')
    const notesPageId = documentId('0190a000-0000-7000-8000-00000000bb02')

    const linkOptions: ReferenceDocumentOption[] = [
      { id: launchPageId, title: 'Launch Plan' },
      { id: notesPageId, title: 'Meeting Notes' },
    ]

    const targetDetails: Record<string, ReferenceTargetDetails> = {
      [launchPageId]: {
        properties: [
          {
            path: 'title',
            label: 'Title',
            depth: 0,
            value: 'Launch Plan',
            type: 'string',
          },
          {
            path: 'due',
            label: 'Due',
            depth: 0,
            value: '2026-12-20',
            type: 'date',
          },
          {
            path: 'closes_at',
            label: 'Closes at',
            depth: 0,
            value: '2026-12-22T18:00:00Z',
            type: 'string',
          },
        ],
        sections: [],
      },
      [notesPageId]: {
        properties: [
          {
            path: 'title',
            label: 'Title',
            depth: 0,
            value: 'Meeting Notes',
            type: 'string',
          },
        ],
        sections: [],
      },
    }
    it('lets a writer pick a page and date/datetime property, validates incomplete picks, and shows empty notice', async () => {
      const onUpdatePoll = vi.fn()
      const loadReferenceTarget = vi.fn(
        async (id: typeof launchPageId) =>
          targetDetails[id] ?? { properties: [], sections: [] },
      )
      const options = makeOptions([{ label: 'Yes' }, { label: 'No' }])

      render(PollBlock, {
        poll: {
          question: 'Release ready?',
          deadline: '2027-01-01T12:00:00.000Z',
        },
        options,
        canWrite: true,
        linkOptions,
        loadReferenceTarget,
        onUpdatePoll,
      })

      await fireEvent.click(screen.getByRole('button', { name: 'Edit poll' }))
      await fireEvent.click(
        screen.getByRole('button', { name: 'Page property' }),
      )
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save settings' }),
      )
      expect(onUpdatePoll).not.toHaveBeenCalled()
      const alertEl = screen.getByRole('alert')
      expect(alertEl.textContent).toContain(
        'Choose a page and a date or time property.',
      )
      const searchTrigger = screen.getByRole('button', { name: 'Search pages' })
      expect(document.activeElement).toBe(searchTrigger)
      expect(searchTrigger.getAttribute('aria-invalid')).toBe('true')
      expect(searchTrigger.getAttribute('aria-describedby')).toBe(alertEl.id)
      await fireEvent.click(searchTrigger)
      await fireEvent.click(
        screen.getByRole('option', { name: 'Meeting Notes' }),
      )
      await vi.waitFor(() => {
        expect(
          screen.getByText('This page has no date or time properties.'),
        ).toBeTruthy()
      })
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save settings' }),
      )
      expect(onUpdatePoll).not.toHaveBeenCalled()
      const searchTriggerAfterEmpty = screen.getByRole('button', {
        name: 'Search pages',
      })
      expect(document.activeElement).toBe(searchTriggerAfterEmpty)
      expect(searchTriggerAfterEmpty.getAttribute('aria-invalid')).toBe('true')
      expect(searchTriggerAfterEmpty.getAttribute('aria-describedby')).toBe(
        alertEl.id,
      )
      const pagePropBtn = screen.getByRole('button', { name: 'Page property' })
      await fireEvent.keyDown(pagePropBtn, { key: 'Escape' })
      const editBtn = screen.getByRole('button', { name: 'Edit poll' })
      expect(editBtn.getAttribute('aria-expanded')).toBe('false')
      expect(document.activeElement).toBe(editBtn)
      await fireEvent.click(editBtn)
      await fireEvent.click(
        screen.getByRole('button', { name: 'Page property' }),
      )
      await fireEvent.click(
        screen.getByRole('button', { name: 'Search pages' }),
      )
      await fireEvent.click(screen.getByRole('option', { name: 'Launch Plan' }))

      const select = (await screen.findByLabelText(
        'Date or time property',
      )) as HTMLSelectElement
      expect([...select.options].map((opt) => opt.value)).toEqual([
        'due',
        'closes_at',
      ])

      await fireEvent.change(select, { target: { value: 'closes_at' } })
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save settings' }),
      )
      expect(onUpdatePoll).toHaveBeenCalledWith({
        question: 'Release ready?',
        deadlineRef: { $ref: launchPageId, property: 'closes_at' },
      })
    })
    it('renders live linked deadlines, locks on expiry, navigates to source, preserves deadlineRef on close, and unlinks cleanly', async () => {
      vi.useFakeTimers()
      try {
        vi.setSystemTime(new Date('2026-12-20T23:59:55.000Z'))
        const onUpdatePoll = vi.fn()
        const openDocumentReference = vi.fn()
        const loadReferenceTarget = vi.fn(
          async (id: typeof launchPageId) =>
            targetDetails[id] ?? { properties: [], sections: [] },
        )
        const linkedPoll: PollBlockConfig = {
          question: 'Ship today?',
          deadlineRef: { $ref: launchPageId, property: 'due' },
        }
        const refKey = referenceValueKey(launchPageId, null, 'due')
        const options = makeOptions([{ label: 'Ship' }, { label: 'Wait' }])

        const { rerender } = render(PollBlock, {
          poll: linkedPoll,
          options,
          canWrite: true,
          networkOnline: true,
          linkOptions,
          referenceValues: { [refKey]: '2026-12-20' },
          loadReferenceTarget,
          openDocumentReference,
          onUpdatePoll,
        })
        expect(screen.getByText(/^Closes in .*End of .* \(UTC\)$/)).toBeTruthy()
        for (const radio of screen.getAllByRole('radio')) {
          expect((radio as HTMLInputElement).disabled).toBe(false)
        }
        await fireEvent.click(
          screen.getByRole('button', {
            name: 'Open linked deadline: Launch Plan · due',
          }),
        )
        expect(openDocumentReference).toHaveBeenCalledWith(
          launchPageId,
          null,
          'due',
        )
        await fireEvent.click(
          screen.getByRole('button', { name: 'Close poll' }),
        )
        expect(onUpdatePoll).toHaveBeenLastCalledWith({
          question: 'Ship today?',
          deadlineRef: { $ref: launchPageId, property: 'due' },
          closed: true,
        })
        onUpdatePoll.mockClear()
        await vi.advanceTimersByTimeAsync(5_000)
        expect(screen.getByText(/^Ended .* \(UTC\)$/)).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Close poll' })).toBeNull()
        for (const radio of screen.getAllByRole('radio')) {
          expect((radio as HTMLInputElement).disabled).toBe(true)
        }
        await rerender({
          poll: linkedPoll,
          options,
          canWrite: true,
          networkOnline: true,
          linkOptions,
          referenceValues: { [refKey]: '2026-12-25' },
          loadReferenceTarget,
          openDocumentReference,
          onUpdatePoll,
        })
        expect(screen.getByText(/^Closes in /)).toBeTruthy()
        for (const radio of screen.getAllByRole('radio')) {
          expect((radio as HTMLInputElement).disabled).toBe(false)
        }
        await fireEvent.click(screen.getByRole('button', { name: 'Edit poll' }))
        await fireEvent.click(screen.getByRole('button', { name: 'Unlink' }))
        expect(onUpdatePoll).toHaveBeenCalledWith({
          question: 'Ship today?',
          deadline: '2026-12-26T00:00:00.000Z',
        })
      } finally {
        vi.useRealTimers()
      }
    })
    it('shows clear notices and keeps voting open for redacted, offline, invalid, and missing linked deadlines', async () => {
      const onUpdatePoll = vi.fn()
      const linkedPoll: PollBlockConfig = {
        question: 'Linked edge states',
        deadlineRef: { $ref: launchPageId, property: 'due' },
      }
      const refKey = referenceValueKey(launchPageId, null, 'due')
      const options = makeOptions([{ label: 'A' }, { label: 'B' }])
      const { rerender } = render(PollBlock, {
        poll: linkedPoll,
        options,
        canWrite: true,
        networkOnline: true,
        linkOptions,
        referenceValues: { [refKey]: REDACTED_REFERENCE },
        openDocumentReference: vi.fn(),
        onUpdatePoll,
      })

      expect(screen.getByText(REDACTED_REFERENCE)).toBeTruthy()
      expect(screen.queryByText(/Launch Plan/)).toBeNull()
      expect(
        screen.queryByRole('button', { name: /Open linked deadline/ }),
      ).toBeNull()
      for (const radio of screen.getAllByRole('radio')) {
        expect((radio as HTMLInputElement).disabled).toBe(false)
      }
      await rerender({
        poll: linkedPoll,
        options,
        canWrite: true,
        networkOnline: false,
        linkOptions: [{ id: notesPageId, title: 'Meeting Notes' }],
        referenceValues: { [refKey]: OFFLINE_REFERENCE },
        openDocumentReference: vi.fn(),
        onUpdatePoll,
      })
      expect(
        screen.getByText('Linked deadline is not available offline.'),
      ).toBeTruthy()
      expect(screen.queryByText(/Launch Plan/)).toBeNull()
      expect(screen.queryByText(/\bdue\b/i)).toBeNull()
      expect(
        screen.queryByRole('button', { name: /Open linked deadline/ }),
      ).toBeNull()
      for (const radio of screen.getAllByRole('radio')) {
        expect((radio as HTMLInputElement).disabled).toBe(false)
      }
      await rerender({
        poll: linkedPoll,
        options,
        canWrite: true,
        networkOnline: true,
        linkOptions,
        referenceValues: { [refKey]: 'next tuesday maybe' },
        onUpdatePoll,
      })
      expect(
        screen.getByText('Linked property is not a valid date or time.'),
      ).toBeTruthy()
      for (const radio of screen.getAllByRole('radio')) {
        expect((radio as HTMLInputElement).disabled).toBe(false)
      }
      await rerender({
        poll: linkedPoll,
        options,
        canWrite: true,
        networkOnline: true,
        linkOptions,
        referenceValues: {},
        onUpdatePoll,
      })
      expect(
        screen.getByText('Linked property has no deadline set.'),
      ).toBeTruthy()
      await fireEvent.click(screen.getByRole('button', { name: 'Edit poll' }))
      await fireEvent.click(screen.getByRole('button', { name: 'Unlink' }))
      expect(onUpdatePoll).toHaveBeenCalledWith({
        question: 'Linked edge states',
      })
    })
    it('preserves existing linked property during quick edits (even while loading or when value is TBD) and skips fetching redacted targets', async () => {
      const onUpdatePoll = vi.fn()
      const loadReferenceTarget = vi.fn(async () => ({
        properties: [
          {
            path: 'due',
            label: 'Due',
            depth: 0,
            value: '2026-12-20',
            type: 'date',
          },
          {
            path: 'cutoff',
            label: 'Cutoff',
            depth: 0,
            value: 'TBD',
            type: 'string',
          },
        ],
        sections: [],
      }))
      const options = makeOptions([{ label: 'A' }, { label: 'B' }])
      const { rerender } = render(PollBlock, {
        poll: {
          question: 'Original Q',
          deadlineRef: { $ref: launchPageId, property: 'cutoff' },
        },
        options,
        canWrite: true,
        networkOnline: true,
        linkOptions,
        referenceValues: {
          [referenceValueKey(launchPageId, null, 'cutoff')]: 'TBD',
        },
        loadReferenceTarget,
        onUpdatePoll,
      })

      await fireEvent.click(screen.getByRole('button', { name: 'Edit poll' }))
      await vi.waitFor(() =>
        expect(loadReferenceTarget).toHaveBeenCalledTimes(1),
      )
      await fireEvent.input(screen.getByLabelText('Question'), {
        target: { value: 'Updated Q' },
      })
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save settings' }),
      )
      expect(onUpdatePoll).toHaveBeenCalledWith({
        question: 'Updated Q',
        deadlineRef: { $ref: launchPageId, property: 'cutoff' },
      })
      onUpdatePoll.mockClear()
      loadReferenceTarget.mockClear()
      await rerender({
        poll: {
          question: 'Redacted poll',
          deadlineRef: { $ref: launchPageId, property: 'due' },
        },
        options,
        canWrite: true,
        networkOnline: true,
        linkOptions: [{ id: notesPageId, title: 'Meeting Notes' }],
        referenceValues: {
          [referenceValueKey(launchPageId, null, 'due')]: REDACTED_REFERENCE,
        },
        loadReferenceTarget,
        onUpdatePoll,
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Edit poll' }))
      expect(loadReferenceTarget).not.toHaveBeenCalled()
      expect(
        screen.queryByText('This page has no date or time properties.'),
      ).toBeNull()
      await fireEvent.input(screen.getByLabelText('Question'), {
        target: { value: 'Redacted poll edited' },
      })
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save settings' }),
      )
      expect(onUpdatePoll).toHaveBeenCalledWith({
        question: 'Redacted poll edited',
        deadlineRef: { $ref: launchPageId, property: 'due' },
      })
    })
  })
})
