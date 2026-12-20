import type { ScheduleTrigger } from './automationTypes'

export type ScheduleUnit = 'minutes' | 'hours' | 'days'

const UNIT_MINUTES: Record<ScheduleUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
}

export type ScheduleMode =
  | 'interval'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'once'
  | 'cron'

export type ScheduleBlock = { kind: 'schedule' } & (
  | { mode: 'interval'; every: string; unit: ScheduleUnit }
  | { mode: 'daily'; time: string; time_zone: string }
  | { mode: 'weekly'; days: number[]; time: string; time_zone: string }
  | { mode: 'monthly'; day: string; time: string; time_zone: string }
  | { mode: 'once'; date: string; time: string; time_zone: string }
  | { mode: 'cron'; cron: string; time_zone: string }
)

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

export function scheduleMinutes(block: {
  every: string
  unit: ScheduleUnit
}): number {
  const every = Number(block.every)
  return Number.isInteger(every) && every > 0
    ? every * UNIT_MINUTES[block.unit]
    : 0
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function newScheduleBlock(
  timeZone: string = localTimeZone(),
): ScheduleBlock {
  return { kind: 'schedule', mode: 'daily', time: '09:00', time_zone: timeZone }
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

function timeParts(time: string): { hour: number; minute: number } | null {
  const match = TIME.exec(time)
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null
}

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

function tomorrowIn(timeZone: string, now: number): string {
  const at = now + 86_400_000
  try {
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

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const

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

function dateLabel(date: string): string {
  const match = DATE.exec(date)
  if (!match) return date || 'no date'
  return `${Number(match[3])} ${MONTH_NAMES[Number(match[2]) - 1] ?? match[2]} ${match[1]}`
}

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
    return format()
  }
}

const CRON_MONTH_MAP: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
}

const CRON_WEEKDAY_MAP: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
}

const MAX_CRON_BYTES = 120
const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function validCalendarDate(date: string): boolean {
  const match = DATE.exec(date)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) {
    return false
  }
  const maxDay =
    month === 2 ? (isLeapYear(year) ? 29 : 28) : MAX_DAYS_IN_MONTH[month]
  return day <= maxDay
}

function localDateTimeInZone(now: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone.trim() || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now)
    const get = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((p) => p.type === type)?.value ?? ''
    const hour = get('hour') === '24' ? '00' : get('hour')
    return `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}`
  } catch {
    return new Date(now).toISOString().slice(0, 16)
  }
}

function cronMatchedMonths(rawField: string): number[] {
  const months = new Set<number>()
  for (const part of rawField.split(',')) {
    const slashParts = part.split('/')
    const rangePart = slashParts[0]
    const step = slashParts.length === 2 ? Number.parseInt(slashParts[1], 10) : 1
    if (rangePart === '*') {
      for (let m = 1; m <= 12; m += step) months.add(m)
      continue
    }
    if (rangePart.includes('-')) {
      const [startRaw, endRaw] = rangePart.split('-')
      const start = parseCronAtom(startRaw, 1, 12, CRON_MONTH_MAP)
      const end = parseCronAtom(endRaw, 1, 12, CRON_MONTH_MAP)
      if (start !== null && end !== null) {
        for (let m = start; m <= end; m += step) months.add(m)
      }
      continue
    }
    const single = parseCronAtom(rangePart, 1, 12, CRON_MONTH_MAP)
    if (single !== null) months.add(single)
  }
  return [...months]
}

function minCronDay(rawField: string): number {
  let minDay = 32
  for (const part of rawField.split(',')) {
    const upper = part.toUpperCase()
    if (upper === '*' || upper === '?' || upper === 'L' || upper === 'LW') {
      return 1
    }
    const wMatch = /^(\d+)W$/.exec(upper)
    if (wMatch) {
      minDay = Math.min(minDay, Number.parseInt(wMatch[1], 10))
      continue
    }
    const rangePart = upper.split('/')[0]
    if (rangePart === '*') return 1
    if (rangePart.includes('-')) {
      const start = parseCronAtom(rangePart.split('-')[0], 1, 31)
      if (start !== null) minDay = Math.min(minDay, start)
      continue
    }
    const single = parseCronAtom(rangePart, 1, 31)
    if (single !== null) minDay = Math.min(minDay, single)
  }
  return minDay
}

