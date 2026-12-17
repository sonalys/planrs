import {
  scheduleFromTrigger,
  WEEK_ORDER,
  weekdayName,
  WORKING_DAYS,
} from '@/lib/models/automations/automations'
import {
  newSectionId,
  type SectionId,
  trySectionId,
  tryUserId,
  type UserId,
} from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'

export const RECURRING_TASK_BLOCK_TYPE = 'recurring_task' as const
export const RECURRING_COMPLETION_BLOCK_TYPE = 'recurring_completion' as const
export const RECURRING_REMINDER_TITLE = 'Task Reminder'

export function formatRecurringDueNotificationBody(taskTitle: string): string {
  const trimmed = taskTitle.trim()
  if (trimmed === '') return 'Recurring task is due'
  const lower = trimmed.toLowerCase()
  if (
    lower === 'task' ||
    lower.endsWith(' task') ||
    lower.endsWith('-task') ||
    lower.endsWith('_task')
  ) {
    return `${trimmed} is due`
  }
  return `${trimmed} task is due`
}

export const MAX_RECURRING_TITLE_LENGTH = 120
export const MAX_RECURRING_TASK_TITLE_LENGTH = 200
export const MAX_ROTATE_AFTER = 1000
const MAX_SCHEDULE_MINUTES = 525_600

const MINUTE_MS = 60_000
const DAY_MINUTES = 1440
const WEEK_MINUTES = 10_080

export type RecurringScheduleMode = 'fixed' | 'after_completion'
export type RecurringRotationMode = 'unassigned' | 'rotate' | 'random'
export type RecurringPoolMode = 'include' | 'exclude'
export type RecurringIntervalUnit = 'minutes' | 'hours' | 'days' | 'weeks'
export type RecurringTaskStatus = 'overdue' | 'due' | 'upcoming' | 'done'

export interface RecurringBlockConfig {
  title?: string
}

export interface RecurringSchedule {
  every_minutes?: number
  cron?: string
  time_zone?: string
}

export interface RecurringCompletionState {
  id: SectionId
  count: number
  completedBy: UserId
  completedAt: string
  completedAtMs: number
  scheduledFor?: string
  scheduledForMs?: number
  conflictCount: number
}

export interface RecurringTaskState {
  id: SectionId
  title: string
  schedule: RecurringSchedule
  scheduleMode: RecurringScheduleMode
  rotationMode: RecurringRotationMode
  poolMode: RecurringPoolMode
  assignees: UserId[]
  rotateAfter: number
  rotationSeed: number
  createdAt: string
  createdAtMs: number
  completions: RecurringCompletionState[]
}

export interface RecurringTaskInput {
  title: string
  schedule: RecurringSchedule
  scheduleMode: RecurringScheduleMode
  rotationMode: RecurringRotationMode
  poolMode?: RecurringPoolMode
  assignees: UserId[]
  rotateAfter: number
  rotationSeed?: number
}

export interface RecurringClipboardCompletion {
  count: number
  completedBy: UserId
  completedAt: string
  scheduledFor?: string
}

export interface RecurringClipboardTask {
  title: string
  schedule: RecurringSchedule
  scheduleMode: RecurringScheduleMode
  rotationMode: RecurringRotationMode
  poolMode?: RecurringPoolMode
  assignees: UserId[]
  rotateAfter: number
  rotationSeed: number
  createdAt: string
  completions: RecurringClipboardCompletion[]
}

export interface RecurringClipboardConfig {
  config: RecurringBlockConfig
  tasks: RecurringClipboardTask[]
}

export type ScheduleNextOccurrenceFn = (
  schedule: RecurringSchedule,
  anchorMs: number,
  afterMs: number,
) => number | null

export interface RecurringAssigneeResult {
  currentAssignee: UserId | null
  nextAssignee: UserId | null
  turnIndex: number
  turnTotal: number
  eligibleAssignees: UserId[]
  ineligibleAssignees: UserId[]
}

