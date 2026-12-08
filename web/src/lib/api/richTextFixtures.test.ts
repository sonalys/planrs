import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getSchema } from '@tiptap/core'
import { Node } from '@tiptap/pm/model'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  conformRichText,
  initWasm,
  isCanonicalV1,
  parseRichText,
  type RichTextLimits,
  type RichTextNode,
  type RichTextScope,
  richTextFromPm,
  richTextNames,
  richTextPlain,
  richTextToPm,
  serializeRichText,
} from './wasm'
import { editorSchemaExtensions } from '@/lib/editor/editorSchema'
import { strictAttributes } from '@/lib/editor/formatConstraints'

/*
 * DR-0068 package 3, web parity: every frozen fixture of the rich-text
 * format (`fixtures/rich-text/v1/`, written by the native crate in
 * `crates/planrs-richtext/tests/fixtures.rs`) goes through the core's WASM
 * build and gives the native goldens, and the ProseMirror JSON it gives
 * passes a schema built from `names.json`. Each fixture's `.meta.json`
 * says how it is checked, never its name.
 *
 * JSON is compared by its parsed value, never by its bytes: the fixtures
 * spell a whole double with `.0` (DR-0068 (i)), which JavaScript does not.
 * The canonical XML form is compared byte for byte.
 *
 * The ProseMirror JSON is checked against the editor's own schema
 * (`editorSchemaExtensions`, DR-0068 package 5 step 5d-2), which carries the
 * format's constraints (`formatConstraints.ts`: `oneOf`, `min`, `max`,
 * `integer`, `nonEmpty`, `emptyIsAbsent`, `pattern`, and no character XML
 * forbids) and `code`'s `excludes`, enforced under `strictAttributes`, as
 * the editor's write check and its misfit check enforce them. What it
 * cannot check, the core's validator and the fixtures' other checks hold:
 * the depth limits, which ProseMirror has none of; a value's completeness
 * (ProseMirror fills a missing attribute with its default, so the JSON is
 * also written back and compared); the order of marks (ProseMirror sorts
 * them as it reads, hence the same comparison); and a `ref`'s `path`
 * past `maxSegments`, which names no value yet is stored as written. An
 * empty value is no editor's document (an editor holds a block), so only
 * its JSON is compared.
 */

// Tests run from `web/`, as `src/test/setup.ts` assumes.
const DIR = resolve('../fixtures/rich-text/v1')

type Meta = {
  input: 'xml' | 'stored'
  scope: RichTextScope
  limits: RichTextLimits
  richText: boolean
  canonical: boolean
}

type Fixture = {
  name: string
  meta: Meta
  /** The input's text: `.xml` or `.input.json`, as the metadata names. */
  input: string
  /** `.tree.json`, `.stored.json`, and `.canonical.xml`, as written. */
  tree: string
  stored: string
  canonical: string
}

function read(file: string): string {
  return readFileSync(resolve(DIR, file), 'utf8')
}

const fixtures: Fixture[] = readdirSync(DIR)
  .filter((file) => file.endsWith('.meta.json'))
  .map((file) => {
    const name = file.slice(0, -'.meta.json'.length)
    const meta = JSON.parse(read(file)) as Meta
    return {
      name,
      meta,
      input: read(meta.input === 'xml' ? `${name}.xml` : `${name}.input.json`),
      tree: read(`${name}.tree.json`),
      stored: read(`${name}.stored.json`),
      canonical: read(`${name}.canonical.xml`),
    }
  })

const values = fixtures.filter((fixture) => fixture.meta.scope === 'value')

/** Every fixture's name, by its `.tree.json`, whatever its metadata. */
const named = readdirSync(DIR)
  .filter((file) => file.endsWith('.tree.json'))
  .map((file) => file.slice(0, -'.tree.json'.length))

function tree(json: string): RichTextNode[] {
  return JSON.parse(json) as RichTextNode[]
}

