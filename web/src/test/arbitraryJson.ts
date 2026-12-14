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
  depth?: number

  width?: number

  texts?: readonly string[]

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

function codePoint(random: () => number): string {
  const point = Math.floor(random() * 0x110000)
  return point >= 0xd800 && point <= 0xdfff ? '<' : String.fromCodePoint(point)
}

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

export function arbitraryJsonValues(
  seed: number,
  count: number,
  options: ArbitraryJsonOptions = {},
): unknown[] {
  const random = seededRandom(seed)
  return Array.from({ length: count }, () => arbitraryJson(random, options))
}