export interface RecurringTaskEvaluation extends RecurringAssigneeResult {
  completedCount: number
  nextCount: number
  lastCompletion: RecurringCompletionState | null
  dueAtMs: number | null
  status: RecurringTaskStatus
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTimestampMs(value: unknown): { iso: string; ms: number } | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return null
  return { iso: trimmed, ms }
}

function deterministicHash(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function defaultRecurringSchedule(
  timeZone: string = defaultTimeZone(),
): RecurringSchedule {
  return { cron: '0 9 * * 1,4', time_zone: timeZone }
}

export function parseRecurringConfig(
  raw: unknown,
): RecurringBlockConfig | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.title !== 'string') return {}
  const trimmed = raw.title.trim()
  if (trimmed === '') return {}
  const title =
    trimmed.length > MAX_RECURRING_TITLE_LENGTH
      ? Array.from(trimmed).slice(0, MAX_RECURRING_TITLE_LENGTH).join('').trim()
      : trimmed
  return title === '' ? {} : { title }
}

export function parseRecurringSchedule(raw: unknown): RecurringSchedule | null {
  if (!isRecord(raw)) return null
  const hasEvery = typeof raw.every_minutes === 'number'
  const hasCron = typeof raw.cron === 'string'
  if (hasEvery && !hasCron) {
    const minutes = raw.every_minutes as number
    if (
      !Number.isInteger(minutes) ||
      minutes < 1 ||
      minutes > MAX_SCHEDULE_MINUTES
    ) {
      return null
    }
    return { every_minutes: minutes }
  }
  if (hasCron && !hasEvery) {
    const cron = (raw.cron as string).trim()
    if (cron === '' || cron.length > 120) return null
    if (cron.split(/\s+/).length !== 5) return null
    const rawZone =
      typeof raw.time_zone === 'string' ? raw.time_zone.trim() : 'UTC'
    const timeZone =
      rawZone !== '' &&
      rawZone.length <= 64 &&
      /^[A-Za-z0-9/_+-]+$/.test(rawZone)
        ? rawZone
        : 'UTC'
    return { cron, time_zone: timeZone }
  }
  return null
}

export function parseScheduleMode(raw: unknown): RecurringScheduleMode {
  return raw === 'after_completion' ? 'after_completion' : 'fixed'
}

export function parseRotationMode(raw: unknown): RecurringRotationMode {
  if (raw === 'rotate' || raw === 'random' || raw === 'unassigned') return raw
  return 'unassigned'
}

export function parsePoolMode(raw: unknown): RecurringPoolMode {
  return raw === 'exclude' ? 'exclude' : 'include'
}

export function parseAssignees(raw: unknown): UserId[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<UserId>()
  const assignees: UserId[] = []
  for (const item of raw) {
    const id = tryUserId(item)
    if (!id || seen.has(id)) continue
    seen.add(id)
    assignees.push(id)
  }
  return assignees
}

export function parseRotateAfter(raw: unknown): number {
  if (
    typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= 1 &&
    raw <= MAX_ROTATE_AFTER
  ) {
    return raw
  }
  return 1
}

export function normalizeRecurringTaskInput(
  raw: RecurringTaskInput,
): RecurringTaskInput | null {
  const title = raw.title.trim()
  if (title === '' || title.length > MAX_RECURRING_TASK_TITLE_LENGTH) {
    return null
  }
  const schedule = parseRecurringSchedule(raw.schedule)
  if (!schedule) return null
  const scheduleMode = parseScheduleMode(raw.scheduleMode)
  const rotationMode = parseRotationMode(raw.rotationMode)
  const poolMode =
    rotationMode === 'unassigned' ? 'include' : parsePoolMode(raw.poolMode)
  const assignees =
    rotationMode === 'unassigned' ? [] : parseAssignees(raw.assignees)
  const rotateAfter = parseRotateAfter(raw.rotateAfter)
  const rotationSeed =
    typeof raw.rotationSeed === 'number' &&
    Number.isInteger(raw.rotationSeed) &&
    raw.rotationSeed >= 0
      ? raw.rotationSeed
      : undefined
  return {
    title,
    schedule,
    scheduleMode,
    rotationMode,
    poolMode,
    assignees,
    rotateAfter,
    ...(rotationSeed !== undefined ? { rotationSeed } : {}),
  }
}

