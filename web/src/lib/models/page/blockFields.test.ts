import { describe, expect, it } from 'vitest'
import {
  arbitraryJson,
  arbitraryJsonValues,
  seededRandom,
} from '@/test/arbitraryJson'
import {
  APP_BLOCK_KEYS,
  isKnownPageBlockType,
  normalizeColumn,
  normalizeEntry,
  normalizePageBlock,
  normalizeRow,
} from './blockFields'
import { MAX_CHECKLIST_INDENT } from './checklistIndent'
import { MAX_COMMENTS_TITLE_LENGTH } from './comments'
import { EMBED_MAX_HEIGHT, EMBED_MIN_HEIGHT } from './embed'
import { MAX_MATH_LATEX_LENGTH } from './math'
import { PROPERTY_TYPE_OPTIONS } from './properties'
import { MAX_RECURRING_TITLE_LENGTH } from './recurring'
import type { CoreBlock } from '@/lib/models/types'

const FUZZ_ROUNDS_PER_KEY = 50
const VALUES_PER_FIELD = 100

const KNOWN_BLOCK_TYPES = [
  'text',
  'heading',
  'checklist',
  'view',
  'table',
  'canvas',
  'image',
  'link',
  'poll',
  'map',
  'file',
  'math',
  'embed',
  'comments',
  'recurring',
] as const

