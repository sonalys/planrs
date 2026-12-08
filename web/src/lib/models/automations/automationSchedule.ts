/**
 * Automation schedule blocks, cron preset encoding/decoding, weekday/date
 * formatting, and validation (DR-0064, `FR-AUTO-069`, `FR-AUTO-070`).
 */

import type { ScheduleTrigger } from './automationTypes'

export type ScheduleUnit = 'minutes' | 'hours' | 'days'

const UNIT_MINUTES: Record<ScheduleUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
}

/** How the editor builds a schedule (FR-AUTO-070). */
export type ScheduleMode =
  | 'interval'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'once'
  | 'cron'

/**
 * A schedule as the editor holds it: one way of building it, with that
 * way's fields (FR-AUTO-070). All but the interval run in an IANA time
 * zone. A time is `HH:MM`, a date `YYYY-MM-DD`, a day of the week 0
 * (Sunday) to 6 (Saturday), and a day of the month `1`–`31` or `L`, its
 * last. Every day, the days of a week, and a day of a month are stored as
 * cron patterns (DR-0064).
 */
export type ScheduleBlock = { kind: 'schedule' } & (
  | { mode: 'interval'; every: string; unit: ScheduleUnit }
  | { mode: 'daily'; time: string; time_zone: string }
  | { mode: 'weekly'; days: number[]; time: string; time_zone: string }
  | { mode: 'monthly'; day: string; time: string; time_zone: string }
  | { mode: 'once'; date: string; time: string; time_zone: string }
  | { mode: 'cron'; cron: string; time_zone: string }
)

/** Reads an interval back in the largest unit it fills. */
function intervalBlock(minutes: number): ScheduleBlock {
  if (minutes > 0 && minutes % UNIT_MINUTES.days === 0)
    return {
      kind: 'schedule',
      mode: 'interval',
      every: String(minutes / UNIT_MINUTES.days),
      unit: 'days',
    }
  if (minutes > 0 && minutes % UNIT_MINUTES.hours === 0)
    return {
      kind: 'schedule',
      mode: 'interval',
      every: String(minutes / UNIT_MINUTES.hours),
      unit: 'hours',
    }
  return {
    kind: 'schedule',
    mode: 'interval',
    every: String(minutes),
    unit: 'minutes',
  }
}

/** The minutes an interval runs every; 0 when it says none. */
export function scheduleMinutes(block: {
  every: string
  unit: ScheduleUnit
}): number {
  const every = Number(block.every)
  return Number.isInteger(every) && every > 0
    ? every * UNIT_MINUTES[block.unit]
    : 0
}

/** The writer's time zone, which a new schedule starts in (FR-AUTO-070). */
function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** A new schedule: every day at 09:00, in the writer's time zone. */
export function newScheduleBlock(
  timeZone: string = localTimeZone(),
): ScheduleBlock {
  return { kind: 'schedule', mode: 'daily', time: '09:00', time_zone: timeZone }
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** The hour and minute of a `HH:MM` time, or `null` when it is none. */
function timeParts(time: string): { hour: number; minute: number } | null {
  const match = TIME.exec(time)
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null
}

/** Days of the week as cron writes them: in order, three or more in a row as a range. */
function dayList(days: readonly number[]): string {
  const sorted = [...new Set(days)]
    .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    .sort((left, right) => left - right)
  const parts: string[] = []
  for (let start = 0; start < sorted.length; ) {
    let end = start
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1)
      end += 1
    if (end - start >= 2) parts.push(`${sorted[start]}-${sorted[end]}`)
    else for (let at = start; at <= end; at += 1) parts.push(String(sorted[at]))
    start = end + 1
  }
  return parts.join(',')
}

/** The days a cron day-of-week field names (7 is Sunday too), or `null`. */
function readDayList(field: string): number[] | null {
  const days = new Set<number>()
  for (const part of field.split(',')) {
    const match = /^([0-7])(?:-([0-7]))?$/.exec(part)
    if (!match) return null
    const from = Number(match[1])
    const to = match[2] === undefined ? from : Number(match[2])
    if (to < from) return null
    for (let day = from; day <= to; day += 1) days.add(day % 7)
  }
  return [...days].sort((left, right) => left - right)
}

type PresetBlock = Extract<
  ScheduleBlock,
  { mode: 'daily' | 'weekly' | 'monthly' }
>

/** The cron pattern a preset is stored as; empty without a time. */
function presetCron(block: PresetBlock): string {
  const time = timeParts(block.time)
  if (!time) return ''
  const at = `${time.minute} ${time.hour}`
  switch (block.mode) {
    case 'daily':
      return `${at} * * *`
    case 'weekly':
      return `${at} * * ${dayList(block.days)}`
    case 'monthly':
      return `${at} ${block.day} * *`
  }
}

