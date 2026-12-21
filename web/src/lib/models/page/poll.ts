import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  type DocumentId,
  newSectionId,
  type SectionId,
  type UserId,
} from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import { requireWasmBridge } from '@/lib/models/wasmBridge'

export const POLL_OPTION_BLOCK_TYPE = 'poll_option' as const

export const POLL_VOTE_FIELD_PREFIX = 'vote:' as const

export const DEFAULT_POLL_OPTION_LABELS = ['Option 1', 'Option 2'] as const

export interface PollDeadlineReference {
  $ref: DocumentId
  property: string
}

export interface PollBlockConfig {
  question: string
  multiple?: boolean
  deadline?: string
  deadlineRef?: PollDeadlineReference
  closed?: boolean
}

export interface ParsedPollDeadline {
  ms: number

  dateOnly: boolean

  calendarDate?: { year: number; month: number; day: number }

  iso: string
}

export interface PollOptionState {
  id: SectionId
  label: string
  voters: UserId[]
}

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

const LOCAL_INPUT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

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

export function parsePollDeadlineReference(
  raw: unknown,
): PollDeadlineReference | undefined {
  const json = JSON.stringify(raw)
  if (json === undefined) return undefined
  return (
    (JSON.parse(
      requireWasmBridge('parsePollDeadlineReference').parsePollDeadlineReference(
        json,
      ),
    ) as PollDeadlineReference | null) ?? undefined
  )
}

export function parsePollDeadline(value: unknown): ParsedPollDeadline | null {
  if (typeof value !== 'string') return null
  return JSON.parse(
    requireWasmBridge('parsePollDeadline').parsePollDeadline(value),
  ) as ParsedPollDeadline | null
}

export function parsePollDeadlineMs(value: unknown): number | null {
  return parsePollDeadline(value)?.ms ?? null
}

export function parsePollConfig(raw: unknown): PollBlockConfig | undefined {
  const json = JSON.stringify(raw)
  if (json === undefined) return undefined
  return (
    (JSON.parse(
      requireWasmBridge('parsePollConfig').parsePollConfig(json),
    ) as PollBlockConfig | null) ?? undefined
  )
}

export function pollVoteFieldKey(userId: UserId): string {
  return `${POLL_VOTE_FIELD_PREFIX}${userId}`
}

export function isPollOptionBlock(block: CoreBlock): boolean {
  return block.type === POLL_OPTION_BLOCK_TYPE
}

export function normalizePollOption(block: CoreBlock): PollOptionState {
  return JSON.parse(
    requireWasmBridge('normalizePollOption').normalizePollOption(
      JSON.stringify(block),
    ),
  ) as PollOptionState
}

export function pollOptionsFromBlocks(
  blocks: readonly CoreBlock[],
): PollOptionState[] {
  return JSON.parse(
    requireWasmBridge('pollOptionsFromBlocks').pollOptionsFromBlocks(
      JSON.stringify(blocks),
    ),
  ) as PollOptionState[]
}

export function effectivePollDeadline(
  poll: PollBlockConfig,
  resolvedDeadline?: string | null,
): string | undefined {
  return requireWasmBridge('effectivePollDeadline').effectivePollDeadline(
    JSON.stringify(poll),
    resolvedDeadline ?? undefined,
  )
}

export function isPollClosed(
  poll: PollBlockConfig,
  now: number = Date.now(),
  resolvedDeadline?: string | null,
): boolean {
  return requireWasmBridge('isPollClosed').isPollClosed(
    JSON.stringify(poll),
    now,
    resolvedDeadline ?? undefined,
  )
}

export function pollTotals(options: readonly PollOptionState[]): PollTotals {
  return JSON.parse(
    requireWasmBridge('pollTotals').pollTotals(JSON.stringify(options)),
  ) as PollTotals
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
  const ms = utcEpochMs(calendarDate.year, calendarDate.month, calendarDate.day)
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
    } catch {}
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

export function pollDeadlineToLocalInput(deadline: string | undefined): string {
  if (!deadline) return ''
  const ms = parsePollDeadlineMs(deadline)
  if (ms === null) return ''
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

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
