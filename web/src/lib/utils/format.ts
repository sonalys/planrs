import type { ActivityPerson } from '@/lib/models/types'

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** Human-readable byte size. Negative and non-finite values render as `0 B`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const exponent = Math.min(
    BYTE_UNITS.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024)),
  )
  const value = bytes / 1024 ** exponent
  const rounded =
    exponent === 0 || value >= 10 ? Math.round(value) : Number(value.toFixed(1))
  return `${rounded} ${BYTE_UNITS[exponent]}`
}

export function formatTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function displayValue(value: unknown): string {
  if (value === undefined) return '—'
  const text =
    typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  if (text.length <= 2000) return text
  return `${text.slice(0, 2000)}… (${text.length.toLocaleString()} chars)`
}

export function activityName(
  person: ActivityPerson | null | undefined,
): string {
  if (!person) return 'Unknown'
  if (person.id === '*') return 'Guest'
  return person.username?.trim() || `User ${person.id.slice(0, 6)}`
}
