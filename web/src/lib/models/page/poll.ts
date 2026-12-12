import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  type DocumentId,
  newSectionId,
  type SectionId,
  tryDocumentId,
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

/** Live property reference binding a poll's deadline to a page property (FR-POLL-016). */
export interface PollDeadlineReference {
  $ref: DocumentId
  property: string
}

/** Poll metadata stored under the `poll` key of a `poll` block (DR-0099). */
export interface PollBlockConfig {
  question: string
  multiple?: boolean
  deadline?: string
  deadlineRef?: PollDeadlineReference
  closed?: boolean
}

/** Parsed representation of a poll deadline string (FR-POLL-012, FR-POLL-018). */
export interface ParsedPollDeadline {
  /** Exact UTC epoch milliseconds when the poll closes (`ms <= now`). */
  ms: number
  /** True when parsed from a date-only `YYYY-MM-DD` value. */
  dateOnly: boolean
  /** Calendar date parts when `dateOnly` is true (formatted in UTC without local-zone drift). */
  calendarDate?: { year: number; month: number; day: number }
  /** Canonical UTC ISO-8601 timestamp string for `ms`. */
  iso: string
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

const MAX_POLL_REF_PROPERTY_LENGTH = 256

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:(Z|z)|([+-])(\d{2}):(\d{2}))?$/
const LOCAL_INPUT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function daysInMonth(year: number, month: number): number {
  const date = new Date(0)
  date.setUTCFullYear(year, month, 0)
  return date.getUTCDate()
}

function utcEpochMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): number {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, millisecond)
  return date.getTime()
}

/**
 * FR-POLL-015, FR-POLL-016: tolerantly validate a `PollDeadlineReference`
 * (`{ $ref: DocumentId, property: string }`), matching `MapLocationReference`.
 */
export function parsePollDeadlineReference(
  raw: unknown,
): PollDeadlineReference | undefined {
  if (!isRecord(raw)) return undefined
  const id = tryDocumentId(raw.$ref)
  if (!id || typeof raw.property !== 'string') return undefined
  const property = raw.property.trim()
  if (
    property === '' ||
    property.length > MAX_POLL_REF_PROPERTY_LENGTH ||
    /\p{Cc}/u.test(property)
  ) {
    return undefined
  }
  return { $ref: id, property }
}

/**
 * Parse a poll deadline string deterministically in UTC (DR-0067, FR-POLL-015,
 * FR-POLL-018), rejecting malformed strings and impossible calendar dates:
 * - Date-only `YYYY-MM-DD` expires at the end of that UTC calendar day, i.e.
 *   `(YYYY-MM-DD + 1 day)T00:00:00.000Z`.
 * - Timezone-aware ISO-8601 / RFC 3339 date-time expires at its exact UTC
 *   millisecond instant.
 * - Timezone-naive ISO-8601 date-time (`T` or space separator) is interpreted
 *   deterministically as UTC.
 */
export function parsePollDeadline(value: unknown): ParsedPollDeadline | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null

  const dateMatch = DATE_ONLY_PATTERN.exec(trimmed)
  if (dateMatch) {
    const year = Number(dateMatch[1])
    const month = Number(dateMatch[2])
    const day = Number(dateMatch[3])
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
      return null
    }
    const ms = utcEpochMs(year, month, day + 1)
    if (!Number.isFinite(ms)) return null
    return {
      ms,
      dateOnly: true,
      calendarDate: { year, month, day },
      iso: new Date(ms).toISOString(),
    }
  }

  const match = ISO_DATETIME_PATTERN.exec(trimmed)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  const msPart =
    match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, '0'))
  const tzSign = match[9]
  const tzHour = match[10] === undefined ? 0 : Number(match[10])
  const tzMinute = match[11] === undefined ? 0 : Number(match[11])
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
  let ms = utcEpochMs(year, month, day, hour, minute, second, msPart)
  if (tzSign !== undefined) {
    const offsetMs = (tzHour * 60 + tzMinute) * 60_000
    ms += tzSign === '+' ? -offsetMs : offsetMs
  }
  if (!Number.isFinite(ms)) return null
  return {
    ms,
    dateOnly: false,
    iso: new Date(ms).toISOString(),
  }
}

/**
 * Parse a valid date or ISO-8601 date-time deadline string into UTC epoch
 * milliseconds (DR-0067, FR-POLL-015, FR-POLL-018).
 */
export function parsePollDeadlineMs(value: unknown): number | null {
  return parsePollDeadline(value)?.ms ?? null
}

/**
 * DR-0067, FR-POLL-015, FR-POLL-018: tolerantly normalize a poll block's `poll`
 * record. Never throws; accepts an empty question string, gives valid
 * `deadlineRef` strict precedence over static `deadline`, and drops invalid
 * optional fields without mutating the stored record.
 */