const pad = (value: string): string => value.padStart(2, '0')

/**
 * The preset a stored cron pattern is, when the editor writes exactly that
 * pattern for it (DR-0064); `null` for any other pattern.
 */
function presetFromCron(pattern: string, timeZone: string): PresetBlock | null {
  const fields = pattern.split(' ')
  if (fields.length !== 5) return null
  const [minute, hour, day, month, weekday] = fields
  if (
    !/^([1-5]?\d)$/.test(minute) ||
    !/^(1?\d|2[0-3])$/.test(hour) ||
    month !== '*'
  )
    return null
  const time = `${pad(hour)}:${pad(minute)}`
  let block: PresetBlock | null = null
  if (day === '*' && weekday === '*')
    block = { kind: 'schedule', mode: 'daily', time, time_zone: timeZone }
  else if (day === '*') {
    const days = readDayList(weekday)
    if (days && days.length > 0)
      block = {
        kind: 'schedule',
        mode: 'weekly',
        days,
        time,
        time_zone: timeZone,
      }
  } else if (weekday === '*' && /^([1-9]|[12]\d|3[01]|L)$/.test(day))
    block = {
      kind: 'schedule',
      mode: 'monthly',
      day,
      time,
      time_zone: timeZone,
    }
  return block && presetCron(block) === pattern ? block : null
}

/** How the editor shows a stored schedule (FR-AUTO-070). */
export function scheduleFromTrigger(trigger: ScheduleTrigger): ScheduleBlock {
  if (typeof trigger.every_minutes === 'number')
    return intervalBlock(trigger.every_minutes)
  const zone = trigger.time_zone ?? ''
  if (typeof trigger.cron === 'string')
    return (
      presetFromCron(trigger.cron, zone) ?? {
        kind: 'schedule',
        mode: 'cron',
        cron: trigger.cron,
        time_zone: zone,
      }
    )
  if (typeof trigger.at === 'string') {
    const split = trigger.at.indexOf('T')
    return {
      kind: 'schedule',
      mode: 'once',
      date: split < 0 ? trigger.at : trigger.at.slice(0, split),
      time: split < 0 ? '' : trigger.at.slice(split + 1),
      time_zone: zone,
    }
  }
  return { kind: 'schedule', mode: 'interval', every: '', unit: 'hours' }
}

/** The schedule as the core stores it (DR-0064). */
export function scheduleTrigger(block: ScheduleBlock): ScheduleTrigger {
  switch (block.mode) {
    case 'interval':
      return { kind: 'schedule', every_minutes: scheduleMinutes(block) }
    case 'once':
      return {
        kind: 'schedule',
        at: `${block.date}T${block.time}`,
        time_zone: block.time_zone,
      }
    case 'cron':
      return {
        kind: 'schedule',
        cron: block.cron.trim(),
        time_zone: block.time_zone,
      }
    default:
      return {
        kind: 'schedule',
        cron: presetCron(block),
        time_zone: block.time_zone,
      }
  }
}

/** The date a day after `now` in `timeZone`, as `YYYY-MM-DD`. */
function tomorrowIn(timeZone: string, now: number): string {
  const at = now + 86_400_000
  try {
    // en-CA writes a date as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at)
  } catch {
    return new Date(at).toISOString().slice(0, 10)
  }
}

/**
 * The schedule built another way, keeping what carries over: its time and
 * time zone, and a pattern's days and time when the pattern is that preset.
 */
export function scheduleInMode(
  block: ScheduleBlock,
  mode: ScheduleMode,
  now: number = Date.now(),
): ScheduleBlock {
  if (block.mode === mode) return block
  const read =
    block.mode === 'cron'
      ? presetFromCron(block.cron.trim(), block.time_zone)
      : null
  if (read?.mode === mode) return read
  const timeZone = block.mode === 'interval' ? localTimeZone() : block.time_zone
  const time =
    read?.time ??
    ('time' in block && timeParts(block.time) ? block.time : '09:00')
  switch (mode) {
    case 'interval':
      return { kind: 'schedule', mode, every: '1', unit: 'hours' }
    case 'daily':
      return { kind: 'schedule', mode, time, time_zone: timeZone }
    case 'weekly':
      return { kind: 'schedule', mode, days: [1], time, time_zone: timeZone }
    case 'monthly':
      return { kind: 'schedule', mode, day: '1', time, time_zone: timeZone }
    case 'once':
      return {
        kind: 'schedule',
        mode,
        date: tomorrowIn(timeZone, now),
        time,
        time_zone: timeZone,
      }
    case 'cron': {
      const preset: PresetBlock =
        block.mode === 'daily' ||
        block.mode === 'weekly' ||
        block.mode === 'monthly'
          ? block
          : { kind: 'schedule', mode: 'daily', time, time_zone: timeZone }
      return {
        kind: 'schedule',
        mode,
        cron: presetCron(preset),
        time_zone: timeZone,
      }
    }
  }
}

