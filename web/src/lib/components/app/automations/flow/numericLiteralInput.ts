const STRICT_INT_RE = /^[+-]?\d+$/
const STRICT_FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

export function parseNumericLiteralInput(
  raw: string,
  valueType: 'integer' | 'float',
): number | string {
  const trimmed = raw.trim()
  if (valueType === 'integer') {
    if (STRICT_INT_RE.test(trimmed)) {
      const parsed = Number(trimmed)
      if (Number.isSafeInteger(parsed)) return parsed === 0 ? 0 : parsed
    }
    return raw
  }
  if (STRICT_FLOAT_RE.test(trimmed)) {
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed)) return parsed === 0 ? 0 : parsed
  }
  return raw
}

export function isInvalidNumericLiteral(
  value: string | number | boolean,
  valueType: 'integer' | 'float',
): boolean {
  if (valueType === 'integer') {
    if (typeof value === 'number') return !Number.isSafeInteger(value)
    const trimmed = String(value).trim()
    return (
      !STRICT_INT_RE.test(trimmed) || !Number.isSafeInteger(Number(trimmed))
    )
  }
  if (typeof value === 'number') return !Number.isFinite(value)
  const trimmed = String(value).trim()
  return !STRICT_FLOAT_RE.test(trimmed) || !Number.isFinite(Number(trimmed))
}