export function parsePollConfig(raw: unknown): PollBlockConfig | undefined {
  if (!isRecord(raw)) return undefined
  const question = typeof raw.question === 'string' ? raw.question : ''
  const deadlineRef = parsePollDeadlineReference(raw.deadlineRef)
  const deadline =
    !deadlineRef &&
    typeof raw.deadline === 'string' &&
    parsePollDeadlineMs(raw.deadline) !== null
      ? raw.deadline.trim()
      : undefined
  return {
    question,
    ...(raw.multiple === true ? { multiple: true } : {}),
    ...(deadline !== undefined ? { deadline } : {}),
    ...(deadlineRef !== undefined ? { deadlineRef } : {}),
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
 * FR-POLL-018: resolve the effective deadline string for `poll`. When
 * `poll.deadlineRef` is present it is the authoritative source (never falling
 * back to any static `deadline`), returning `resolvedDeadline` only when it
 * parses as a valid date or date-time.
 */
export function effectivePollDeadline(
  poll: PollBlockConfig,
  resolvedDeadline?: string | null,
): string | undefined {
  if (poll.deadlineRef) {
    return typeof resolvedDeadline === 'string' &&
      parsePollDeadlineMs(resolvedDeadline) !== null
      ? resolvedDeadline.trim()
      : undefined
  }
  return poll.deadline
}

/**
 * FR-POLL-012, FR-POLL-013, FR-POLL-018: whether voting is locked on `poll` at
 * `now`, either because it was manually closed or because its effective
 * deadline (linked or static) has passed. Missing, invalid, redacted, or
 * offline-unavailable linked deadlines leave voting open unless `closed` is
 * `true`.
 */
export function isPollClosed(
  poll: PollBlockConfig,
  now: number = Date.now(),
  resolvedDeadline?: string | null,
): boolean {
  if (poll.closed === true) return true
  const deadline = effectivePollDeadline(poll, resolvedDeadline)
  if (deadline !== undefined) {
    const deadlineMs = parsePollDeadlineMs(deadline)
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

function formatUtcCalendarDate(calendarDate: {
  year: number
  month: number
  day: number
}): string {
  const ms = utcEpochMs(
    calendarDate.year,
    calendarDate.month,
    calendarDate.day,
  )
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeZone: 'UTC',
    }).format(new Date(ms))
  } catch {
    return `${String(calendarDate.year).padStart(4, '0')}-${pad2(calendarDate.month)}-${pad2(calendarDate.day)}`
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

function formatCountdown(remainingMs: number): string {
  const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000))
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
  return formatRemainingDuration(parts)
}

/**
 * FR-POLL-012, FR-POLL-018: format a poll deadline relative to `now` using
 * `Intl.DateTimeFormat` and `Intl.DurationFormat` (with a compact fallback).
 * Date-only deadlines format their calendar date in UTC to prevent local
 * timezone date drift.
 */
export function formatPollDeadline(
  deadline: string,
  now: number = Date.now(),
): FormattedPollDeadline {
  const parsed = parsePollDeadline(deadline)
  if (!parsed) return { label: '', expired: false }
  const { ms } = parsed
  if (parsed.dateOnly && parsed.calendarDate) {
    const utcDateText = formatUtcCalendarDate(parsed.calendarDate)
    if (ms <= now) {
      return { label: `Ended ${utcDateText} (UTC)`, expired: true }
    }
    return {
      label: `Closes in ${formatCountdown(ms - now)} · End of ${utcDateText} (UTC)`,
      expired: false,
    }
  }
  const dateText = formatDateTime(ms)
  if (ms <= now) {
    return { label: `Ended ${dateText}`, expired: true }
  }
  return {
    label: `Closes in ${formatCountdown(ms - now)} · ${dateText}`,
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
 * Convert a `<input type="datetime-local">` value (`YYYY-MM-DDTHH:mm` or
 * `YYYY-MM-DDTHH:mm:ss`) interpreted in the browser's local wall-clock time
 * zone to a canonical UTC ISO-8601 timestamp string, or `undefined` when
 * empty/invalid. Explicit-offset ISO timestamps are also accepted unchanged.
 */
export function localInputToPollDeadline(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const localMatch = LOCAL_INPUT_PATTERN.exec(trimmed)
  if (localMatch) {
    const year = Number(localMatch[1])
    const month = Number(localMatch[2])
    const day = Number(localMatch[3])
    const hour = Number(localMatch[4])
    const minute = Number(localMatch[5])
    const second = localMatch[6] === undefined ? 0 : Number(localMatch[6])
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > daysInMonth(year, month) ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return undefined
    }
    const localDate = new Date(0)
    localDate.setFullYear(year, month - 1, day)
    localDate.setHours(hour, minute, second, 0)
    const ms = localDate.getTime()
    return Number.isFinite(ms) ? localDate.toISOString() : undefined
  }
  return parsePollDeadline(trimmed)?.iso
}
