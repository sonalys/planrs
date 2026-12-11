import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  newSectionId,
  type SectionId,
  tryUserId,
  type UserId,
} from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'

/** Child block type for an option inside a `poll` block (DR-0099). */
export const POLL_OPTION_BLOCK_TYPE = 'poll_option' as const

/** Prefix for per-member vote keys stored in `map:fields` (FR-POLL-005). */
export const POLL_VOTE_FIELD_PREFIX = 'vote:' as const

/** Default labels seeded for a newly created poll (FR-POLL-002). */
export const DEFAULT_POLL_OPTION_LABELS = ['Option 1', 'Option 2'] as const

/** Poll metadata stored under the `poll` key of a `poll` block (DR-0099). */
export interface PollBlockConfig {
  question: string
  multiple?: boolean
  deadline?: string
  closed?: boolean
}

/** Normalized view of one `poll_option` child block (FR-POLL-005, FR-POLL-015). */
export interface PollOptionState {
  id: SectionId
  label: string
  voters: UserId[]
}

/** Clipboard representation for copying and pasting a poll block (DR-0099). */
export interface PollClipboardConfig {
  poll: PollBlockConfig
  options: Array<{ label: string }>
}

interface PollOptionTotals {
  votes: number
  percent: number
}

export interface PollTotals {
  totalVotes: number
  uniqueVoters: number
  byOption: Record<string, PollOptionTotals>
}

export interface FormattedPollDeadline {
  label: string
  expired: boolean
}

const ISO_DEADLINE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|z|[+-](\d{2}):(\d{2}))?$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/**
 * Parse a valid ISO-8601 date-time string into epoch milliseconds, rejecting
 * malformed strings and impossible calendar dates (DR-0067, FR-POLL-015).
 */
export function parsePollDeadlineMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  const match = ISO_DEADLINE_PATTERN.exec(trimmed)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  const tzHour = match[7] === undefined ? 0 : Number(match[7])
  const tzMinute = match[8] === undefined ? 0 : Number(match[8])
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    return null
  }
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : null
}

/**
 * DR-0067, FR-POLL-015: tolerantly normalize a poll block's `poll` record.
 * Never throws; accepts an empty question string and drops invalid optional
 * fields without mutating the stored record.
 */
export function parsePollConfig(raw: unknown): PollBlockConfig | undefined {
  if (!isRecord(raw)) return undefined
  const question = typeof raw.question === 'string' ? raw.question : ''
  const deadline =
    typeof raw.deadline === 'string' &&
    parsePollDeadlineMs(raw.deadline) !== null
      ? raw.deadline.trim()
      : undefined
  return {
    question,
    ...(raw.multiple === true ? { multiple: true } : {}),
    ...(deadline !== undefined ? { deadline } : {}),
    ...(raw.closed === true ? { closed: true } : {}),
  }
}

/** Field key in `map:fields` for `userId`'s vote on a `poll_option` block. */
export function pollVoteFieldKey(userId: UserId): string {
  return `${POLL_VOTE_FIELD_PREFIX}${userId}`
}

/** Whether `block`, a child block inside a poll, is a `poll_option` block. */
export function isPollOptionBlock(block: CoreBlock): boolean {
  return block.type === POLL_OPTION_BLOCK_TYPE
}

/**
 * DR-0067, FR-POLL-005, FR-POLL-015: read one `poll_option` child block's
 * label and sorted list of voters from its `map:fields` entries.
 */
export function normalizePollOption(block: CoreBlock): PollOptionState {
  const voters: UserId[] = []
  for (const [key, value] of Object.entries(block)) {
    if (!key.startsWith(POLL_VOTE_FIELD_PREFIX) || value !== true) continue
    const voter = tryUserId(key.slice(POLL_VOTE_FIELD_PREFIX.length))
    if (voter) voters.push(voter)
  }
  voters.sort()
  return {
    id: block.id as SectionId,
    label: typeof block.label === 'string' ? block.label : '',
    voters,
  }
}

/**
 * Extract normalized `poll_option` states in display order, ignoring foreign
 * child blocks without crashing or mutating stored data (DR-0067).
 */
export function pollOptionsFromBlocks(
  blocks: readonly CoreBlock[],
): PollOptionState[] {
  const options: PollOptionState[] = []
  for (const block of blocks) {
    if (isPollOptionBlock(block)) {
      options.push(normalizePollOption(block))
    }
  }
  return options
}

/**
 * FR-POLL-012, FR-POLL-013: whether voting is locked on `poll` at `now`,
 * either because it was manually closed or because its deadline has passed.
 */
