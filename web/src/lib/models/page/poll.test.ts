import { describe, expect, it } from 'vitest'
import { documentId, newSectionId, userId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import {
  DEFAULT_POLL_OPTION_LABELS,
  effectivePollDeadline,
  formatPollDeadline,
  isPollClosed,
  isPollOptionBlock,
  localInputToPollDeadline,
  newPollChildBlocks,
  normalizePollOption,
  POLL_OPTION_BLOCK_TYPE,
  POLL_VOTE_FIELD_PREFIX,
  parsePollConfig,
  parsePollDeadline,
  parsePollDeadlineMs,
  parsePollDeadlineReference,
  pollDeadlineToLocalInput,
  pollOptionsFromBlocks,
  pollTotals,
  pollVoteFieldKey,
} from './poll'

const ALICE = userId('0190a000-0000-7000-8000-000000000301')
const BOB = userId('0190a000-0000-7000-8000-000000000302')
const CAROL = userId('0190a000-0000-7000-8000-000000000303')
const DOC_A = documentId('0190a000-0000-7000-8000-000000000401')

describe('poll model (DR-0099)', () => {
  // FR-POLL-015
  describe('parsePollConfig', () => {
    it('returns undefined for non-object values without throwing', () => {
      expect(parsePollConfig(null)).toBeUndefined()
      expect(parsePollConfig(undefined)).toBeUndefined()
      expect(parsePollConfig('poll')).toBeUndefined()
      expect(parsePollConfig(42)).toBeUndefined()
      expect(parsePollConfig([])).toBeUndefined()
    })

    it('accepts empty and missing questions and normalizes optional flags', () => {
      expect(parsePollConfig({ question: '' })).toEqual({ question: '' })
      expect(parsePollConfig({})).toEqual({ question: '' })
      expect(
        parsePollConfig({ question: 123, multiple: 'yes', closed: 1 }),
      ).toEqual({
        question: '',
      })
      expect(
        parsePollConfig({
          question: 'Lunch spot?',
          multiple: true,
          closed: true,
          deadline: '2026-12-20T15:30:00.000Z',
        }),
      ).toEqual({
        question: 'Lunch spot?',
        multiple: true,
        closed: true,
        deadline: '2026-12-20T15:30:00.000Z',
      })
    })

    it('drops invalid ISO deadlines while keeping valid ones', () => {
      expect(
        parsePollConfig({ question: 'Q', deadline: 'not-a-date' }),
      ).toEqual({ question: 'Q' })
      expect(
        parsePollConfig({ question: 'Q', deadline: '2026-02-31T12:00:00Z' }),
      ).toEqual({ question: 'Q' })
      expect(
        parsePollConfig({ question: 'Q', deadline: '2026-12-20T25:00:00Z' }),
      ).toEqual({ question: 'Q' })
      expect(
        parsePollConfig({
          question: 'Q',
          deadline: '2026-12-20T18:00:00+02:00',
        }),
      ).toEqual({
        question: 'Q',
        deadline: '2026-12-20T18:00:00+02:00',
      })
      expect(
        parsePollConfig({
          question: 'Date only',
          deadline: '2026-12-20',
        }),
      ).toEqual({
        question: 'Date only',
        deadline: '2026-12-20',
      })
    })

    // FR-POLL-015, FR-POLL-016, FR-POLL-018
    it('validates deadlineRef tolerantly and gives deadlineRef strict precedence over static deadline', () => {
      expect(
        parsePollDeadlineReference({
          $ref: DOC_A,
          property: '  schedule.closes_at  ',
        }),
      ).toEqual({ $ref: DOC_A, property: 'schedule.closes_at' })
      expect(parsePollDeadlineReference(null)).toBeUndefined()
      expect(
        parsePollDeadlineReference({ $ref: 'not-a-uuid', property: 'due' }),
      ).toBeUndefined()
      expect(
        parsePollDeadlineReference({ $ref: DOC_A, property: '   ' }),
      ).toBeUndefined()
      expect(
        parsePollDeadlineReference({ $ref: DOC_A, property: 'x'.repeat(257) }),
      ).toBeUndefined()
      expect(
        parsePollDeadlineReference({ $ref: DOC_A, property: 'due\nnext' }),
      ).toBeUndefined()

      // Valid deadlineRef wins and drops any static deadline stored alongside it.
      expect(
        parsePollConfig({
          question: 'Linked poll',
          deadline: '2026-12-20T15:30:00.000Z',
          deadlineRef: { $ref: DOC_A, property: 'due' },
        }),
      ).toEqual({
        question: 'Linked poll',
        deadlineRef: { $ref: DOC_A, property: 'due' },
      })

      // Malformed deadlineRef is dropped while a valid static deadline still applies.
      expect(
        parsePollConfig({
          question: 'Fallback poll',
          deadline: '2026-12-20T15:30:00.000Z',
          deadlineRef: { $ref: 'bad', property: 'due' },
        }),
      ).toEqual({
        question: 'Fallback poll',
        deadline: '2026-12-20T15:30:00.000Z',
      })
    })
  })

  // FR-POLL-015, FR-POLL-018
  describe('parsePollDeadline & UTC rules', () => {
    it('parses date-only values as end of UTC calendar day ((date + 1d)T00:00:00.000Z)', () => {
      expect(parsePollDeadline('2026-12-20')).toEqual({
        ms: Date.UTC(2026, 11, 21, 0, 0, 0, 0),
        dateOnly: true,
        calendarDate: { year: 2026, month: 12, day: 20 },
        iso: '2026-12-21T00:00:00.000Z',
      })
      // Year rollover and leap-year validation.
      expect(parsePollDeadline('2026-12-31')?.iso).toBe(
        '2027-01-01T00:00:00.000Z',
      )
      expect(parsePollDeadline('2024-02-29')?.iso).toBe(
        '2024-03-01T00:00:00.000Z',
      )
      expect(parsePollDeadline('2026-02-29')).toBeNull()
      expect(parsePollDeadline('2026-04-31')).toBeNull()
      expect(parsePollDeadline('2026-00-10')).toBeNull()
      expect(parsePollDeadline('2026-13-10')).toBeNull()
    })

    it('parses timezone-aware and timezone-naive ISO datetimes deterministically in UTC', () => {
      expect(parsePollDeadline('2026-12-20T18:00:00+02:00')).toEqual({
        ms: Date.UTC(2026, 11, 20, 16, 0, 0, 0),
        dateOnly: false,
        iso: '2026-12-20T16:00:00.000Z',
      })
      expect(parsePollDeadline('2026-12-20T10:30-05:30')?.iso).toBe(
        '2026-12-20T16:00:00.000Z',
      )
      expect(parsePollDeadline('2026-12-20T15:30:00.123999Z')?.iso).toBe(
        '2026-12-20T15:30:00.123Z',
      )
      // Space separator and naive datetimes parse as UTC, matching planrs-automation.
      expect(parsePollDeadlineMs('2026-12-20 15:30')).toBe(
        Date.UTC(2026, 11, 20, 15, 30, 0, 0),
      )
      expect(parsePollDeadlineMs('2026-12-20T15:30')).toBe(
        Date.UTC(2026, 11, 20, 15, 30, 0, 0),
      )
      expect(parsePollDeadlineMs('2026-12-20T15:30:45')).toBe(
        Date.UTC(2026, 11, 20, 15, 30, 45, 0),
      )
    })
  })

  // FR-POLL-005, FR-POLL-015
  describe('option block normalization', () => {
    it('identifies poll_option blocks and reads sorted valid voters tolerantly', () => {
      const optId = newSectionId()
      const optionBlock: CoreBlock = {
        id: optId,
        type: POLL_OPTION_BLOCK_TYPE,
        parent: newSectionId(),
        label: 'Ramen',
        [pollVoteFieldKey(BOB)]: true,
        [pollVoteFieldKey(ALICE)]: true,
        [`${POLL_VOTE_FIELD_PREFIX}${CAROL}`]: false,
        [`${POLL_VOTE_FIELD_PREFIX}not-a-uuid`]: true,
        [`${POLL_VOTE_FIELD_PREFIX}`]: true,
        extra: 'kept-out',
      }
      const foreignBlock: CoreBlock = {
        id: newSectionId(),
        type: 'comment',
        body: 'ignore me',
      }
      const malformedLabel: CoreBlock = {
        id: newSectionId(),
        type: POLL_OPTION_BLOCK_TYPE,
        label: 99,
      }

      expect(isPollOptionBlock(optionBlock)).toBe(true)
      expect(isPollOptionBlock(foreignBlock)).toBe(false)
      expect(normalizePollOption(optionBlock)).toEqual({
        id: optId,
        label: 'Ramen',
        voters: [ALICE, BOB],
      })
      expect(
        pollOptionsFromBlocks([foreignBlock, optionBlock, malformedLabel]),
      ).toEqual([
        { id: optId, label: 'Ramen', voters: [ALICE, BOB] },
        { id: malformedLabel.id, label: '', voters: [] },
      ])
    })
  })

  // FR-POLL-012, FR-POLL-013
  describe('isPollClosed', () => {
    it('reports closed when manually closed or past deadline', () => {
      const now = Date.parse('2026-12-11T12:00:00.000Z')
      expect(isPollClosed({ question: 'Open' }, now)).toBe(false)
      expect(isPollClosed({ question: 'Manual', closed: true }, now)).toBe(true)
      expect(
        isPollClosed(
          { question: 'Future', deadline: '2026-12-11T12:01:00.000Z' },
          now,
        ),
      ).toBe(false)
      expect(
        isPollClosed(
          { question: 'Exact', deadline: '2026-12-11T12:00:00.000Z' },
          now,
        ),
      ).toBe(true)
      expect(
        isPollClosed(
          { question: 'Past', deadline: '2026-12-11T11:59:59.000Z' },
          now,
        ),
      ).toBe(true)
      expect(
        isPollClosed({ question: 'Bad deadline', deadline: 'invalid' }, now),
      ).toBe(false)
    })

    // FR-POLL-018
    it('evaluates linked deadlineRef precedence, date-only end-of-UTC-day expiry, and fail-open states', () => {
      const linkedPoll = {
        question: 'Linked',
        deadline: '2020-01-01T00:00:00.000Z',
        deadlineRef: { $ref: DOC_A, property: 'due' },
      }
      const justBeforeEndOfDay = Date.parse('2026-12-20T23:59:59.999Z')
      const exactNextDayUtc = Date.parse('2026-12-21T00:00:00.000Z')

      expect(effectivePollDeadline(linkedPoll, '2026-12-20')).toBe('2026-12-20')
      expect(isPollClosed(linkedPoll, justBeforeEndOfDay, '2026-12-20')).toBe(
        false,
      )
      expect(isPollClosed(linkedPoll, exactNextDayUtc, '2026-12-20')).toBe(true)

      // Missing, invalid, redacted, or offline-unavailable linked values leave voting open
      // and never fall back to a stale static deadline.
      expect(effectivePollDeadline(linkedPoll, undefined)).toBeUndefined()
      expect(isPollClosed(linkedPoll, exactNextDayUtc, undefined)).toBe(false)
      expect(isPollClosed(linkedPoll, exactNextDayUtc, '')).toBe(false)
      expect(isPollClosed(linkedPoll, exactNextDayUtc, 'TBD')).toBe(false)
      expect(isPollClosed(linkedPoll, exactNextDayUtc, '[Redacted]')).toBe(
        false,
      )
      expect(
        isPollClosed(linkedPoll, exactNextDayUtc, '[Not available offline]'),
      ).toBe(false)

      // Manual close still locks voting even when linked value is unresolved.
      expect(
        isPollClosed({ ...linkedPoll, closed: true }, justBeforeEndOfDay, null),
      ).toBe(true)
    })
  })

  // FR-POLL-006
  describe('pollTotals', () => {
    it('computes total votes, unique voters, and percentages', () => {
      const a = newSectionId()
      const b = newSectionId()
      const c = newSectionId()

      expect(
        pollTotals([
          { id: a, label: 'A', voters: [] },
          { id: b, label: 'B', voters: [] },
        ]),
      ).toEqual({
        totalVotes: 0,
        uniqueVoters: 0,
        byOption: {
          [a]: { votes: 0, percent: 0 },
          [b]: { votes: 0, percent: 0 },
        },
      })

      expect(
        pollTotals([
          { id: a, label: 'A', voters: [ALICE, BOB] },
          { id: b, label: 'B', voters: [ALICE, CAROL] },
          { id: c, label: 'C', voters: [] },
        ]),
      ).toEqual({
        totalVotes: 4,
        uniqueVoters: 3,
        byOption: {
          [a]: { votes: 2, percent: 50 },
          [b]: { votes: 2, percent: 50 },
          [c]: { votes: 0, percent: 0 },
        },
      })
    })
  })

  // FR-POLL-012
  describe('formatPollDeadline', () => {
    it('formats countdowns before expiry and ended status at or after expiry', () => {
      const now = Date.parse('2026-12-11T12:00:00.000Z')
      const future = formatPollDeadline('2026-12-13T15:00:00.000Z', now)
      expect(future.expired).toBe(false)
      expect(future.label).toContain('Closes in ')

      const past = formatPollDeadline('2026-12-11T11:00:00.000Z', now)
      expect(past.expired).toBe(true)
      expect(past.label).toContain('Ended ')

      const invalid = formatPollDeadline('garbage', now)
      expect(invalid).toEqual({ label: '', expired: false })

      // FR-POLL-018: date-only formatting stays anchored in UTC without local-zone drift.
      const dateFuture = formatPollDeadline(
        '2026-12-20',
        Date.parse('2026-12-20T12:00:00.000Z'),
      )
      expect(dateFuture.expired).toBe(false)
      expect(dateFuture.label).toContain('Closes in ')
      expect(dateFuture.label).toContain('End of ')
      expect(dateFuture.label).toContain('(UTC)')

      const datePast = formatPollDeadline(
        '2026-12-20',
        Date.parse('2026-12-21T00:00:00.000Z'),
      )
      expect(datePast.expired).toBe(true)
      expect(datePast.label).toContain('Ended ')
      expect(datePast.label).toContain('(UTC)')
    })

    it('falls back cleanly when Intl.DurationFormat is unavailable', () => {
      const now = Date.parse('2026-12-11T12:00:00.000Z')
      const intlRecord = Intl as unknown as { DurationFormat?: unknown }
      const original = intlRecord.DurationFormat
      intlRecord.DurationFormat = undefined
      try {
        const res = formatPollDeadline('2026-12-12T14:00:00.000Z', now)
        expect(res.expired).toBe(false)
        expect(res.label).toContain('Closes in 1d 2h')
      } finally {
        intlRecord.DurationFormat = original
      }
    })
  })

  // FR-POLL-002
  describe('newPollChildBlocks', () => {
    it('creates two default poll_option child blocks under the poll id', () => {
      const pollId = newSectionId()
      const children = newPollChildBlocks(pollId)
      expect(children).toHaveLength(2)
      const labels = children.map(
        (entry) => (entry.block as { label: string }).label,
      )
      expect(labels).toEqual([...DEFAULT_POLL_OPTION_LABELS])
      for (const entry of children) {
        expect(entry.parent).toBe(pollId)
        expect((entry.block as { type: string }).type).toBe(
          POLL_OPTION_BLOCK_TYPE,
        )
        expect(typeof (entry.block as { id: string }).id).toBe('string')
      }
      const firstBlock = children[0]?.block as { id: string } | undefined
      const secondBlock = children[1]?.block as { id: string } | undefined
      expect(firstBlock?.id).toBeTruthy()
      expect(secondBlock?.id).toBeTruthy()
      expect(firstBlock?.id).not.toBe(secondBlock?.id)
    })

    it('uses custom labels when provided', () => {
      const pollId = newSectionId()
      const children = newPollChildBlocks(pollId, ['Yes', 'No', 'Maybe'])
      expect(
        children.map((entry) => (entry.block as { label: string }).label),
      ).toEqual(['Yes', 'No', 'Maybe'])
    })
  })

  // FR-POLL-012, FR-POLL-018
  describe('datetime-local input conversion', () => {
    it('round-trips a deadline through local wall-clock input format without shifting to UTC', () => {
      const iso = '2026-12-20T15:30:00.000Z'
      const local = pollDeadlineToLocalInput(iso)
      expect(local).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
      expect(localInputToPollDeadline(local)).toBe(iso)

      // Verify local wall-clock parsing matches local Date constructor explicitly.
      const expectedLocal = new Date(2026, 11, 20, 14, 15, 0, 0).toISOString()
      expect(localInputToPollDeadline('2026-12-20T14:15')).toBe(expectedLocal)
      expect(localInputToPollDeadline('2026-02-30T10:00')).toBeUndefined()
      expect(pollDeadlineToLocalInput('2026-12-20')).toBe(
        pollDeadlineToLocalInput('2026-12-21T00:00:00.000Z'),
      )

      expect(pollDeadlineToLocalInput(undefined)).toBe('')
      expect(pollDeadlineToLocalInput('bad')).toBe('')
      expect(localInputToPollDeadline('')).toBeUndefined()
      expect(localInputToPollDeadline('bad')).toBeUndefined()
    })
  })
})