export function isRecurringTaskBlock(block: CoreBlock): boolean {
  return block.type === RECURRING_TASK_BLOCK_TYPE
}

export function isRecurringCompletionBlock(block: CoreBlock): boolean {
  return block.type === RECURRING_COMPLETION_BLOCK_TYPE
}

function parseCompletionBlock(
  block: CoreBlock,
): RecurringCompletionState | null {
  if (!isRecurringCompletionBlock(block)) return null
  const id = trySectionId(block.id)
  if (!id) return null
  const count = block.count
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
    return null
  }
  const completedBy = tryUserId(block.completedBy)
  if (!completedBy) return null
  const completed = parseTimestampMs(block.completedAt)
  if (!completed) return null
  const scheduled = parseTimestampMs(block.scheduledFor)
  return {
    id,
    count,
    completedBy,
    completedAt: completed.iso,
    completedAtMs: completed.ms,
    ...(scheduled
      ? { scheduledFor: scheduled.iso, scheduledForMs: scheduled.ms }
      : {}),
    conflictCount: 0,
  }
}

function isEarlierCompletion(
  candidate: RecurringCompletionState,
  incumbent: RecurringCompletionState,
): boolean {
  if (candidate.completedAtMs !== incumbent.completedAtMs) {
    return candidate.completedAtMs < incumbent.completedAtMs
  }
  return candidate.id < incumbent.id
}

export function resolveRecurringCompletions(
  blocks: readonly CoreBlock[],
): RecurringCompletionState[] {
  const byCount = new Map<number, RecurringCompletionState>()
  for (const block of blocks) {
    const candidate = parseCompletionBlock(block)
    if (!candidate) continue
    const incumbent = byCount.get(candidate.count)
    if (!incumbent) {
      byCount.set(candidate.count, candidate)
      continue
    }
    if (isEarlierCompletion(candidate, incumbent)) {
      byCount.set(candidate.count, {
        ...candidate,
        conflictCount: incumbent.conflictCount + 1,
      })
    } else {
      byCount.set(candidate.count, {
        ...incumbent,
        conflictCount: incumbent.conflictCount + 1,
      })
    }
  }
  return [...byCount.values()].sort((left, right) => left.count - right.count)
}

export function normalizeRecurringTask(
  block: CoreBlock,
  completionBlocks: readonly CoreBlock[],
): RecurringTaskState | null {
  if (!isRecurringTaskBlock(block)) return null
  const id = trySectionId(block.id)
  if (!id) return null
  const title = typeof block.title === 'string' ? block.title.trim() : ''
  const schedule =
    parseRecurringSchedule(block.schedule) ?? defaultRecurringSchedule('UTC')
  const scheduleMode = parseScheduleMode(block.scheduleMode)
  const rotationMode = parseRotationMode(block.rotationMode)
  const poolMode =
    rotationMode === 'unassigned' ? 'include' : parsePoolMode(block.poolMode)
  const assignees = parseAssignees(block.assignees)
  const rotateAfter = parseRotateAfter(block.rotateAfter)
  const rotationSeed =
    typeof block.rotationSeed === 'number' &&
    Number.isInteger(block.rotationSeed) &&
    block.rotationSeed >= 0
      ? block.rotationSeed
      : deterministicHash(id)
  const created = parseTimestampMs(block.createdAt) ?? {
    iso: new Date(0).toISOString(),
    ms: 0,
  }
  const completions = resolveRecurringCompletions(completionBlocks)
  return {
    id,
    title,
    schedule,
    scheduleMode,
    rotationMode,
    poolMode,
    assignees,
    rotateAfter,
    rotationSeed,
    createdAt: created.iso,
    createdAtMs: created.ms,
    completions,
  }
}

export function recurringTasksFromBlocks(
  taskBlocks: readonly CoreBlock[],
  inside?: Readonly<Record<string, readonly CoreBlock[]>>,
): RecurringTaskState[] {
  const tasks: RecurringTaskState[] = []
  for (const block of taskBlocks) {
    if (!isRecurringTaskBlock(block)) continue
    const task = normalizeRecurringTask(block, inside?.[block.id] ?? [])
    if (task) tasks.push(task)
  }
  return tasks
}