const BLOCK_TYPES: readonly string[] = [
  ...KNOWN_BLOCK_TYPES,
  'unknown_widget',
  '',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isPositive(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function seedOf(...names: string[]): number {
  let hash = 2166136261
  for (const char of names.join('|')) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  }
  return hash >>> 0
}

function expectPageField(key: string, stored: unknown, shown: unknown): void {
  switch (key) {
    case 'value':
      expect(shown).toBe(typeof stored === 'string' ? stored : '')
      return
    case 'level':
      expect(shown).toBe(
        stored === 1 || stored === 2 || stored === 3 ? stored : undefined,
      )
      return
    case 'draft':
      expect(shown).toBe(typeof stored === 'boolean' ? stored : undefined)
      return
    case 'checklist':
      expect(shown).toEqual(
        isRecord(stored) && isName(stored.$ref)
          ? { $ref: stored.$ref }
          : undefined,
      )
      return
    case 'view':
      expect(shown).toEqual(
        isRecord(stored) && isName(stored.$ref) && isName(stored.block)
          ? { $ref: stored.$ref, block: stored.block }
          : undefined,
      )
      return
    case 'table':
      expect(shown).toBeUndefined()
      return
    case 'canvas':
      expect(shown).toBeUndefined()
      return
    case 'image': {
      if (!isRecord(stored) || !isName(stored.blob)) {
        expect(shown).toBeUndefined()
        return
      }
      expect(isRecord(shown)).toBe(true)
      const image = shown as Record<string, unknown>
      expect(image.blob).toBe(stored.blob)
      for (const size of ['width', 'height', 'displayWidth']) {
        if (size in image) expect(isPositive(image[size])).toBe(true)
      }
      if ('alt' in image) expect(typeof image.alt).toBe('string')
      if ('align' in image) expect(['center', 'right']).toContain(image.align)
      return
    }
    case 'link': {
      if (shown === undefined) return
      expect(isRecord(shown)).toBe(true)
      const link = shown as Record<string, unknown>
      expect(typeof link.href).toBe('string')
      if ('layout' in link) expect(link.layout).toBe('stacked')
      if ('align' in link) expect(['center', 'right']).toContain(link.align)
      return
    }
    case 'poll': {
      if (!isRecord(stored)) {
        expect(shown).toBeUndefined()
        return
      }
      expect(isRecord(shown)).toBe(true)
      const poll = shown as Record<string, unknown>
      expect(typeof poll.question).toBe('string')
      if ('multiple' in poll) expect(poll.multiple).toBe(true)
      if ('closed' in poll) expect(poll.closed).toBe(true)
      if ('deadline' in poll) expect(typeof poll.deadline).toBe('string')
      return
    }
    case 'map':
      expect(shown).toBeUndefined()
      return
    case 'file': {
      if (!isRecord(stored) || !isName(stored.blob)) {
        expect(shown).toBeUndefined()
        return
      }
      expect(isRecord(shown)).toBe(true)
      const file = shown as Record<string, unknown>
      expect(isName(file.blob)).toBe(true)
      expect(typeof file.name).toBe('string')
      expect(typeof file.mediaType).toBe('string')
      expect(typeof file.size).toBe('number')
      expect(file.size as number).toBeGreaterThanOrEqual(0)
      for (const size of ['width', 'height']) {
        if (size in file) expect(isPositive(file[size])).toBe(true)
      }
      return
    }
    case 'math': {
      if (!isRecord(stored) || typeof stored.latex !== 'string') {
        expect(shown).toBeUndefined()
        return
      }
      expect(isRecord(shown)).toBe(true)
      const math = shown as Record<string, unknown>
      expect(typeof math.latex).toBe('string')
      expect((math.latex as string).length).toBeLessThanOrEqual(
        MAX_MATH_LATEX_LENGTH,
      )
      return
    }
    case 'embed': {
      if (shown === undefined) return
      expect(isRecord(shown)).toBe(true)
      const embed = shown as Record<string, unknown>
      expect(typeof embed.url).toBe('string')
      expect((embed.url as string).startsWith('https://')).toBe(true)
      expect(typeof embed.embedUrl).toBe('string')
      expect((embed.embedUrl as string).startsWith('https://')).toBe(true)
      if ('height' in embed) {
        expect(Number.isInteger(embed.height)).toBe(true)
        expect(embed.height as number).toBeGreaterThanOrEqual(EMBED_MIN_HEIGHT)
        expect(embed.height as number).toBeLessThanOrEqual(EMBED_MAX_HEIGHT)
      }
      return
    }
    case 'comments': {
      if (!isRecord(stored)) {
        expect(shown).toBeUndefined()
        return
      }
      expect(isRecord(shown)).toBe(true)
      const comments = shown as Record<string, unknown>
      if ('title' in comments) {
        expect(isName(comments.title)).toBe(true)
        expect(Array.from(comments.title as string).length).toBeLessThanOrEqual(
          MAX_COMMENTS_TITLE_LENGTH,
        )
      }
      return
    }
    case 'recurring': {
      if (!isRecord(stored)) {
        expect(shown).toBeUndefined()
        return
      }
      expect(isRecord(shown)).toBe(true)
      const recurring = shown as Record<string, unknown>
      if ('title' in recurring) {
        expect(isName(recurring.title)).toBe(true)
        expect(
          Array.from(recurring.title as string).length,
        ).toBeLessThanOrEqual(MAX_RECURRING_TITLE_LENGTH)
      }
      return
    }
    default:
      throw new Error(`no expectation for the page block name ${key}`)
  }
}

describe('arbitraryJson', () => {
  it('yields the same values for the same seed, each one JSON holds', () => {
    const first = arbitraryJsonValues(7, 200)
    expect(JSON.stringify(arbitraryJsonValues(7, 200))).toBe(
      JSON.stringify(first),
    )
    expect(JSON.stringify(arbitraryJsonValues(8, 200))).not.toBe(
      JSON.stringify(first),
    )
    const finite = (value: unknown): boolean =>
      typeof value === 'number'
        ? Number.isFinite(value)
        : Array.isArray(value)
          ? value.every(finite)
          : isRecord(value)
            ? Object.values(value).every(finite)
            : true
    expect(first.every(finite)).toBe(true)
    const kinds = new Set(
      first.map((value) =>
        value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value,
      ),
    )
    expect([...kinds].sort()).toEqual(
      ['array', 'boolean', 'null', 'number', 'object', 'string'].sort(),
    )
  })
})

const CONTRACT_SAMPLES: Record<
  Exclude<(typeof APP_BLOCK_KEYS)[number], 'type'>,
  readonly unknown[]
> = {
  value: ['', '<p>Hello</p>', 42, null, {}],
  level: [1, 2, 3, 0, 4, '2', null],
  draft: [true, false, 'true', 1, null],
  checklist: [
    { $ref: '0190a000-0000-7000-8000-000000000001' },
    { $ref: '   ' },
    {},
    null,
  ],
  view: [
    {
      $ref: '0190a000-0000-7000-8000-000000000001',
      block: '0190a000-0000-7000-8000-000000000002',
    },
    { $ref: '0190a000-0000-7000-8000-000000000001', block: '' },
    { $ref: '', block: 'b' },
    null,
  ],
  table: [{ columns: [] }, null, true],
  canvas: [{ objects: [] }, null, 1],
  image: [
    {
      blob: '0190a000-0000-7000-8000-000000000010',
      width: 800,
      height: 600,
      displayWidth: 400,
      alt: 'Diagram',
      align: 'center',
    },
    {
      blob: '0190a000-0000-7000-8000-000000000011',
      width: -1,
      height: 0,
      displayWidth: Number.POSITIVE_INFINITY,
      alt: 123,
      align: 'left',
    },
    { blob: '   ' },
    null,
  ],
  link: [
    {
      href: 'https://example.com/path',
      layout: 'stacked',
      align: 'right',
    },
    {
      href: 'https://example.com/card',
      preview: { title: 'Title', site: 'Example' },
      layout: 'inline',
      align: 'left',
    },
    { href: 'javascript:alert(1)' },
    null,
  ],
  poll: [
    {
      question: 'Lunch?',
      multiple: true,
      closed: true,
      deadline: '2026-12-31T00:00:00Z',
    },
    { question: 123, multiple: false, closed: 'yes', deadline: 42 },
    {},
    null,
  ],
  map: [{ pins: [] }, null, 'x'],
  file: [
    {
      blob: '0190a000-0000-7000-8000-000000000020',
      name: 'report.pdf',
      mediaType: 'application/pdf',
      size: 4096,
      width: 640,
      height: 480,
    },
    {
      blob: '0190a000-0000-7000-8000-000000000021',
      name: 5,
      mediaType: null,
      size: -10,
      width: 0,
      height: -5,
    },
    { blob: '' },
    null,
  ],
  math: [
    { latex: 'E = mc^2' },
    { latex: 'x'.repeat(MAX_MATH_LATEX_LENGTH + 20) },
    { latex: 42 },
    null,
  ],
  embed: [
    { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', height: 420 },
    {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      height: EMBED_MIN_HEIGHT - 50,
    },
    {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      height: EMBED_MAX_HEIGHT + 50,
    },
    { url: 'http://insecure.example.com/embed' },
    null,
  ],
  comments: [
    { title: 'Discussion' },
    { title: 'a'.repeat(MAX_COMMENTS_TITLE_LENGTH + 15) },
    { title: '   ' },
    null,
  ],
  recurring: [
    { title: 'Weekly chores' },
    { title: 'r'.repeat(MAX_RECURRING_TITLE_LENGTH + 15) },
    { title: '' },
    null,
  ],
}

describe('normalizePageBlock with arbitrary values', () => {
  it('reads every name it owns across valid, boundary, and arbitrary values, keeping every other name', () => {
    for (const key of APP_BLOCK_KEYS) {
      if (key === 'type') continue
      const random = seededRandom(seedOf('contract', key))
      const samples: unknown[] = [...CONTRACT_SAMPLES[key]]
      for (let round = 0; round < FUZZ_ROUNDS_PER_KEY; round += 1) {
        samples.push(arbitraryJson(random))
      }
      for (let index = 0; index < samples.length; index += 1) {
        const type = BLOCK_TYPES[index % BLOCK_TYPES.length]
        const stored = samples[index]
        const custom = arbitraryJson(random)
        const raw = { id: 'b1', type, [key]: stored, custom }
        const before = JSON.stringify(raw)
        const block = normalizePageBlock(raw) as unknown as Record<
          string,
          unknown
        >
        expect(block).not.toBeNull()
        expect(block.id).toBe('b1')
        expect(block.type).toBe(type)
        expectPageField(key, stored, block[key])
        expect(block.custom).toBe(custom)
        expect(JSON.stringify(raw)).toBe(before)
      }
    }
  })
  it('reads a type that is no text as empty, and keeps a type it does not draw', () => {
    const random = seededRandom(seedOf('type'))
    for (let round = 0; round < VALUES_PER_FIELD; round += 1) {
      const stored = arbitraryJson(random)
      const block = normalizePageBlock({ id: 'b1', type: stored })
      expect(block?.type).toBe(typeof stored === 'string' ? stored : '')
      expect(isKnownPageBlockType(block?.type)).toBe(
        typeof stored === 'string' &&
          (KNOWN_BLOCK_TYPES as readonly string[]).includes(stored),
      )
    }
  })
  it('never throws for any record, and reads one with no id as no block', () => {
    const random = seededRandom(seedOf('record'))
    for (let round = 0; round < VALUES_PER_FIELD * 4; round += 1) {
      const raw = arbitraryJson(random, { depth: 4 })
      const before = JSON.stringify(raw)
      const block = normalizePageBlock(raw)
      if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') {
        expect(block).toBeNull()
      } else {
        expect(block?.id).toBe(raw.id)
        expect(typeof block?.type).toBe('string')
      }
      expect(JSON.stringify(raw)).toBe(before)
    }
  })
  it('normalizes canvas height when positive and omits invalid heights', () => {
    expect(
      normalizePageBlock({ id: 'cv1', type: 'canvas', height: 520 })?.height,
    ).toBe(520)
    for (const invalid of [0, -10, Number.NaN, '500', null, true]) {
      expect(
        normalizePageBlock({ id: 'cv1', type: 'canvas', height: invalid }),
      ).not.toHaveProperty('height')
    }
  })
})

describe('normalizeEntry with arbitrary values', () => {
  const expectZero = (
    shown: ReturnType<typeof normalizeEntry>,
    except: string,
  ) => {
    if (except !== 'checked') expect(shown.checked).toBe(false)
    if (except !== 'label') expect(shown.label).toBe('')
    if (except !== 'indent') expect(shown.indent).toBe(0)
  }
  it('reads each declared field of another type as its zero value and the stored block unchanged', () => {
    for (const field of ['checked', 'label', 'indent', 'page']) {
      const random = seededRandom(seedOf('entry', field))
      for (let round = 0; round < VALUES_PER_FIELD; round += 1) {
        const stored = arbitraryJson(random)
        const custom = arbitraryJson(random)
        const block: CoreBlock = {
          id: 'e1',
          type: 'entry',
          [field]: stored,
          custom,
        }
        const before = JSON.stringify(block)
        const shown = normalizeEntry(block)
        expect(shown.id).toBe('e1')
        expectZero(shown, field)
        switch (field) {
          case 'checked':
            expect(shown.checked).toBe(stored === true)
            break
          case 'label':
            expect(shown.label).toBe(typeof stored === 'string' ? stored : '')
            break
          case 'indent':
            expect(Number.isInteger(shown.indent)).toBe(true)
            expect(shown.indent).toBe(
              typeof stored === 'number' &&
                Number.isInteger(stored) &&
                stored > 0
                ? Math.min(stored, MAX_CHECKLIST_INDENT)
                : 0,
            )
            break
          default:
            expect(shown).not.toHaveProperty('page')
        }
        expect(JSON.stringify(block)).toBe(before)
        expect(block.custom).toBe(custom)
      }
    }
  })
  it('never throws for an entry holding anything in any name', () => {
    const random = seededRandom(seedOf('entry', 'record'))
    for (let round = 0; round < VALUES_PER_FIELD * 4; round += 1) {
      const fields = arbitraryJson(random, { depth: 4 })
      const block = { ...(isRecord(fields) ? fields : {}), id: 'e1' }
      const shown = normalizeEntry(block)
      expect(typeof shown.checked).toBe('boolean')
      expect(typeof shown.label).toBe('string')
      expect(shown.indent).toBeGreaterThanOrEqual(0)
      expect(shown.indent).toBeLessThanOrEqual(MAX_CHECKLIST_INDENT)
    }
  })
})

describe('normalizeColumn and normalizeRow with arbitrary values', () => {
  it('never throws for a column holding anything in name or columnType', () => {
    const random = seededRandom(seedOf('column', 'record'))
    const allowed = new Set<string>(
      PROPERTY_TYPE_OPTIONS.map((option) => option.value),
    )
    for (let round = 0; round < VALUES_PER_FIELD * 2; round += 1) {
      const fields = arbitraryJson(random, { depth: 4 })
      const block = {
        ...(isRecord(fields) ? fields : {}),
        id: 'c1',
        type: 'column',
      }
      const shown = normalizeColumn(block)
      expect(shown.id).toBe('c1')
      expect(typeof shown.name).toBe('string')
      expect(allowed.has(shown.type)).toBe(true)
    }
  })
  it('never throws for a row holding arbitrary cell fields and strips id/type/parent', () => {
    const random = seededRandom(seedOf('row', 'record'))
    for (let round = 0; round < VALUES_PER_FIELD * 2; round += 1) {
      const fields = arbitraryJson(random, { depth: 4 })
      const block = {
        ...(isRecord(fields) ? fields : {}),
        id: 'r1',
        type: 'row',
        parent: 't1',
      }
      const shown = normalizeRow(block)
      expect(shown.id).toBe('r1')
      expect(shown.cells).not.toHaveProperty('id')
      expect(shown.cells).not.toHaveProperty('type')
      expect(shown.cells).not.toHaveProperty('parent')
    }
  })
  it('tolerantly normalizes map display fields on map blocks', () => {
    const shown = normalizePageBlock({
      id: 'm1',
      type: 'map',
      height: 480,
      basemap: 'satellite',
      mapTheme: 'invalid',
      projection: 'globe',
      labels: false,
      buildings3d: 'nope',
      terrain: true,
      tilt3d: 123,
      pinLabels: false,
      scale: 'imperial',
    })
    expect(shown).toEqual({
      id: 'm1',
      type: 'map',
      height: 480,
      basemap: 'satellite',
      projection: 'globe',
      labels: false,
      terrain: true,
      pinLabels: false,
      scale: 'imperial',
    })
  })
})
