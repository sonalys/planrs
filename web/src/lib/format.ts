export function formatTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function updateBytes(base64: string): number {
  if (base64.length === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((base64.length * 3) / 4) - padding
}

export function displayValue(value: unknown): string {
  if (value === undefined) return '—'
  const text =
    typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  if (text.length <= 2000) return text
  return `${text.slice(0, 2000)}… (${text.length.toLocaleString()} chars)`
}

export function logTone(direction: string): string {
  return direction === 'out'
    ? 'out'
    : direction === 'in'
      ? 'in'
      : direction === 'error'
        ? 'error'
        : 'info'
}