export function resolveEligibleAssignees(
  task: Pick<RecurringTaskState, 'rotationMode' | 'assignees'> & {
    poolMode?: RecurringPoolMode
  },
  writableUserIds?: readonly UserId[] | null,
): { eligible: UserId[]; ineligible: UserId[] } {
  if (task.rotationMode === 'unassigned') {
    return { eligible: [], ineligible: [] }
  }
  const poolMode = parsePoolMode(task.poolMode)
  if (poolMode === 'exclude') {
    if (writableUserIds == null) {
      return { eligible: [], ineligible: [] }
    }
    const excludedSet = new Set(task.assignees)
    const eligible = [...new Set(writableUserIds)]
      .filter((id) => !excludedSet.has(id))
      .sort()
    return { eligible, ineligible: [] }
  }
  if (writableUserIds == null) {
    return { eligible: [...task.assignees], ineligible: [] }
  }
  const writableSet = new Set(writableUserIds)
  if (task.assignees.length === 0) {
    return {
      eligible: [...writableSet].sort(),
      ineligible: [],
    }
  }
  const eligible: UserId[] = []
  const ineligible: UserId[] = []
  for (const id of task.assignees) {
    if (writableSet.has(id)) eligible.push(id)
    else ineligible.push(id)
  }
  return { eligible, ineligible }
}

export function resolveTaskAssignee(
  task: Pick<
    RecurringTaskState,
    'id' | 'rotationMode' | 'assignees' | 'rotateAfter' | 'rotationSeed'
  > & {
    poolMode?: RecurringPoolMode
    completions?: readonly Pick<RecurringCompletionState, 'completedBy'>[]
  },
  completedCount: number,
  writableUserIds?: readonly UserId[] | null,
): RecurringAssigneeResult {
  const { eligible: pool, ineligible } = resolveEligibleAssignees(
    task,
    writableUserIds,
  )
  if (task.rotationMode === 'unassigned' || pool.length === 0) {
    return {
      currentAssignee: null,
      nextAssignee: null,
      turnIndex: 0,
      turnTotal: 0,
      eligibleAssignees: pool,
      ineligibleAssignees: ineligible,
    }
  }
  const count = Math.max(0, Math.floor(completedCount))
  const rotateAfter = Math.max(1, task.rotateAfter)

  if (task.rotationMode === 'rotate') {
    if (task.completions && task.completions.length > 0) {
      const queue = [...pool]
      let streak = 0
      for (const completion of task.completions) {
        const actor = completion.completedBy
        const actorIndex = queue.indexOf(actor)
        if (actorIndex > 0) {
          queue.splice(actorIndex, 1)
          queue.push(actor)
        } else {
          streak += 1
          if (streak >= rotateAfter) {
            const head = queue.shift()
            if (head !== undefined) queue.push(head)
            streak = 0
          }
        }
      }
      const currentAssignee = queue[0] ?? null
      const nextAssignee =
        streak + 1 < rotateAfter
          ? currentAssignee
          : (queue[1] ?? queue[0] ?? null)
      return {
        currentAssignee,
        nextAssignee,
        turnIndex: streak + 1,
        turnTotal: rotateAfter,
        eligibleAssignees: queue,
        ineligibleAssignees: ineligible,
      }
    }
    const slot = Math.floor(count / rotateAfter)
    const nextSlot = Math.floor((count + 1) / rotateAfter)
    const turnIndex = (count % rotateAfter) + 1
    return {
      currentAssignee: pool[slot % pool.length] ?? null,
      nextAssignee: pool[nextSlot % pool.length] ?? null,
      turnIndex,
      turnTotal: rotateAfter,
      eligibleAssignees: pool,
      ineligibleAssignees: ineligible,
    }
  }

  const slot = Math.floor(count / rotateAfter)
  const nextSlot = Math.floor((count + 1) / rotateAfter)
  const turnIndex = (count % rotateAfter) + 1
  const pickRandom = (targetSlot: number): UserId | null => {
    const hash = deterministicHash(
      `${task.id}:${task.rotationSeed}:${targetSlot}`,
    )
    return pool[hash % pool.length] ?? null
  }
  return {
    currentAssignee: pickRandom(slot),
    nextAssignee: pickRandom(nextSlot),
    turnIndex,
    turnTotal: rotateAfter,
    eligibleAssignees: pool,
    ineligibleAssignees: ineligible,
  }
}