function hasValidCronCalendarDate(
  dayField: string,
  monthField: string,
  weekdayField: string,
): boolean {
  const months = cronMatchedMonths(monthField)
  if (months.length === 0) return false
  if (weekdayField !== '*' && weekdayField !== '?') return true
  let maxMonthDays = 0
  for (const m of months) {
    maxMonthDays = Math.max(maxMonthDays, MAX_DAYS_IN_MONTH[m] ?? 0)
  }
  return minCronDay(dayField) <= maxMonthDays
}

function parseCronAtom(
  token: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
): number | null {
  if (/^\d+$/.test(token)) {
    const n = Number.parseInt(token, 10)
    return n >= min && n <= max ? n : null
  }
  if (names) {
    const mapped = names[token.toUpperCase()]
    if (mapped !== undefined && mapped >= min && mapped <= max) return mapped
  }
  return null
}

function validCronRange(
  rangePart: string,
  min: number,
  max: number,
  kind: 'minute' | 'hour' | 'day' | 'month' | 'weekday',
  names?: Readonly<Record<string, number>>,
): boolean {
  const dashParts = rangePart.split('-')
  if (dashParts.length !== 2) return false
  const start = parseCronAtom(dashParts[0], min, max, names)
  let end = parseCronAtom(dashParts[1], min, max, names)
  if (start === null || end === null) return false
  if (kind === 'weekday' && dashParts[1].toUpperCase() === 'SUN') {
    end = 7
  }
  return start <= end
}

function validCronField(
  rawField: string,
  kind: 'minute' | 'hour' | 'day' | 'month' | 'weekday',
): boolean {
  const parts = rawField.split(',')
  if (parts.length === 0) return false
  const min = kind === 'day' || kind === 'month' ? 1 : 0
  const max =
    kind === 'minute'
      ? 59
      : kind === 'hour'
        ? 23
        : kind === 'day'
          ? 31
          : kind === 'month'
            ? 12
            : 7
  const names =
    kind === 'month'
      ? CRON_MONTH_MAP
      : kind === 'weekday'
        ? CRON_WEEKDAY_MAP
        : undefined

  for (const part of parts) {
    if (part === '') return false
    const upper = part.toUpperCase()
    if (kind === 'day') {
      if (upper === 'L' || upper === 'LW' || upper === '?') continue
      const wMatch = /^(\d+)W$/.exec(upper)
      if (wMatch) {
        const d = Number.parseInt(wMatch[1], 10)
        if (d >= 1 && d <= 31) continue
        return false
      }
    }
    if (kind === 'weekday') {
      if (upper === '?') continue
      const lastDay = /^([A-Z0-7]+)L$/.exec(upper)
      if (lastDay) {
        if (parseCronAtom(lastDay[1], 0, 7, names) !== null) continue
        return false
      }
      const nthMatch = /^(.+)#([1-5]|L)$/.exec(upper)
      if (nthMatch) {
        const target = nthMatch[1]
        if (target.includes('-')) {
          if (validCronRange(target, 0, 7, 'weekday', names)) continue
          return false
        }
        if (parseCronAtom(target, 0, 7, names) !== null) continue
        return false
      }
    }
    const slashParts = part.split('/')
    if (slashParts.length > 2) return false
    const rangePart = slashParts[0]
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) return false
      const step = Number.parseInt(slashParts[1], 10)
      if (step <= 0) return false
      if (rangePart === '*') continue
      if (validCronRange(rangePart, min, max, kind, names)) continue
      return false
    }
    if (rangePart === '*') continue
    if (rangePart.includes('-')) {
      if (validCronRange(rangePart, min, max, kind, names)) continue
      return false
    }
    if (parseCronAtom(rangePart, min, max, names) === null) return false
  }
  return true
}

