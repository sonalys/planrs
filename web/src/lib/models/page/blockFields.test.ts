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
import { MAX_MAP_HEIGHT, MAX_MAP_ZOOM, MIN_MAP_HEIGHT, MIN_MAP_ZOOM } from './map'
import { MAX_MATH_LATEX_LENGTH } from './math'
import { PROPERTY_TYPE_OPTIONS } from './properties'
import type { CoreBlock } from '@/lib/models/types'

/*
 * DR-0067: any writer may store any plain value in any of a block's names.
 * Every known field of every block type, and each declared field of an entry,
 * is filled with generated values (`arbitraryJson`): the normalizers never
 * throw, read a value of another type as its type's zero value, keep a value
 * of the right type, pass every name they do not know through as stored, and
 * never change the block they read.
 */

/** How many generated values each field is filled with. */
const VALUES_PER_FIELD = 500

/** The page block types the app draws. */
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
] as const

/** The page block types the app draws, and two it does not. */
const BLOCK_TYPES: readonly string[] = [
  ...KNOWN_BLOCK_TYPES,
  'unknown_widget',
  '',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Text that is not blank. */
function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** A finite number above zero. */
function isPositive(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** A stable seed for each field, so each gets values of its own. */
function seedOf(...names: string[]): number {
  let hash = 2166136261
  for (const char of names.join('|')) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  }
  return hash >>> 0
}

/**
 * Whether `shown`, what a page block shows for `key`, has the shape the app
 * draws, given `stored`, what the block holds.
 */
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
      // FR-TABLE-106: legacy `block.table` payload is unread.
      expect(shown).toBeUndefined()
      return
    case 'canvas':
      // FR-CANVAS-234 (DR-0060 stage 4): legacy `block.canvas` payload is unread.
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
    case 'map': {
      if (shown === undefined) return
      expect(isRecord(shown)).toBe(true)
      const map = shown as Record<string, unknown>
      expect(typeof map.lat).toBe('number')
      expect(Number.isFinite(map.lat)).toBe(true)
      expect(map.lat as number).toBeGreaterThanOrEqual(-90)
      expect(map.lat as number).toBeLessThanOrEqual(90)
      expect(typeof map.lng).toBe('number')
      expect(Number.isFinite(map.lng)).toBe(true)
      expect(map.lng as number).toBeGreaterThanOrEqual(-180)
      expect(map.lng as number).toBeLessThanOrEqual(180)
      if ('zoom' in map) {
        expect(Number.isInteger(map.zoom)).toBe(true)
        expect(map.zoom as number).toBeGreaterThanOrEqual(MIN_MAP_ZOOM)
        expect(map.zoom as number).toBeLessThanOrEqual(MAX_MAP_ZOOM)
      }
      if ('height' in map) {
        expect(Number.isInteger(map.height)).toBe(true)
        expect(map.height as number).toBeGreaterThanOrEqual(MIN_MAP_HEIGHT)
        expect(map.height as number).toBeLessThanOrEqual(MAX_MAP_HEIGHT)
      }
      if ('label' in map) expect(isName(map.label)).toBe(true)
      return
    }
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
    // Every kind of value comes up.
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

describe('normalizePageBlock with arbitrary values', () => {
  // FR-SECTION-118, FR-SECTION-120, FR-COLLAB-040 (DR-0067). Every block
  // type times every name times many seeded values: under the full suite's
  // load this takes longer than the default five seconds.
  it('reads every name it owns, of every block type, as what it draws, keeping every other name', {
    timeout: 30_000,
  }, () => {
    for (const type of BLOCK_TYPES) {
      for (const key of APP_BLOCK_KEYS) {
        if (key === 'type') continue
        const random = seededRandom(seedOf(type, key))
        for (let round = 0; round < VALUES_PER_FIELD; round += 1) {
          const stored = arbitraryJson(random)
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
          // A name the app does not know passes through as stored.
          expect(block.custom).toBe(custom)
          // The stored block is never changed.
          expect(JSON.stringify(raw)).toBe(before)
        }
      }
    }
  })

  // FR-SECTION-118 (DR-0067)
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

  // FR-COLLAB-040, NFR-RELIABILITY-030 (DR-0067)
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
  // FR-COLLAB-085: a canvas block keeps a positive finite height and drops any other value.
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

  // FR-CHECK-073, FR-COLLAB-040 (DR-0067)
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
            // FR-CHECK-092: a page it holds, whatever it is, is not read.
            expect(shown).not.toHaveProperty('page')
        }
        // The stored block keeps every name, the unknown one included.
        expect(JSON.stringify(block)).toBe(before)
        expect(block.custom).toBe(custom)
      }
    }
  })

  // FR-CHECK-073, NFR-RELIABILITY-030 (DR-0067)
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
  // FR-TABLE-107, FR-COLLAB-040, NFR-RELIABILITY-030 (DR-0067)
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

  // FR-TABLE-107, FR-COLLAB-040, NFR-RELIABILITY-030 (DR-0067)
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
})