export function fallbackNextOccurrence(
  schedule: RecurringSchedule,
  anchorMs: number,
  afterMs: number,
): number | null {
  if (typeof schedule.every_minutes === 'number') {
    const step = schedule.every_minutes * MINUTE_MS
    if (!Number.isFinite(step) || step <= 0) return null
    const k =
      afterMs < anchorMs ? 1 : Math.floor((afterMs - anchorMs) / step) + 1
    return anchorMs + step * k
  }
  return null
}

export function evaluateRecurringTask(
  task: RecurringTaskState,
  nowMs: number = Date.now(),
  nextOccurrence: ScheduleNextOccurrenceFn = fallbackNextOccurrence,
  writableUserIds?: readonly UserId[] | null,
): RecurringTaskEvaluation {
  const lastCompletion = task.completions.at(-1) ?? null
  const completedCount = lastCompletion ? lastCompletion.count : 0
  const nextCount = completedCount + 1
  const assignee = resolveTaskAssignee(task, completedCount, writableUserIds)

  if (task.scheduleMode === 'after_completion') {
    if (!lastCompletion) {
      return {
        ...assignee,
        completedCount,
        nextCount,
        lastCompletion: null,
        dueAtMs: null,
        status: 'due',
      }
    }
    const dueAtMs = nextOccurrence(
      task.schedule,
      lastCompletion.completedAtMs,
      lastCompletion.completedAtMs,
    )
    if (dueAtMs === null || nowMs < dueAtMs) {
      return {
        ...assignee,
        completedCount,
        nextCount,
        lastCompletion,
        dueAtMs,
        status: 'done',
      }
    }
    return {
      ...assignee,
      completedCount,
      nextCount,
      lastCompletion,
      dueAtMs,
      status: nowMs - dueAtMs >= MINUTE_MS ? 'overdue' : 'due',
    }
  }

  const anchorMs = task.createdAtMs
  if (!lastCompletion) {
    const dueAtMs = nextOccurrence(task.schedule, anchorMs, anchorMs)
    if (dueAtMs === null) {
      return {
        ...assignee,
        completedCount,
        nextCount,
        lastCompletion: null,
        dueAtMs: null,
        status: 'due',
      }
    }
    if (nowMs < dueAtMs) {
      return {
        ...assignee,
        completedCount,
        nextCount,
        lastCompletion: null,
        dueAtMs,
        status: 'upcoming',
      }
    }
    return {
      ...assignee,
      completedCount,
      nextCount,
      lastCompletion: null,
      dueAtMs,
      status: nowMs - dueAtMs >= MINUTE_MS ? 'overdue' : 'due',
    }
  }

  const baselineMs = Math.max(
    lastCompletion.completedAtMs,
    lastCompletion.scheduledForMs ?? lastCompletion.completedAtMs,
  )
  const dueAtMs = nextOccurrence(task.schedule, anchorMs, baselineMs)
  if (dueAtMs === null || nowMs < dueAtMs) {
    return {
      ...assignee,
      completedCount,
      nextCount,
      lastCompletion,
      dueAtMs,
      status: 'done',
    }
  }
  return {
    ...assignee,
    completedCount,
    nextCount,
    lastCompletion,
    dueAtMs,
    status: nowMs - dueAtMs >= MINUTE_MS ? 'overdue' : 'due',
  }
}

