// DR-0074 decisions 3 and 7 (package E3): the field's schema holds every
// document of the shared vectors (`crates/planrs-automation/tests/
// document-vectors.json`, written by the crate) as the core's ProseMirror
// JSON, unchanged, at the positions the core's span map gives; its JSON
// writes back as the same canonical XML; and each paste's import loads.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getSchema } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  type ExpressionPmNode,
  expressionPmFromXml,
  expressionXmlFromPm,
  importExpressionText,
  initWasm,
} from '@/lib/api/wasm'
import { atomLabel, type ExpressionNames, expressionExtensions, NO_NAMES } from './expressionSchema'

interface GenerationVector {
  name: string
  item: string | null
  xml: string
  rhai: string
  spans: [number, number, number, number, 'linear' | 'whole'][]
  nodes: { kind: string; position: number; rhai: [number, number] }[]
  problems: { from: number; to: number }[]
}

interface ImportVector {
  name: string
  item: string | null
  rhai: string
  template: boolean
  /** Null when it is no text value; absent when refused. */
  xml?: string | null
  /** Where a character XML forbids is, when the paste is refused. */
  forbidden?: number
}

const vectors = JSON.parse(
  readFileSync(resolve('../crates/planrs-automation/tests/document-vectors.json'), 'utf8'),
) as { generation: GenerationVector[]; import: ImportVector[] }

const schema = getSchema(expressionExtensions({ names: () => NO_NAMES }))

function load(xml: string): { pm: ExpressionPmNode; doc: ProseMirrorNode } {
  const read = expressionPmFromXml(xml)
  if (!('doc' in read)) throw new Error(`${xml}: ${JSON.stringify(read)}`)
  const doc = schema.nodeFromJSON(read.doc)
  doc.check()
  return { pm: read.doc, doc }
}

beforeAll(async () => {
  await initWasm()
})

describe('the expression field’s schema (DR-0074 decision 7)', () => {
  it('holds the vectors’ documents', () => {
    expect(vectors.generation.length).toBeGreaterThan(10)
  })

  for (const vector of vectors.generation) {
    it(`holds ${vector.name} as the core’s JSON, at the core’s positions`, () => {
      const { pm, doc } = load(vector.xml)
      // The schema keeps the core's JSON as it is…
      expect(doc.toJSON()).toEqual(pm)
      // …which writes back as the same canonical XML.
      expect(expressionXmlFromPm(doc.toJSON())).toEqual({ xml: vector.xml, canonical: null })
      // Each node where the span map puts it.
      for (const node of vector.nodes) {
        expect(doc.nodeAt(node.position)?.type.name, `${node.kind} at ${node.position}`).toBe(
          node.kind,
        )
      }
      // Each linear span's text is the Rhai it copies, one unit for one.
      for (const [rhaiFrom, rhaiTo, from, to, kind] of vector.spans) {
        if (kind !== 'linear') continue
        expect(doc.textBetween(from, to)).toBe(vector.rhai.slice(rhaiFrom, rhaiTo))
      }
      // The map ends where the document's content does: past a paragraph's
      // content, or past a template's closing edge.
      const end = vector.spans.at(-1)?.[3]
      if (end !== undefined) {
        const block = doc.firstChild
        expect(end).toBe(
          block?.type.name === 'template' ? doc.content.size : doc.content.size - 1,
        )
      }
      for (const problem of vector.problems) {
        expect(problem.to).toBeLessThanOrEqual(doc.content.size)
      }
    })
  }

  for (const vector of vectors.import) {
    it(`imports ${vector.name} as the core says`, () => {
      const imported = importExpressionText(vector.rhai, vector.item ?? '', vector.template)
      if (vector.forbidden !== undefined) {
        // FR-AUTO-220: refused, and where.
        expect(imported).toMatchObject({ error: 'forbidden', at: vector.forbidden })
      } else if (vector.xml === null) {
        expect(imported).toEqual({ template: null })
      } else {
        expect(imported).toMatchObject({ xml: vector.xml })
        if ('doc' in imported) schema.nodeFromJSON(imported.doc).check()
      }
    })
  }

  it('refuses a node where the format does not allow it', () => {
    // A user in a template, and a code in a paragraph.
    expect(() =>
      schema
        .nodeFromJSON({
          type: 'doc',
          content: [{ type: 'template', content: [{ type: 'user', attrs: { id: 'x' } }] }],
        })
        .check(),
    ).toThrow()
    expect(() =>
      schema
        .nodeFromJSON({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'code' }] }],
        })
        .check(),
    ).toThrow()
  })

  // FR-AUTO-282, FR-AUTO-283
  it('draws each node with its current name, never an id, including live plugin display names', () => {
    let weatherName = 'Weather'
    const weatherId = '0190f5c2-0000-7000-8000-000000000011'
    const names: ExpressionNames = {
      value: (attrs) => (attrs.property === 'p' ? 'Status' : null),
      column: (id) => (id === 'c' ? 'Due' : null),
      user: (id) => (id === 'u' ? 'ana' : null),
      plugin: (id) => (id === weatherId ? weatherName : null),
      item: () => 't',
    }
    expect(atomLabel('value', { doc: 'd', property: 'p', of: null }, names)).toBe('#Status')
    expect(atomLabel('value', { doc: 'd', property: 'p', of: 'old' }, names)).toBe('old(#Status)')
    expect(atomLabel('value', { doc: 'd', property: 'q' }, names)).toBe('#missing value')
    expect(atomLabel('column', { id: 'c' }, names)).toBe('#Due')
    expect(atomLabel('user', { id: 'u' }, names)).toBe('@ana')
    expect(atomLabel('user', { id: 'v' }, names)).toBe('@unknown user')
    expect(atomLabel('plugin', { id: weatherId }, names)).toBe('Weather')
    weatherName = 'Office Weather'
    expect(atomLabel('plugin', { id: weatherId }, names)).toBe('Office Weather')
    expect(atomLabel('plugin', { id: '0190f5c2-0000-7000-8000-000000000099' }, names)).toBe(
      'Missing plugin',
    )
    expect(atomLabel('item', { field: 'checked' }, names)).toBe('t.checked')
    expect(atomLabel('item', { column: 'c', of: 'old' }, names)).toBe('old(t.#Due)')

    // Round-trip <plugin id="..."/> through ProseMirror JSON and back to canonical XML.
    const xml = `<expression v="1"><plugin id="${weatherId}"/>.current(&quot;Lisbon&quot;)</expression>`
    const { pm, doc } = load(xml)
    expect(doc.toJSON()).toEqual(pm)
    expect(expressionXmlFromPm(doc.toJSON())).toEqual({ xml, canonical: null })
  })
})
