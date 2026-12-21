const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/

export const WEEKDAY_HEADERS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'] as const

export const MONTH_SHORT_NAMES = [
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
] as const

export const MONTH_LONG_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const

export const HOUR_GRID_VALUES = Array.from({ length: 24 }, (_, hour) => hour)
export const MINUTE_GRID_VALUES = Array.from({ length: 12 }, (_, idx) => idx * 5)

export interface CalendarDateParts {
  year: number
  month: number
  day: number
}

export interface CalendarDayCell {
  iso: string
  year: number
  month: number
  day: number
  inCurrentMonth: boolean
}

export function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30
  return 31
}

export function formatCalendarDate(
  year: number,
  month: number,
  day: number,
): string {
  const clampedYear = Math.max(1, Math.min(9999, Math.trunc(year)))
  const clampedMonth = Math.max(1, Math.min(12, Math.trunc(month)))
  const clampedDay = Math.max(
    1,
    Math.min(daysInMonth(clampedYear, clampedMonth), Math.trunc(day)),
  )
  return `${String(clampedYear).padStart(4, '0')}-${pad2(clampedMonth)}-${pad2(clampedDay)}`
}

export function parseCalendarDate(raw: string): CalendarDateParts | null {
  const match = DATE_RE.exec(raw.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (
    year < 1 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    return null
  }
  return { year, month, day }
}

export function parseClockTime(raw: string): { hour: number; minute: number } | null {
  const match = TIME_RE.exec(raw.trim())
  if (!match) return null
  return { hour: Number(match[1]), minute: Number(match[2]) }
}

export function formatClockTime(hour: number, minute: number): string {
  const h = ((Math.trunc(hour) % 24) + 24) % 24
  const m = ((Math.trunc(minute) % 60) + 60) % 60
  return `${pad2(h)}:${pad2(m)}`
}

export function shiftCalendarDate(
  parts: CalendarDateParts,
  deltaDays: number,
): CalendarDateParts {
  const shifted = new Date(
    Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays),
  )
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  }
}

export function shiftCalendarMonth(
  year: number,
  month: number,
  deltaMonths: number,
): { year: number; month: number } {
  const zeroBased = year * 12 + (month - 1) + deltaMonths
  const nextYear = Math.max(1, Math.min(9999, Math.floor(zeroBased / 12)))
  const nextMonth = ((zeroBased % 12) + 12) % 12 + 1
  return { year: nextYear, month: nextMonth }
}

export function buildMonthGrid(year: number, month: number): CalendarDayCell[] {
  const firstDowUtc = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
  const leadingDays = (firstDowUtc + 6) % 7
  const prev = shiftCalendarMonth(year, month, -1)
  const next = shiftCalendarMonth(year, month, 1)
  const prevTotal = daysInMonth(prev.year, prev.month)
  const currTotal = daysInMonth(year, month)
  const cells: CalendarDayCell[] = []

  for (let i = leadingDays - 1; i >= 0; i -= 1) {
    const day = prevTotal - i
    cells.push({
      iso: formatCalendarDate(prev.year, prev.month, day),
      year: prev.year,
      month: prev.month,
      day,
      inCurrentMonth: false,
    })
  }
  for (let day = 1; day <= currTotal; day += 1) {
    cells.push({
      iso: formatCalendarDate(year, month, day),
      year,
      month,
      day,
      inCurrentMonth: true,
    })
  }
  let nextDay = 1
  while (cells.length < 42) {
    cells.push({
      iso: formatCalendarDate(next.year, next.month, nextDay),
      year: next.year,
      month: next.month,
      day: nextDay,
      inCurrentMonth: false,
    })
    nextDay += 1
  }
  return cells
}

export function yearPageStart(year: number): number {
  return Math.max(1, Math.floor((year - 1) / 12) * 12 + 1)
}

export function buildYearGrid(pageStart: number): number[] {
  const start = Math.max(1, Math.min(9988, Math.trunc(pageStart)))
  return Array.from({ length: 12 }, (_, idx) => start + idx)
}

export function formatTriggerDateTime(dateRaw: string, timeRaw: string): string {
  const parsedDate = parseCalendarDate(dateRaw)
  if (!parsedDate) return ''
  const parsedTime = parseClockTime(timeRaw)
  const utcDate = new Date(
    Date.UTC(parsedDate.year, parsedDate.month - 1, parsedDate.day, 12, 0, 0),
  )
  let dateLabel: string
  try {
    dateLabel = new Intl.DateTimeFormat(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(utcDate)
  } catch {
    dateLabel = `${MONTH_SHORT_NAMES[parsedDate.month - 1]} ${parsedDate.day}, ${parsedDate.year}`
  }
  if (!parsedTime) return dateLabel
  return `${dateLabel} · ${formatClockTime(parsedTime.hour, parsedTime.minute)}`
}
