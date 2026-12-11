import { describe, expect, it } from 'vitest'
import { newSectionId, userId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import {
  DEFAULT_POLL_OPTION_LABELS,
  formatPollDeadline,
  isPollClosed,
  isPollOptionBlock,
  localInputToPollDeadline,
  newPollChildBlocks,
  normalizePollOption,
  POLL_OPTION_BLOCK_TYPE,
  POLL_VOTE_FIELD_PREFIX,
  parsePollConfig,
  pollDeadlineToLocalInput,
  pollOptionsFromBlocks,
  pollTotals,
  pollVoteFieldKey,
} from './poll'

const ALICE = userId('0190a000-0000-7000-8000-000000000301')
const BOB = userId('0190a000-0000-7000-8000-000000000302')
const CAROL = userId('0190a000-0000-7000-8000-000000000303')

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

  // FR-POLL-012
  describe('datetime-local input conversion', () => {
    it('round-trips a deadline through local input format', () => {
      const iso = '2026-12-20T15:30:00.000Z'
      const local = pollDeadlineToLocalInput(iso)
      expect(local).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
      expect(localInputToPollDeadline(local)).toBe(iso)
      expect(pollDeadlineToLocalInput(undefined)).toBe('')
      expect(pollDeadlineToLocalInput('bad')).toBe('')
      expect(localInputToPollDeadline('')).toBeUndefined()
      expect(localInputToPollDeadline('bad')).toBeUndefined()
    })
  })
})