export function isPollClosed(
  poll: PollBlockConfig,
  now: number = Date.now(),
): boolean {
  if (poll.closed === true) return true
  if (poll.deadline !== undefined) {
    const deadlineMs = parsePollDeadlineMs(poll.deadline)
    if (deadlineMs !== null && deadlineMs <= now) return true
  }
  return false
}

/**
 * FR-POLL-006: compute total votes, unique voters, and per-option vote counts
 * and rounded share percentages.
 */
export function pollTotals(options: readonly PollOptionState[]): PollTotals {
  let totalVotes = 0
  const unique = new Set<UserId>()
  for (const option of options) {
    totalVotes += option.voters.length
    for (const voter of option.voters) unique.add(voter)
  }
  const byOption: Record<string, PollOptionTotals> = {}
  for (const option of options) {
    const votes = option.voters.length
    const percent = totalVotes > 0 ? Math.round((votes / totalVotes) * 100) : 0
    byOption[option.id] = { votes, percent }
  }
  return {
    totalVotes,
    uniqueVoters: unique.size,
    byOption,
  }
}

interface DurationParts {
  days?: number
  hours?: number
  minutes?: number
  seconds?: number
}

interface IntlDurationFormatLike {
  format(duration: DurationParts): string
}

interface IntlWithDurationFormat {
  DurationFormat?: new (
    locales?: string | string[],
    options?: { style?: 'long' | 'short' | 'narrow' | 'digital' },
  ) => IntlDurationFormatLike
}

function formatDateTime(ms: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString()
  }
}

function formatRemainingDuration(parts: DurationParts): string {
  const DurationFormatCtor = (Intl as IntlWithDurationFormat).DurationFormat
  if (typeof DurationFormatCtor === 'function') {
    try {
      return new DurationFormatCtor(undefined, { style: 'short' }).format(parts)
    } catch {
      // Fall through to compact unit fallback.
    }
  }
  const tokens: string[] = []
  if (parts.days) tokens.push(`${parts.days}d`)
  if (parts.hours) tokens.push(`${parts.hours}h`)
  if (parts.minutes) tokens.push(`${parts.minutes}m`)
  if (parts.seconds) tokens.push(`${parts.seconds}s`)
  return tokens.join(' ') || '0s'
}

/**
 * FR-POLL-012: format a poll deadline relative to `now` using
 * `Intl.DateTimeFormat` and `Intl.DurationFormat` (with a compact fallback).
 */
export function formatPollDeadline(
  deadline: string,
  now: number = Date.now(),
): FormattedPollDeadline {
  const ms = parsePollDeadlineMs(deadline)
  if (ms === null) return { label: '', expired: false }
  const dateText = formatDateTime(ms)
  if (ms <= now) {
    return { label: `Ended ${dateText}`, expired: true }
  }
  const remainingSeconds = Math.max(1, Math.ceil((ms - now) / 1000))
  const days = Math.floor(remainingSeconds / 86_400)
  const hours = Math.floor((remainingSeconds % 86_400) / 3_600)
  const minutes = Math.floor((remainingSeconds % 3_600) / 60)
  const parts: DurationParts =
    days > 0
      ? { days, ...(hours > 0 ? { hours } : {}) }
      : hours > 0
        ? { hours, ...(minutes > 0 ? { minutes } : {}) }
        : remainingSeconds >= 60
          ? { minutes: Math.max(1, minutes) }
          : { seconds: remainingSeconds }
  const durationText = formatRemainingDuration(parts)
  return {
    label: `Closes in ${durationText} · ${dateText}`,
    expired: false,
  }
}

/**
 * FR-POLL-002: initial child `poll_option` blocks for a newly inserted `poll`
 * block (two default options when `labels` is omitted or empty).
 */
export function newPollChildBlocks(
  pollId: SectionId,
  labels?: readonly string[],
): NewPageBlock[] {
  const chosen =
    labels && labels.length > 0 ? labels : DEFAULT_POLL_OPTION_LABELS
  return chosen.map((label) => ({
    block: {
      id: newSectionId(),
      type: POLL_OPTION_BLOCK_TYPE,
      label,
    },
    parent: pollId,
  }))
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Format an ISO-8601 deadline string as a local `YYYY-MM-DDTHH:mm` value for
 * `<input type="datetime-local">`, or `''` when absent/invalid.
 */
export function pollDeadlineToLocalInput(deadline: string | undefined): string {
  if (!deadline) return ''
  const ms = parsePollDeadlineMs(deadline)
  if (ms === null) return ''
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/**
 * Convert a `<input type="datetime-local">` value (`YYYY-MM-DDTHH:mm`) to a
 * canonical UTC ISO-8601 timestamp string, or `undefined` when empty/invalid.
 */
export function localInputToPollDeadline(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const ms = parsePollDeadlineMs(trimmed)
  if (ms === null) return undefined
  return new Date(ms).toISOString()
}