export function intervalPartsFromMinutes(minutes: number): {
  every: string
  unit: RecurringIntervalUnit
} {
  if (minutes > 0 && minutes % WEEK_MINUTES === 0) {
    return { every: String(minutes / WEEK_MINUTES), unit: 'weeks' }
  }
  if (minutes > 0 && minutes % DAY_MINUTES === 0) {
    return { every: String(minutes / DAY_MINUTES), unit: 'days' }
  }
  if (minutes > 0 && minutes % 60 === 0) {
    return { every: String(minutes / 60), unit: 'hours' }
  }
  return { every: String(Math.max(1, minutes)), unit: 'minutes' }
}

export function intervalMinutesFromParts(
  everyRaw: string,
  unit: RecurringIntervalUnit,
): number {
  const every = Number(everyRaw)
  if (!Number.isInteger(every) || every < 1) return 0
  const factor =
    unit === 'weeks'
      ? WEEK_MINUTES
      : unit === 'days'
        ? DAY_MINUTES
        : unit === 'hours'
          ? 60
          : 1
  const total = every * factor
  return total <= MAX_SCHEDULE_MINUTES ? total : 0
}

function formatWeekdays(days: readonly number[]): string {
  const held = new Set(days.map((day) => day % 7))
  if (held.size === 0) return 'No days'
  if (held.size === 7) return 'Every day'
  if (
    held.size === WORKING_DAYS.length &&
    WORKING_DAYS.every((day) => held.has(day))
  ) {
    return 'Weekdays'
  }
  return WEEK_ORDER.filter((day) => held.has(day))
    .map(weekdayName)
    .join(', ')
}

export function recurringScheduleSummary(schedule: RecurringSchedule): string {
  if (typeof schedule.every_minutes === 'number') {
    const minutes = schedule.every_minutes
    if (minutes % WEEK_MINUTES === 0) {
      const weeks = minutes / WEEK_MINUTES
      return weeks === 1 ? 'Every week' : `Every ${weeks} weeks`
    }
    if (minutes % DAY_MINUTES === 0) {
      const days = minutes / DAY_MINUTES
      return days === 1 ? 'Every day' : `Every ${days} days`
    }
    if (minutes % 60 === 0) {
      const hours = minutes / 60
      return hours === 1 ? 'Every hour' : `Every ${hours} hours`
    }
    return minutes === 1 ? 'Every minute' : `Every ${minutes} min`
  }
  if (typeof schedule.cron === 'string') {
    const block = scheduleFromTrigger({
      kind: 'schedule',
      cron: schedule.cron,
      time_zone: schedule.time_zone ?? 'UTC',
    })
    switch (block.mode) {
      case 'daily':
        return `Daily · ${block.time}`
      case 'weekly':
        return `${formatWeekdays(block.days)} · ${block.time}`
      case 'monthly':
        return `${block.day === 'L' ? 'Last day monthly' : `Monthly (day ${block.day})`} · ${block.time}`
      default:
        return schedule.cron.trim()
    }
  }
  return 'Scheduled'
}

function formatDurationShort(parts: DurationParts): string {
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
  return tokens.join(' ') || '0m'
}

export function formatRelativeDue(
  dueAtMs: number,
  nowMs: number = Date.now(),
): string {
  const diffMs = dueAtMs - nowMs
  const absSeconds = Math.abs(diffMs) / 1000
  if (absSeconds < 60) return 'now'
  const totalMinutes = Math.round(absSeconds / 60)
  const days = Math.floor(totalMinutes / DAY_MINUTES)
  const hours = Math.floor((totalMinutes % DAY_MINUTES) / 60)
  const minutes = totalMinutes % 60
  const parts: DurationParts =
    days > 0
      ? { days, ...(hours > 0 ? { hours } : {}) }
      : hours > 0
        ? { hours, ...(minutes > 0 ? { minutes } : {}) }
        : { minutes: Math.max(1, minutes) }
  const text = formatDurationShort(parts)
  return diffMs < 0 ? `${text} ago` : `in ${text}`
}