/** What a tree reads as, or a failure naming what was not read. */
function conformed(name: string, json: string): RichTextNode[] {
  const read = conformRichText(json)
  if (!('tree' in read)) throw new Error(`${name}: conform: ${read.error}`)
  return read.tree
}

/** The XML a tree spells, or a failure naming what was not read. */
function spelled(name: string, json: string): string {
  const read = serializeRichText(json)
  if (!('xml' in read)) throw new Error(`${name}: serialize: ${read.error}`)
  return read.xml
}


/** The editor's schema of a value: blocks, headings, and every mark. */
const editorSchema = getSchema(editorSchemaExtensions({ heading: true }))

type Names = ReturnType<typeof richTextNames>

describe('rich-text fixtures through WASM (DR-0068 package 3)', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('finds every fixture, each with its metadata', () => {
    for (const name of named) {
      expect(existsSync(resolve(DIR, `${name}.meta.json`)), name).toBe(true)
    }
    expect(fixtures.map(({ name }) => name).sort()).toEqual([...named].sort())
    expect(fixtures.length).toBeGreaterThan(0)
    expect(values.length).toBeGreaterThan(0)
  })

  it('reads every input as its tree, rich or literal as its metadata says', () => {
    for (const { name, meta, input, tree: golden } of fixtures) {
      if (meta.input === 'xml') {
        const read = parseRichText(input, meta.limits)
        expect(read.kind, `${name}: richText`).toBe(
          meta.richText ? 'richText' : 'literal',
        )
        expect('tree' in read && read.tree, name).toEqual(tree(golden))
      } else {
        // A stored input reads as what its spelling reads as.
        const read = parseRichText(spelled(name, input), meta.limits)
        expect(read, name).toEqual({ kind: 'richText', tree: tree(golden) })
      }
    }
  })

  it('spells each tree and its stored shape as its canonical form, which reads back', () => {
    for (const { name, meta, tree: golden, stored, canonical } of fixtures) {
      expect(spelled(name, golden), `${name}.tree.json`).toBe(canonical)
      expect(spelled(name, stored), `${name}.stored.json`).toBe(canonical)
      // As the browser hands a tree: parsed by JavaScript and spelled again.
      const handed = JSON.stringify(JSON.parse(stored))
      expect(spelled(name, handed), `${name}: as JavaScript spells it`).toBe(
        canonical,
      )
      expect(parseRichText(canonical, meta.limits), name).toEqual({
        kind: 'richText',
        tree: tree(golden),
      })
    }
  })

  it('isCanonicalV1 holds exactly for the fixtures called canonical', () => {
    for (const { name, meta, tree: golden, stored } of fixtures) {
      expect(isCanonicalV1(golden, meta.scope), name).toBe(meta.canonical)
      expect(isCanonicalV1(stored, meta.scope), name).toBe(meta.canonical)
    }
  })

  it('conforms a value to a canonical one, and keeps a canonical value', () => {
    for (const { name, meta, tree: golden } of values) {
      const value = conformed(name, golden)
      expect(isCanonicalV1(JSON.stringify(value), 'value'), name).toBe(true)
      if (meta.canonical) expect(value, name).toEqual(tree(golden))
    }
  })

  it("gives a value's ProseMirror JSON, which passes the schema and reads back as the value conformed", () => {
    for (const { name, meta, tree: golden } of values) {
      const pm = richTextToPm(golden)
      if (!('doc' in pm)) throw new Error(`${name}: ${pm.error}`)
      const node = Node.fromJSON(editorSchema, pm.doc)
      if (node.childCount > 0) {
        expect(() => strictAttributes(() => node.check()), name).not.toThrow()
      }
      // ProseMirror writes it back as given: marks in its order, every
      // attribute declared, no text node to join.
      expect(node.toJSON(), name).toEqual(pm.doc)
      expect(richTextFromPm(JSON.stringify(pm.doc), meta.limits), name).toEqual(
        { tree: conformed(name, golden) },
      )
    }
  })

  it("refuses through the editor's schema a value outside an attribute's or a mark key's constraints", () => {
    const schema = editorSchema
    // A list holds at least one item in the editor, as ProseMirror's lists
    // do; the format reads an empty one too (`li*`), which no writer stores.
    const marked = (marks: unknown[]) => ({
      type: 'p',
      attrs: { align: null },
      content: [{ type: 'text', text: 'x', marks }],
    })
    const mention = (user: string, label = '') => ({
      type: 'p',
      attrs: { align: null },
      content: [{ type: 'mention', attrs: { user, label } }],
    })
    // Each pair differs only in one value: the first is held, the second
    // breaks the constraint named.
    const pairs: [string, unknown, unknown][] = [
      [
        'max',
        { type: 'h', attrs: { align: null, level: 6 } },
        { type: 'h', attrs: { align: null, level: 7 } },
      ],
      [
        'integer',
        { type: 'h', attrs: { align: null, level: 2 } },
        { type: 'h', attrs: { align: null, level: 1.5 } },
      ],
      [
        'min',
        { type: 'ol', attrs: { start: 0, type: null }, content: [{ type: 'li', content: [{ type: 'p', attrs: { align: null } }] }] },
        { type: 'ol', attrs: { start: -1, type: null }, content: [{ type: 'li', content: [{ type: 'p', attrs: { align: null } }] }] },
      ],
      [
        'oneOf',
        { type: 'ol', attrs: { start: 1, type: 'a' }, content: [{ type: 'li', content: [{ type: 'p', attrs: { align: null } }] }] },
        { type: 'ol', attrs: { start: 1, type: 'b' }, content: [{ type: 'li', content: [{ type: 'p', attrs: { align: null } }] }] },
      ],
      [
        'emptyIsAbsent',
        { type: 'p', attrs: { align: 'center' } },
        { type: 'p', attrs: { align: '' } },
      ],
      ['nonEmpty', mention('u1'), mention('')],
      [
        'pattern',
        marked([{ type: 'color', attrs: { value: '#00ff00' } }]),
        marked([{ type: 'color', attrs: { value: 'red' } }]),
      ],
      [
        'emptyIsAbsent of a mark key',
        marked([{ type: 'link', attrs: { href: 'h', title: null } }]),
        marked([{ type: 'link', attrs: { href: 'h', title: '' } }]),
      ],
      [
        "the pattern's end anchor",
        marked([{ type: 'color', attrs: { value: '#00ff00' } }]),
        marked([{ type: 'color', attrs: { value: '#00ff00\n' } }]),
      ],
      [
        'excludes: code with another mark',
        marked([{ type: 'b' }, { type: 'i' }]),
        marked([{ type: 'b' }, { type: 'code' }]),
      ],
      [
        'null in a required attribute',
        mention('u1'),
        {
          type: 'p',
          attrs: { align: null },
          content: [{ type: 'mention', attrs: { user: null, label: '' } }],
        },
      ],
      [
        'a required attribute missing',
        mention('u1'),
        {
          type: 'p',
          attrs: { align: null },
          content: [{ type: 'mention', attrs: { label: '' } }],
        },
      ],
      [
        'a value of the wrong type',
        { type: 'h', attrs: { align: null, level: 2 } },
        { type: 'h', attrs: { align: null, level: '2' } },
      ],
      [
        'a character XML forbids, in an attribute',
        mention('u1', 'A'),
        mention('u1', 'A\u0001'),
      ],
      [
        'a character XML forbids, in a mark key',
        marked([{ type: 'link', attrs: { href: 'h', title: null } }]),
        marked([{ type: 'link', attrs: { href: 'h￾', title: null } }]),
      ],
    ]
    const doc = (node: unknown) => () =>
      strictAttributes(() =>
        Node.fromJSON(schema, { type: 'doc', content: [node] }).check(),
      )
    for (const [constraint, held, broken] of pairs) {
      expect(doc(held), constraint).not.toThrow()
      expect(doc(broken), constraint).toThrow(RangeError)
    }
  })

  it("carries every element, attribute, and mark of names.json, each attribute with its constraint", () => {
    const names = JSON.parse(read('names.json')) as Names
    // Containers bind as units or are the page's (a label's and its `doc`,
    // a section and a widget); a value's editor holds the rest.
    const units = new Set(['doc', 'label', 'section', 'widget'])
    for (const [name, element] of Object.entries(names.elements)) {
      if (units.has(name)) continue
      const type = editorSchema.nodes[name]
      expect(type, name).toBeDefined()
      for (const attribute of Object.keys(element.attributes)) {
        const spec = type?.spec.attrs?.[attribute]
        expect(spec, `${name}.${attribute}`).toBeDefined()
        expect(typeof spec?.validate, `${name}.${attribute}`).toBe('function')
      }
      // No attribute of the editor's own beside the format's.
      expect(Object.keys(type?.spec.attrs ?? {}).sort(), name).toEqual(
        Object.keys(element.attributes).sort(),
      )
    }
    expect(Object.keys(editorSchema.marks)).toEqual(names.markOrder)
    for (const [name, mark] of Object.entries(names.marks)) {
      const spec = editorSchema.marks[name]?.spec
      expect(Object.keys(spec?.attrs ?? {}).sort(), name).toEqual(
        Object.keys(mark.keys).sort(),
      )
    }
    expect(editorSchema.marks.code?.spec.excludes).toBe('_')
  })

  it('gives the vocabulary of names.json', () => {
    expect(richTextNames()).toEqual(JSON.parse(read('names.json')))
  })

  /** `depth` arrays, each holding the next. */
  function nestedArrays(depth: number): unknown {
    let value: unknown = []
    for (let level = 1; level < depth; level++) value = [value]
    return value
  }

  /**
   * The deepest tree the root may hold: 98 quotes around a `p` whose text
   * lies at depth 100, its run carrying an `x-mark` whose value nests
   * `markNesting` arrays. At 127 its JSON nests 330 levels, as deep as a
   * tree's JSON may (`MAX_JSON_NESTING`); at 128, 331.
   */
  function deepestTree(markNesting: number): string {
    let node = {
      element: 'p',
      children: [
        {
          text: [
            {
              insert: 'deep',
              attributes: { 'x-mark': nestedArrays(markNesting) },
            },
          ],
        },
      ],
    } as RichTextNode
    for (let level = 0; level < 98; level++) {
      node = { element: 'quote', children: [node] }
    }
    return JSON.stringify([node])
  }

  /** `quotes` quotes around a paragraph: canonical while it fits. */
  function canonicalTree(quotes: number): string {
    let node = {
      element: 'p',
      children: [{ text: [{ insert: 'deep' }] }],
    } as RichTextNode
    for (let level = 0; level < quotes; level++) {
      node = { element: 'quote', children: [node] }
    }
    return JSON.stringify([node])
  }

  /** The same tree as ProseMirror JSON, its mark's attributes nesting. */
  function deepestPm(attrsNesting: number): string {
    let node: unknown = {
      type: 'p',
      content: [
        {
          type: 'text',
          text: 'deep',
          marks: [{ type: 'x-mark', attrs: { v: nestedArrays(attrsNesting) } }],
        },
      ],
    }
    for (let level = 0; level < 98; level++) {
      node = { type: 'quote', content: [node] }
    }
    return JSON.stringify({ type: 'doc', content: [node] })
  }

  it('holds the deepest tree through every export, and refuses one level more', () => {
    // The WASM's stack holds JSON nested 330 levels (DR-0068 package 3).
    const deepest = deepestTree(127)
    const xml = spelled('deepest', deepest)
    expect(parseRichText(xml, 'root')).toEqual({
      kind: 'richText',
      tree: tree(deepest),
    })
    expect('tree' in conformRichText(deepest)).toBe(true)
    // The validator reads the deepest tree a value holds, and not one
    // level more.
    expect(isCanonicalV1(canonicalTree(98), 'value')).toBe(true)
    expect(richTextPlain(deepest)).toEqual({ text: 'deep' })
    expect('doc' in richTextToPm(deepest)).toBe(true)
    const fromPm = richTextFromPm(deepestPm(126), 'root')
    expect('tree' in fromPm, JSON.stringify(fromPm).slice(0, 80)).toBe(true)
    const deeper = deepestTree(128)
    expect(serializeRichText(deeper)).toEqual({ error: 'tooDeep' })
    expect(conformRichText(deeper)).toEqual({ error: 'tooDeep' })
    expect(richTextPlain(deeper)).toEqual({ error: 'tooDeep' })
    expect(richTextToPm(deeper)).toEqual({ error: 'tooDeep' })
    expect(isCanonicalV1(canonicalTree(99), 'value')).toBe(false)
    expect(richTextFromPm(deepestPm(127), 'root')).toEqual({ error: 'tooDeep' })
  })

  it('answers at its boundaries, and throws only for a name it does not have', () => {
    expect(() => parseRichText('a', 'section' as RichTextLimits)).toThrow()
    expect(() => richTextFromPm('{}', 'Body' as RichTextLimits)).toThrow()
    expect(() => isCanonicalV1('[]', 'values' as RichTextScope)).toThrow()
    const embed = [
      {
        element: 'p',
        children: [{ text: [{ insert: 'a' }, { insert: { image: 'x' } }] }],
      },
    ]
    expect(isCanonicalV1(JSON.stringify(embed), 'value')).toBe(false)
    // A value nested past 127 levels refuses the strict read rather than
    // being left out: the paragraph is canonical only without it.
    const plain = { element: 'p', children: [{ text: [{ insert: 'a' }] }] }
    expect(isCanonicalV1(JSON.stringify([plain]), 'value')).toBe(true)
    const deepAlign = { ...plain, attrs: { align: nestedArrays(128) } }
    expect(isCanonicalV1(JSON.stringify([deepAlign]), 'value')).toBe(false)
    const limit = 256 * 1024
    expect(richTextFromPm(`"${'x'.repeat(limit)}"`, 'body')).toEqual({
      error: 'tooLarge',
    })
    expect(parseRichText('x'.repeat(limit + 1), 'body')).toEqual({
      kind: 'refused',
    })
    // A lone surrogate crosses into the core as U+FFFD; escaped in a
    // tree's JSON, it is not JSON the core reads.
    expect(parseRichText('a\uD800b', 'body')).toMatchObject({
      kind: 'literal',
      text: 'a\uFFFDb',
    })
    expect(
      serializeRichText(
        '[{"element":"p","children":[{"text":[{"insert":"\\ud800"}]}]}]',
      ),
    ).toEqual({ error: 'malformed' })
  })

  it('reads plain text from a tree, and answers for one it does not read', () => {
    const text = (insert: string) => ({ text: [{ insert }] })
    const blocks = [
      {
        element: 'p',
        children: [
          { text: [{ insert: 'a' }, { insert: 'b', attributes: { b: {} } }] },
        ],
      },
      { element: 'p' },
      {
        element: 'p',
        children: [text('c'), { element: 'br' }, text('d')],
      },
    ]
    expect(richTextPlain(JSON.stringify(blocks))).toEqual({
      text: 'ab\n\nc\nd',
    })
    const atoms = [
      {
        element: 'p',
        children: [
          text('hi '),
          { element: 'mention', attrs: { user: 'u1', label: 'Ana' } },
          text(', see '),
          { element: 'ref', attrs: { doc: 'd1', label: 'Plan' } },
        ],
      },
    ]
    expect(richTextPlain(JSON.stringify(atoms))).toEqual({
      text: 'hi @Ana, see Plan',
    })
    expect(richTextPlain('{"element":"p"}')).toEqual({ error: 'malformed' })
    expect(richTextPlain('['.repeat(100_000))).toEqual({ error: 'tooDeep' })
  })
})