function cronPatternProblem(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return 'needs a cron pattern'
  if (new TextEncoder().encode(trimmed).length > MAX_CRON_BYTES) {
    return 'cron pattern is too long'
  }
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    return 'needs 5 cron fields: minute, hour, day, month, weekday'
  }
  const kinds = ['minute', 'hour', 'day', 'month', 'weekday'] as const
  for (let i = 0; i < 5; i += 1) {
    if (!validCronField(fields[i], kinds[i])) {
      return `invalid cron ${kinds[i]} field "${fields[i]}"`
    }
  }
  if (!hasValidCronCalendarDate(fields[2], fields[3], fields[4])) {
    return 'cron day and month never match a valid calendar date'
  }
  return null
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function zoneOffsetMinutes(epochMs: number, tz: string): number {
  const local = localDateTimeInZone(epochMs, tz)
  const [datePart, timePart] = local.split('T')
  const [y, mo, da] = datePart.split('-').map(Number)
  const [hh, mm] = timePart.split(':').map(Number)
  return Math.round((Date.UTC(y, mo - 1, da, hh, mm) - epochMs) / 60_000)
}

export function scheduleDstShiftNotice(
  block: ScheduleBlock,
  resolvedIso?: string | null,
): string | null {
  if (block.mode !== 'once' || !resolvedIso) return null
  if (!validCalendarDate(block.date)) return null
  const tp = timeParts(block.time)
  if (!tp) return null
  const tz = block.time_zone.trim()
  if (!tz || !isValidTimeZone(tz)) return null
  const ms = Date.parse(resolvedIso)
  if (Number.isNaN(ms)) return null
  const requested = `${block.date}T${block.time}`
  const actual = localDateTimeInZone(ms, tz)
  if (actual === requested) return null
  const [y, mo, da] = block.date.split('-').map(Number)
  const utcGuess = Date.UTC(y, mo - 1, da, tp.hour, tp.minute)
  const offBefore = zoneOffsetMinutes(utcGuess - 24 * 3_600_000, tz)
  const offAfter = zoneOffsetMinutes(utcGuess + 24 * 3_600_000, tz)
  if (offAfter <= offBefore) return null
  const candBefore = utcGuess - offBefore * 60_000
  const candAfter = utcGuess - offAfter * 60_000
  if (
    localDateTimeInZone(candBefore, tz) === requested ||
    localDateTimeInZone(candAfter, tz) === requested
  ) {
    return null
  }
  if (ms < candAfter || ms > candBefore || actual <= requested) return null
  const actualTime = actual.slice(11)
  return `${block.time} does not exist on ${block.date} in ${tz} due to daylight saving time; runs at ${actualTime}`
}

export function scheduleProblem(
  block: ScheduleBlock,
  now?: number,
): string | null {
  switch (block.mode) {
    case 'interval':
      return scheduleMinutes(block) === 0
        ? 'needs how often, in whole units'
        : null
    case 'cron': {
      const cronErr = cronPatternProblem(block.cron)
      if (cronErr) return cronErr
      return block.time_zone.trim() === '' ? 'needs a time zone' : null
    }
    default:
      if (!timeParts(block.time)) return 'needs a time'
      if (block.mode === 'weekly' && block.days.length === 0)
        return 'needs a day of the week'
      if (block.mode === 'once') {
        if (!DATE.test(block.date)) return 'needs a date'
        if (!validCalendarDate(block.date)) {
          return 'is not a valid calendar date'
        }
        if (block.time_zone.trim() === '') return 'needs a time zone'
        if (
          now !== undefined &&
          `${block.date}T${block.time}` <=
            localDateTimeInZone(now, block.time_zone)
        ) {
          return 'date and time is in the past and will not run'
        }
        return null
      }
      return block.time_zone.trim() === '' ? 'needs a time zone' : null
  }
}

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
