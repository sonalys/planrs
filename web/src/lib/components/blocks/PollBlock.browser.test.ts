import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { documentId, newSectionId } from '@/lib/models/ids'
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
import PollBlock from './PollBlock.svelte'

/*
 * Requirements: FR-POLL-016, FR-POLL-017, FR-POLL-018, FR-POLL-019.
 * Real Chromium verification of linking a poll voting deadline to a page
 * property via SegmentedControl, SearchPicker, and FieldDropdown, layered
 * Escape handling (SearchPicker before settings editor), clickable source
 * badge styling in light and dark themes, live locking on expiry, redacted /
 * offline states, and unlinking back to a static UTC ISO deadline.
 */

const LAUNCH_PAGE = documentId('0190a000-0000-7000-8000-00000000cc01')
const NOTES_PAGE = documentId('0190a000-0000-7000-8000-00000000cc02')

const LINK_OPTIONS: ReferenceDocumentOption[] = [
  { id: LAUNCH_PAGE, title: 'Launch Plan' },
  { id: NOTES_PAGE, title: 'Meeting Notes' },
]

const TARGET_DETAILS: Record<string, ReferenceTargetDetails> = {
  [LAUNCH_PAGE]: {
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
        value: '2099-12-20',
        type: 'date',
      },
      {
        path: 'cutoff',
        label: 'Cutoff',
        depth: 0,
        value: '2099-12-22T18:00:00Z',
        type: 'string',
      },
    ],
    sections: [],
  },
  [NOTES_PAGE]: {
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

function makeOptions(): PollOptionState[] {
  return [
    { id: newSectionId(), label: 'Ship now', voters: [] },
    { id: newSectionId(), label: 'Hold one day', voters: [] },
  ]
}

function setColorScheme(scheme: 'light' | 'dark' | null): void {
  const existing = document.head.querySelector<HTMLMetaElement>(
    'meta[name="color-scheme"]',
  )
  if (scheme === null) {
    existing?.remove()
    return
  }
  const meta = existing ?? document.createElement('meta')
  meta.name = 'color-scheme'
  meta.content = scheme
  if (!existing) document.head.append(meta)
}

describe('PollBlock linked deadline references (browser)', () => {
  afterEach(() => {
    cleanup()
    setColorScheme(null)
  })

  // FR-POLL-016, FR-POLL-017, FR-POLL-018, FR-POLL-019
  it('links a page date property, unwinds Escape cleanly, navigates via source badge, and unlinks', async () => {
    let currentPoll: PollBlockConfig = { question: 'Release decision?' }
    const options = makeOptions()
    const openDocumentReference = vi.fn()
    const loadReferenceTarget = vi.fn(
      async (id: typeof LAUNCH_PAGE) =>
        TARGET_DETAILS[id] ?? { properties: [], sections: [] },
    )
    const refKey = referenceValueKey(LAUNCH_PAGE, null, 'due')
    const referenceValues: Record<string, string> = { [refKey]: '2099-12-20' }

    const { container, rerender } = render(PollBlock, {
      poll: currentPoll,
      options,
      canWrite: true,
      networkOnline: true,
      linkOptions: LINK_OPTIONS,
      referenceValues,
      loadReferenceTarget,
      openDocumentReference,
      onUpdatePoll: (next) => {
        currentPoll = next
      },
    })

    const editBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit poll"]',
    )
    expect(editBtn).not.toBeNull()
    if (!editBtn) throw new Error('Edit button missing')

    await userEvent.click(editBtn)
    await userEvent.click(
      container.querySelector<HTMLButtonElement>(
        '.segmented-btn:nth-child(2)',
      ) as HTMLButtonElement,
    )

    // Open SearchPicker and verify first Escape closes only the search dropdown, not the editor.
    const pageTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search pages"]',
    )
    expect(pageTrigger).not.toBeNull()
    if (!pageTrigger) throw new Error('Page picker trigger missing')
    await userEvent.click(pageTrigger)
    await waitFor(() =>
      expect(container.querySelector('input[role="combobox"]')).not.toBeNull(),
    )
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(container.querySelector('input[role="combobox"]')).toBeNull(),
    )
    expect(container.querySelector('.poll-editor')).not.toBeNull()

    // Pick Launch Plan -> Date or time property dropdown populates with `due` and `cutoff`.
    await userEvent.click(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Search pages"]',
      ) as HTMLButtonElement,
    )
    const launchOption = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ].find((el) => el.textContent?.includes('Launch Plan'))
    expect(launchOption).not.toBeUndefined()
    if (!launchOption) throw new Error('Launch Plan option missing')
    await userEvent.click(launchOption)

    const propSelect = await waitFor(() => {
      const el = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Date or time property"]',
      )
      expect(el).not.toBeNull()
      return el as HTMLSelectElement
    })
    expect([...propSelect.options].map((opt) => opt.value)).toEqual([
      'due',
      'cutoff',
    ])

    await userEvent.click(
      container.querySelector<HTMLButtonElement>(
        'button[type="submit"]',
      ) as HTMLButtonElement,
    )
    expect(currentPoll).toEqual({
      question: 'Release decision?',
      deadlineRef: { $ref: LAUNCH_PAGE, property: 'due' },
    })

    // Re-render with saved linked config and verify badge + navigation in light and dark modes.
    await rerender({
      poll: currentPoll,
      options,
      canWrite: true,
      networkOnline: true,
      linkOptions: LINK_OPTIONS,
      referenceValues,
      loadReferenceTarget,
      openDocumentReference,
      onUpdatePoll: (next) => {
        currentPoll = next
      },
    })

    const themeColors: Record<'light' | 'dark', string> = {
      light: '',
      dark: '',
    }
    for (const theme of ['light', 'dark'] as const) {
      setColorScheme(theme)
      const sourceLink = container.querySelector<HTMLButtonElement>(
        '.poll-source-link',
      )
      expect(sourceLink).not.toBeNull()
      expect(sourceLink?.textContent).toContain('Launch Plan · due')
      const color = sourceLink ? getComputedStyle(sourceLink).color : ''
      expect(color).toBeTruthy()
      expect(color).not.toBe('rgba(0, 0, 0, 0)')
      themeColors[theme] = color
    }
    // Light and dark themes use distinct `--accent` token colors.
    expect(themeColors.light).not.toBe(themeColors.dark)
    setColorScheme('light')

    await userEvent.click(
      container.querySelector<HTMLButtonElement>(
        '.poll-source-link',
      ) as HTMLButtonElement,
    )
    expect(openDocumentReference).toHaveBeenCalledWith(
      LAUNCH_PAGE,
      null,
      'due',
    )

    // Live expiry locking in real Chromium: updating linked property to a past
    // UTC date disables all voting inputs, renders Ended (UTC), and hides Close poll.
    await rerender({
      poll: currentPoll,
      options,
      canWrite: true,
      networkOnline: true,
      linkOptions: LINK_OPTIONS,
      referenceValues: { [refKey]: '2020-01-01' },
      loadReferenceTarget,
      openDocumentReference,
      onUpdatePoll: (next) => {
        currentPoll = next
      },
    })
    expect(
      container.querySelector('.poll-status-expired')?.textContent?.trim(),
    ).toMatch(/^Ended .* \(UTC\)$/)
    expect(
      [
        ...container.querySelectorAll<HTMLInputElement>('.poll-option-input'),
      ].every((input) => input.disabled),
    ).toBe(true)
    expect(
      [...container.querySelectorAll<HTMLButtonElement>('button')].some(
        (btn) => btn.textContent?.trim() === 'Close poll',
      ),
    ).toBe(false)

    // Restoring future linked date re-enables voting before unlinking.
    await rerender({
      poll: currentPoll,
      options,
      canWrite: true,
      networkOnline: true,
      linkOptions: LINK_OPTIONS,
      referenceValues,
      loadReferenceTarget,
      openDocumentReference,
      onUpdatePoll: (next) => {
        currentPoll = next
      },
    })
    expect(
      [
        ...container.querySelectorAll<HTMLInputElement>('.poll-option-input'),
      ].every((input) => !input.disabled),
    ).toBe(true)

    // Unlink snapshots the resolved UTC expiry timestamp and drops deadlineRef.
    await userEvent.click(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit poll"]',
      ) as HTMLButtonElement,
    )
    await userEvent.click(
      container.querySelector<HTMLButtonElement>(
        '.poll-settings-unlink',
      ) as HTMLButtonElement,
    )
    expect(currentPoll).toEqual({
      question: 'Release decision?',
      deadline: '2099-12-21T00:00:00.000Z',
    })
  })

  // FR-POLL-018
  it('renders redacted and offline linked deadline states cleanly without locking voting', async () => {
    const refKey = referenceValueKey(LAUNCH_PAGE, null, 'due')
    const linkedPoll: PollBlockConfig = {
      question: 'Status check',
      deadlineRef: { $ref: LAUNCH_PAGE, property: 'due' },
    }
    const options = makeOptions()

    const { container, rerender } = render(PollBlock, {
      poll: linkedPoll,
      options,
      canWrite: true,
      networkOnline: true,
      linkOptions: LINK_OPTIONS,
      referenceValues: { [refKey]: REDACTED_REFERENCE },
      openDocumentReference: vi.fn(),
    })

    expect(container.textContent).toContain(REDACTED_REFERENCE)
    expect(container.textContent).not.toContain('Launch Plan')
    expect(container.querySelector('.poll-source-link')).toBeNull()
    expect(
      [
        ...container.querySelectorAll<HTMLInputElement>('.poll-option-input'),
      ].every((input) => !input.disabled),
    ).toBe(true)

    await rerender({
      poll: linkedPoll,
      options,
      canWrite: true,
      networkOnline: false,
      linkOptions: [{ id: NOTES_PAGE, title: 'Meeting Notes' }],
      referenceValues: { [refKey]: OFFLINE_REFERENCE },
      openDocumentReference: vi.fn(),
    })
    expect(container.textContent).toContain(
      'Linked deadline is not available offline.',
    )
    // FR-ACCESS-012: offline unavailable target never leaks property name or link.
    expect(container.textContent).not.toContain('Launch Plan')
    expect(container.textContent).not.toContain('due')
    expect(container.querySelector('.poll-source-link')).toBeNull()
    expect(container.querySelector('.poll-source-badge')).toBeNull()
    expect(
      [
        ...container.querySelectorAll<HTMLInputElement>('.poll-option-input'),
      ].every((input) => !input.disabled),
    ).toBe(true)
  })
})
