let strict = 0

export function strictAttributes<T>(check: () => T): T {
  strict += 1
  try {
    return check()
  } finally {
    strict -= 1
  }
}

const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/u

export function withoutForbidden(text: string): string {
  return text.replace(new RegExp(FORBIDDEN.source, 'gu'), '')
}

type Check = (value: unknown) => string | null

type Repair = (value: unknown, fallback: unknown) => unknown

const REFUSED = Symbol('refused')

const repairs = new WeakMap<object, Repair>()

function constraint(
  name: string,
  check: Check,
  repair: Repair,
): (value: unknown) => void {
  const validate = (value: unknown) => {
    if (strict === 0) return
    const why = check(value)
    if (why !== null) {
      throw new RangeError(`${name}: ${JSON.stringify(value)} ${why}`)
    }
  }
  repairs.set(validate, (value, fallback) => {
    if (check(value) === null) return value
    const fixed = repair(value, fallback)
    return check(fixed) === null ? fixed : REFUSED
  })
  return validate
}

export function repaired(
  validate: unknown,
  value: unknown,
  fallback: unknown,
): { value: unknown } | null {
  const repair =
    typeof validate === 'function' ? repairs.get(validate) : undefined
  if (!repair) return { value }
  const fixed = repair(value, fallback)
  return fixed === REFUSED ? null : { value: fixed }
}

function stringCheck(
  value: unknown,
  { nullable, oneOf, pattern }: StringRules,
): string | null {
  if (value === null) return nullable ? null : 'is null'
  if (typeof value !== 'string') return 'is not a string'
  if (value === '') return 'is empty'
  if (FORBIDDEN.test(value)) return 'holds a character XML forbids'
  if (oneOf && !oneOf.includes(value)) {
    return `is not one of ${JSON.stringify(oneOf)}`
  }
  if (pattern && !pattern.test(value)) return `does not match ${pattern}`
  return null
}

interface StringRules {
  nullable: boolean
  oneOf?: readonly string[]
  pattern?: RegExp
}

export function nonEmptyString(name: string, rules: StringRules) {
  return constraint(
    name,
    (value) => stringCheck(value, rules),
    (value, fallback) => {
      if (typeof value === 'string') {
        const text = withoutForbidden(value)
        if (stringCheck(text, rules) === null) return text
      }
      return rules.nullable ? null : fallback
    },
  )
}

export function anyString(name: string) {
  return constraint(
    name,
    (value) => {
      if (typeof value !== 'string') return 'is not a string'
      return FORBIDDEN.test(value) ? 'holds a character XML forbids' : null
    },
    (value) => (typeof value === 'string' ? withoutForbidden(value) : ''),
  )
}

export function integerBetween(name: string, min: number, max: number) {
  return constraint(
    name,
    (value) => {
      if (typeof value !== 'number') return 'is not a number'
      if (!Number.isInteger(value)) return 'is not an integer'
      if (value < min) return `is below ${min}`
      if (value > max) return `is above ${max}`
      return null
    },
    (value, fallback) =>
      typeof value === 'number' && !Number.isNaN(value)
        ? Math.min(max, Math.max(min, Math.trunc(value)))
        : fallback,
  )
}

export const HEADING_LEVELS = [1, 2, 3, 4, 5, 6] as const

export const OFFERED_HEADING_LEVELS = [1, 2, 3] as const

export function headingLevel(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 6
    ? value
    : 1
}

export const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/u

export function storedColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (COLOR_PATTERN.test(text)) return text
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/u.exec(text)
  if (short)
    return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`
  const rgb =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*1(?:\.0+)?\s*)?\)$/u.exec(
      text,
    )
  if (!rgb) return null
  const channels = rgb.slice(1, 4).map(Number)
  if (channels.some((channel) => channel > 255)) return null
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}