export function formatDueDateTime(
  ms: number,
  timeZone?: string,
  nowMs: number = Date.now(),
): string {
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  const sameYear = (zone?: string): boolean => {
    try {
      const fmt = new Intl.DateTimeFormat('en', {
        year: 'numeric',
        timeZone: zone,
      })
      return fmt.format(ms) === fmt.format(nowMs)
    } catch {
      return date.getFullYear() === new Date(nowMs).getFullYear()
    }
  }
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(sameYear(timeZone) ? {} : { year: 'numeric' }),
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      ...options,
      ...(timeZone ? { timeZone } : {}),
    }).format(date)
  } catch {
    return new Intl.DateTimeFormat(undefined, options).format(date)
  }
}

const relativeFormatter =
  typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function'
    ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
    : null

const shortDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
})

const shortDateYearFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})

const fullDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

export function formatCompletionRelative(
  completedAtMs: number,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(completedAtMs)) return ''
  const diffMs = completedAtMs - nowMs
  const absSeconds = Math.abs(diffMs) / 1000
  if (absSeconds < 45) return 'Just now'
  const absMinutes = Math.round(absSeconds / 60)
  if (absMinutes < 60 && relativeFormatter) {
    const minutes = Math.round(diffMs / MINUTE_MS) || (diffMs <= 0 ? -1 : 1)
    return relativeFormatter.format(minutes, 'minute')
  }
  const absHours = Math.round(absSeconds / 3600)
  if (absHours < 24 && relativeFormatter) {
    const hours = Math.round(diffMs / 3_600_000) || (diffMs <= 0 ? -1 : 1)
    return relativeFormatter.format(hours, 'hour')
  }
  const absDays = Math.round(absSeconds / 86_400)
  if (absDays < 7 && relativeFormatter) {
    const days = Math.round(diffMs / 86_400_000) || (diffMs <= 0 ? -1 : 1)
    return relativeFormatter.format(days, 'day')
  }
  const date = new Date(completedAtMs)
  return date.getFullYear() === new Date(nowMs).getFullYear()
    ? shortDateFormatter.format(date)
    : shortDateYearFormatter.format(date)
}

export function formatCompletionFull(completedAtMs: number): string {
  if (!Number.isFinite(completedAtMs)) return ''
  return fullDateTimeFormatter.format(new Date(completedAtMs))
}

export function sortEvaluatedRecurringTasks<
  T extends {
    task: RecurringTaskState
    evaluation: RecurringTaskEvaluation
  },
>(
  rows: readonly T[],
  currentUserId: UserId | null,
  nowMs: number = Date.now(),
): T[] {
  const bucketOf = (row: T): number => {
    const assignee = row.evaluation.currentAssignee
    if (assignee === null) return 0
    if (currentUserId !== null && assignee === currentUserId) return 0
    return 1
  }
  const timeOf = (row: T): number => {
    if (row.evaluation.dueAtMs !== null) return row.evaluation.dueAtMs
    return row.evaluation.status === 'done' ? Number.POSITIVE_INFINITY : nowMs
  }
  return rows
    .map((row, index) => ({
      row,
      index,
      bucket: bucketOf(row),
      time: timeOf(row),
    }))
    .sort((left, right) => {
      if (left.bucket !== right.bucket) return left.bucket - right.bucket
      if (left.time !== right.time) return left.time - right.time
      return left.index - right.index
    })
    .map((entry) => entry.row)
}

export function newRecurringTaskBlock(
  input: RecurringTaskInput,
  nowMs: number = Date.now(),
): { id: SectionId; block: CoreBlock } {
  const id = newSectionId()
  const rotationSeed =
    input.rotationSeed ??
    deterministicHash(`${id}:${Math.floor(Math.random() * 1_000_000_000)}`)
  const poolMode =
    input.rotationMode === 'unassigned'
      ? 'include'
      : parsePoolMode(input.poolMode)
  return {
    id,
    block: {
      id,
      type: RECURRING_TASK_BLOCK_TYPE,
      title: input.title,
      schedule: input.schedule,
      scheduleMode: input.scheduleMode,
      rotationMode: input.rotationMode,
      ...(poolMode === 'exclude' ? { poolMode } : {}),
      assignees: input.assignees,
      rotateAfter: input.rotateAfter,
      rotationSeed,
      createdAt: new Date(nowMs).toISOString(),
    },
  }
}