/** The days of the week, by their cron number. */
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
/** The order a week is read in. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const
/** Monday to Friday. */
export const WORKING_DAYS = [1, 2, 3, 4, 5] as const
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

/** The short name of a day of the week: `Mon`. */
export function weekdayName(day: number): string {
  return WEEKDAY_NAMES[day] ?? String(day)
}

function daysLabel(days: readonly number[]): string {
  const held = new Set(days.map((day) => day % 7))
  if (held.size === 0) return 'on no day'
  if (held.size === 7) return 'every day'
  if (
    held.size === WORKING_DAYS.length &&
    WORKING_DAYS.every((day) => held.has(day))
  )
    return 'weekdays'
  return WEEK_ORDER.filter((day) => held.has(day))
    .map(weekdayName)
    .join(', ')
}

/** A `YYYY-MM-DD` date as people read it: `15 Jan 2027`, wherever they are. */
function dateLabel(date: string): string {
  const match = DATE.exec(date)
  if (!match) return date || 'no date'
  return `${Number(match[3])} ${MONTH_NAMES[Number(match[2]) - 1] ?? match[2]} ${match[1]}`
}

/** When a schedule runs, in words (FR-AUTO-030, FR-AUTO-070). */
export function scheduleDescription(
  schedule: ScheduleTrigger | ScheduleBlock,
): string {
  const block = 'mode' in schedule ? schedule : scheduleFromTrigger(schedule)
  if (block.mode === 'interval') {
    const minutes = scheduleMinutes(block)
    return minutes > 0 ? scheduleLabel(minutes) : 'on a schedule'
  }
  const zone = block.time_zone.trim() ? ` (${block.time_zone.trim()})` : ''
  switch (block.mode) {
    case 'daily':
      return `every day at ${block.time}${zone}`
    case 'weekly':
      return `${daysLabel(block.days)} at ${block.time}${zone}`
    case 'monthly':
      return `${block.day === 'L' ? 'on the last day' : `on day ${block.day}`} of each month at ${block.time}${zone}`
    case 'once':
      return `once on ${dateLabel(block.date)} at ${block.time}${zone}`
    case 'cron':
      return `cron ${block.cron.trim()}${zone}`
  }
}

/**
 * A time the server runs a schedule (a UTC instant), as people read it in
 * the schedule's time zone (the browser's for an interval or a zone it does
 * not know): `Mon 7 Dec, 09:00`, with the year when it is not this one.
 */
export function formatRunTime(
  instant: string,
  timeZone?: string | null,
  now: number = Date.now(),
): string {
  const at = new Date(instant)
  if (Number.isNaN(at.getTime())) return instant
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }
  const format = (zone?: string) => {
    const year = (value: number) =>
      new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: zone }).format(
        value,
      )
    return new Intl.DateTimeFormat(undefined, {
      ...options,
      ...(year(at.getTime()) === year(now) ? {} : { year: 'numeric' }),
      timeZone: zone,
    }).format(at)
  }
  try {
    return format(timeZone || undefined)
  } catch {
    // A time zone this browser does not know.
    return format()
  }
}

/** What keeps a schedule from being stored, before the core reads it. */
export function scheduleProblem(block: ScheduleBlock): string | null {
  switch (block.mode) {
    case 'interval':
      return scheduleMinutes(block) === 0
        ? 'needs how often, in whole units'
        : null
    case 'cron':
      return null
    default:
      if (!timeParts(block.time)) return 'needs a time'
      if (block.mode === 'weekly' && block.days.length === 0)
        return 'needs a day of the week'
      if (block.mode === 'once' && !DATE.test(block.date)) return 'needs a date'
      return null
  }
}

/** How often a schedule runs, in words. */
export function scheduleLabel(minutes: number): string {
  if (minutes === 1) return 'every minute'
  if (minutes % 1440 === 0) {
    const days = minutes / 1440
    return days === 1 ? 'every day' : `every ${days} days`
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60
    return hours === 1 ? 'every hour' : `every ${hours} hours`
  }
  return `every ${minutes} minutes`
}
