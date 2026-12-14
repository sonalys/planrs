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

  input: string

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

const named = readdirSync(DIR)
  .filter((file) => file.endsWith('.tree.json'))
  .map((file) => file.slice(0, -'.tree.json'.length))

function tree(json: string): RichTextNode[] {
  return JSON.parse(json) as RichTextNode[]
}

function conformed(name: string, json: string): RichTextNode[] {
  const read = conformRichText(json)
  if (!('tree' in read)) throw new Error(`${name}: conform: ${read.error}`)
  return read.tree
}

function spelled(name: string, json: string): string {
  const read = serializeRichText(json)
  if (!('xml' in read)) throw new Error(`${name}: serialize: ${read.error}`)
  return read.xml
}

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
        const read = parseRichText(spelled(name, input), meta.limits)
        expect(read, name).toEqual({ kind: 'richText', tree: tree(golden) })
      }
    }
  })

  it('spells each tree and its stored shape as its canonical form, which reads back', () => {
    for (const { name, meta, tree: golden, stored, canonical } of fixtures) {
      expect(spelled(name, golden), `${name}.tree.json`).toBe(canonical)
      expect(spelled(name, stored), `${name}.stored.json`).toBe(canonical)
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
      expect(node.toJSON(), name).toEqual(pm.doc)
      expect(richTextFromPm(JSON.stringify(pm.doc), meta.limits), name).toEqual(
        { tree: conformed(name, golden) },
      )
    }
  })

  it("refuses through the editor's schema a value outside an attribute's or a mark key's constraints", () => {
    const schema = editorSchema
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
        {
          type: 'ol',
          attrs: { start: 0, type: null },
          content: [
            { type: 'li', content: [{ type: 'p', attrs: { align: null } }] },
          ],
        },
        {
          type: 'ol',
          attrs: { start: -1, type: null },
          content: [
            { type: 'li', content: [{ type: 'p', attrs: { align: null } }] },
          ],
        },
      ],
      [
        'oneOf',
        {
          type: 'ol',
          attrs: { start: 1, type: 'a' },
          content: [
            { type: 'li', content: [{ type: 'p', attrs: { align: null } }] },
          ],
        },
        {
          type: 'ol',
          attrs: { start: 1, type: 'b' },
          content: [
            { type: 'li', content: [{ type: 'p', attrs: { align: null } }] },
          ],
        },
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

  it('carries every element, attribute, and mark of names.json, each attribute with its constraint', () => {
    const names = JSON.parse(read('names.json')) as Names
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

  function nestedArrays(depth: number): unknown {
    let value: unknown = []
    for (let level = 1; level < depth; level++) value = [value]
    return value
  }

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
    const deepest = deepestTree(127)
    const xml = spelled('deepest', deepest)
    expect(parseRichText(xml, 'root')).toEqual({
      kind: 'richText',
      tree: tree(deepest),
    })
    expect('tree' in conformRichText(deepest)).toBe(true)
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
