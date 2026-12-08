/**
 * The constraints the rich-text format pins on each attribute and mark key
 * (`fixtures/rich-text/v1/names.json`: `oneOf`, `min`, `max`, `integer`,
 * `nonEmpty`, `emptyIsAbsent`, `pattern`, and no character XML forbids in a
 * string), carried by the editor's schema as ProseMirror `validate`
 * functions (DR-0068 (c), package 5 step 5d-2).
 *
 * ProseMirror runs a `validate` function whenever it builds a node or a mark
 * from given attributes (`computeAttrs`), and the Yjs binding builds every
 * node it reads from the shared document so: a strict check there would
 * throw while reading content another writer stored, and the binding would
 * report the whole unit as content it cannot read. So the constraints are
 * lenient on read and strict only where they are asked for: in
 * `strictAttributes`, which the editor's write check (`formatWriteCheck`),
 * the misfit check (`schemaFit.ts`), and the tests run. A stored value
 * outside its constraints is the misfit check's to find, never the
 * binding's.
 *
 * Each constraint also knows how to bring a value inside it (`repaired`):
 * the app's write check repairs, rather than stores, a value an edit of
 * the writer's would put outside the format (DR-0068 5d-2).
 */

let strict = 0

/** Runs `check` with every constraint of the schema enforced. */
export function strictAttributes<T>(check: () => T): T {
  strict += 1
  try {
    return check()
  } finally {
    strict -= 1
  }
}

/**
 * The characters XML forbids, which a stored string never holds
 * (`names.json`'s `forbidden.characters`): C0 controls but tab, line feed,
 * and carriage return, and U+FFFE, U+FFFF.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused.
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/u

/** `text` without the characters XML forbids. */
export function withoutForbidden(text: string): string {
  return text.replace(new RegExp(FORBIDDEN.source, 'gu'), '')
}

type Check = (value: unknown) => string | null

/**
 * A value brought inside a constraint, given the attribute's default; it
 * is used only when the constraint then holds it.
 */
type Repair = (value: unknown, fallback: unknown) => unknown

/** What a repair gives when no value fits. */
const REFUSED = Symbol('refused')

/**
 * Each constraint's `validate` function, and how it brings a value inside
 * it: the value when it fits, else its repair when that fits, else
 * `REFUSED`.
 */
const repairs = new WeakMap<object, Repair>()

/**
 * A `validate` function that throws only under `strictAttributes`, with
 * `repair` registered for `repaired`.
 */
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

/**
 * DR-0068 5d-2: `value` brought inside the constraint `validate` checks,
 * given the attribute's `fallback` (its default): the value itself when it
 * fits or `validate` is no constraint of the format, else a value inside
 * it (the characters XML forbids stripped, a number clamped into its
 * range, a value no option or pattern allows reset to the default or to
 * none), or null when none fits (a required id left empty).
 */
export function repaired(
  validate: unknown,
  value: unknown,
  fallback: unknown,
): { value: unknown } | null {
  const repair = typeof validate === 'function' ? repairs.get(validate) : undefined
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
  // An empty id is none, and an optional "" is absent: neither is stored.
  if (value === '') return 'is empty'
  if (FORBIDDEN.test(value)) return 'holds a character XML forbids'
  if (oneOf && !oneOf.includes(value)) {
    return `is not one of ${JSON.stringify(oneOf)}`
  }
  if (pattern && !pattern.test(value)) return `does not match ${pattern}`
  return null
}

interface StringRules {
  /** An optional attribute is null when absent. */
  nullable: boolean
  oneOf?: readonly string[]
  pattern?: RegExp
}

/**
 * A string that is never empty: a required id (`nonEmpty`) or, when
 * `nullable`, an optional value whose empty string is its absence
 * (`emptyIsAbsent`). Repaired without the characters XML forbids, else as
 * none when it may be none, else as its default.
 */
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

/**
 * A string that may be empty: a label an atom reads as (`alwaysStored`).
 * Repaired without the characters XML forbids, a value that is no string
 * as empty.
 */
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

/**
 * A whole number within `min` and `max`. Repaired as the whole number
 * clamped into the range, a value that is no number as its default.
 */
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

/** The levels a heading may hold. */
export const HEADING_LEVELS = [1, 2, 3, 4, 5, 6] as const

/** The levels the editor offers a writer; 4 to 6 are shown as stored. */
export const OFFERED_HEADING_LEVELS = [1, 2, 3] as const

/** A heading's level read as the format reads it: 1 to 6, else 1. */
export function headingLevel(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 6
    ? value
    : 1
}

/** A colour as the format stores it: `#rrggbb`. */
export const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/u

/**
 * A colour written in HTML (`#rgb`, `#rrggbb`, or `rgb(r, g, b)`, as a
 * browser gives a style back) as the format stores it, or null for any
 * other colour.
 */
export function storedColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (COLOR_PATTERN.test(text)) return text
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/u.exec(text)
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*1(?:\.0+)?\s*)?\)$/u.exec(
    text,
  )
  if (!rgb) return null
  const channels = rgb.slice(1, 4).map(Number)
  if (channels.some((channel) => channel > 255)) return null
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}
