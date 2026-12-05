import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  type AttributeSpec,
  type MarkSpec,
  Node,
  type NodeSpec,
  Schema,
} from '@tiptap/pm/model'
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
 * The schema is built here from `names.json` because the editor still
 * names its nodes as Tiptap does (`flowSection`, `userMention`,
 * `documentReference`) until package 5 renames them; that package swaps
 * this check to the editor's own schema (`editorSchemaExtensions`).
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

type Names = ReturnType<typeof richTextNames>
type Attribute = Names['elements'][string]['attributes'][string]

/** The content expression for each `holds` of `names.json`'s `holdsMeans`. */
const CONTENT: Record<string, string> = {
  blocks: 'block*',
  doc: 'doc',
  inline: 'inline*',
  li: 'li*',
  nothing: '',
  'p, then blocks': 'p block*',
  text: 'text*',
}

/** The group of each kind of `names.json`'s `kinds`; none is held by name. */
const GROUP: Record<string, string | undefined> = {
  atom: 'inline',
  block: 'block',
  container: undefined,
  inline: 'inline',
  'list-item': undefined,
}

/**
 * An attribute as ProseMirror checks it: a required one with no default, an
 * always-stored one present with its type, any other its type or null.
 */
function attribute(attr: Attribute): AttributeSpec {
  const type = attr.type === 'string or null' ? 'string|null' : attr.type
  if (attr.required) return { validate: type }
  if (attr.alwaysStored) return { default: attr.default, validate: type }
  return { default: null, validate: `${type}|null` }
}

/** A ProseMirror schema of the format, from its vocabulary. */
function schemaOf(names: Names): Schema {
  const nodes: Record<string, NodeSpec> = { text: { group: 'inline' } }
  for (const [name, element] of Object.entries(names.elements)) {
    const content = CONTENT[element.holds]
    if (content === undefined || !Object.hasOwn(GROUP, element.kind)) {
      throw new Error(`${name}: ${element.kind} holding ${element.holds}`)
    }
    nodes[name] = {
      content,
      group: GROUP[element.kind],
      inline: element.kind === 'inline' || element.kind === 'atom',
      atom: element.kind === 'atom',
      marks: element.holds === 'text' ? '' : undefined,
      attrs: Object.fromEntries(
        Object.entries(element.attributes).map(([key, attr]) => [
          key,
          attribute(attr),
        ]),
      ),
    }
  }
  // Declared in the canonical order, so ProseMirror ranks a run's marks as
  // the format orders them.
  const marks: Record<string, MarkSpec> = {}
  for (const name of names.markOrder) {
    const keys = names.marks[name]?.keys ?? {}
    marks[name] = {
      attrs: Object.fromEntries(
        Object.entries(keys).map(([key, { type }]) => [
          key,
          type === 'string or null'
            ? { default: null, validate: 'string|null' }
            : { validate: type },
        ]),
      ),
      excludes: names.excludes[name] === 'every other mark' ? '_' : undefined,
    }
  }
  return new Schema({ nodes, marks, topNode: 'doc' })
}

describe('rich-text fixtures through WASM (DR-0068 package 3)', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('finds the fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(80)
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
    const schema = schemaOf(richTextNames())
    for (const { name, meta, tree: golden } of values) {
      const pm = richTextToPm(golden)
      if (!('doc' in pm)) throw new Error(`${name}: ${pm.error}`)
      const node = Node.fromJSON(schema, pm.doc)
      expect(() => node.check(), name).not.toThrow()
      // ProseMirror writes it back as given: marks in its order, every
      // attribute declared, no text node to join.
      expect(node.toJSON(), name).toEqual(pm.doc)
      expect(richTextFromPm(JSON.stringify(pm.doc), meta.limits), name).toEqual(
        { tree: conformed(name, golden) },
      )
    }
  })

  it('gives the vocabulary of names.json', () => {
    expect(richTextNames()).toEqual(JSON.parse(read('names.json')))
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
