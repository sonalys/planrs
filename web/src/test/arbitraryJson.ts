/**
 * DR-0067: a deterministic generator of arbitrary JSON for tests that feed
 * the readers of blocks whatever a writer may store. The same seed always
 * yields the same values, so a failure names the seed and repeats.
 *
 * Values: null, booleans, numbers (zero, small whole numbers, negative,
 * fractional, the largest and smallest a JavaScript number holds, whole
 * numbers beyond the safe range; never NaN or an infinity, which JSON cannot
 * hold), texts (empty, blank, HTML with handlers, mentions, block and field
 * names, and random Unicode, never a lone surrogate), arrays, and objects
 * with the names blocks use (`__proto__` included, as an own name), nested
 * up to `depth`.
 */

/** A seeded source of numbers in [0, 1) (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

export interface ArbitraryJsonOptions {
  /** How deep arrays and objects nest; 0 yields scalars only. Default 3. */
  depth?: number
  /** The most items an array or object holds. Default 4. */
  width?: number
  /** Texts to draw from besides the built-in ones, such as ids a test made. */
  texts?: readonly string[]
  /** Object names to draw from besides the built-in ones. */
  keys?: readonly string[]
}

const NUMBERS: readonly number[] = [
  0,
  -0,
  1,
  2,
  3,
  4,
  -1,
  7,
  0.5,
  -2.25,
  1e-7,
  1e21,
  1e300,
  -1e300,
  Number.MAX_VALUE,
  -Number.MAX_VALUE,
  Number.MIN_VALUE,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
  2 ** 53 + 2,
  -(2 ** 63),
]

const TEXTS: readonly string[] = [
  '',
  '   ',
  '\n\t',
  'true',
  'false',
  'yes',
  '0',
  '1',
  'null',
  'entry',
  'text',
  'heading',
  'checklist',
  'view',
  'table',
  'canvas',
  'image',
  'link',
  'poll',
  'title',
  'done',
  'center',
  'right',
  'stacked',
  'e1',
  'list',
  '__proto__',
  '<p>a</p><br>b',
  '<p>Buy <strong>milk</strong> &amp; eggs</p>',
  '<img src=x onerror="globalThis.__arbitraryJsonRan = true">',
  '<script>globalThis.__arbitraryJsonRan = true</script>',
  '<svg><animate onbegin="globalThis.__arbitraryJsonRan = true"/></svg>',
  "<b data-user-id='u1'>@A</b>",
  "data-user-id='u2'",
  '<span data-doc-ref="0190a000-0000-7000-8000-000000000001">x</span>',
  '</p></li></ul><p>',
  'javascript:alert(1)',
  'https://example.com/a?b=c#d',
  '0190a000-0000-7000-8000-000000000001',
  'é✓\u0000&amp;<',
  '‮evil‬',
  '​﻿',
  'é',
  '😀👍🏽',
  '中文テキスト',
]

const KEYS: readonly string[] = [
  'id',
  'type',
  'parent',
  '$ref',
  'page',
  'label',
  'done',
  'checked',
  'indent',
  'value',
  'level',
  'draft',
  'checklist',
  'view',
  'block',
  'table',
  'columns',
  'rows',
  'cells',
  'path',
  'name',
  'unlinked',
  'canvas',
  'objects',
  'height',
  'image',
  'blob',
  'width',
  'alt',
  'displayWidth',
  'align',
  'link',
  'href',
  'preview',
  'layout',
  'properties',
  '__proto__',
  'constructor',
  'x',
]

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T
}

/** A code point of any plane, never a surrogate on its own. */
function codePoint(random: () => number): string {
  const point = Math.floor(random() * 0x110000)
  return point >= 0xd800 && point <= 0xdfff ? '<' : String.fromCodePoint(point)
}

/** One arbitrary JSON value drawn from `random`. */
export function arbitraryJson(
  random: () => number,
  options: ArbitraryJsonOptions = {},
): unknown {
  const depth = options.depth ?? 3
  const width = options.width ?? 4
  const texts = options.texts ? [...TEXTS, ...options.texts] : TEXTS
  const keys = options.keys ? [...KEYS, ...options.keys] : KEYS
  const value = (left: number): unknown => {
    switch (Math.floor(random() * (left === 0 ? 7 : 9))) {
      case 0:
        return null
      case 1:
        return random() < 0.5
      case 2:
        return pick(random, NUMBERS)
      case 3:
        // A finite number of any size and sign.
        return (random() - 0.5) * 10 ** Math.floor(random() * 40 - 10)
      case 4:
        return Math.floor((random() - 0.5) * 200)
      case 5:
        return pick(random, texts)
      case 6:
        return Array.from({ length: Math.floor(random() * 12) }, () =>
          codePoint(random),
        ).join('')
      case 7:
        return Array.from({ length: Math.floor(random() * (width + 1)) }, () =>
          value(left - 1),
        )
      default:
        // An own name for each, `__proto__` included.
        return Object.fromEntries(
          Array.from({ length: Math.floor(random() * (width + 1)) }, () => [
            pick(random, keys),
            value(left - 1),
          ]),
        )
    }
  }
  return value(depth)
}

/** `count` arbitrary JSON values from `seed`. */
export function arbitraryJsonValues(
  seed: number,
  count: number,
  options: ArbitraryJsonOptions = {},
): unknown[] {
  const random = seededRandom(seed)
  return Array.from({ length: count }, () => arbitraryJson(random, options))
}
