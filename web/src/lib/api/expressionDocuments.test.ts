// DR-0074 package E2: the expression document exports, each called once
// through the WASM core. Nothing in the app calls them yet (E3 binds the
// field to them); this proves they are exported and answer as the core's
// tests (`src/expression.rs`) say.
import { beforeAll, describe, expect, it } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import {
  checkExpressionDocument,
  completeExpressionDocument,
  expressionFromPm,
  expressionToPm,
  importExpression,
} from '@/wasm/planrs.js'

const DOC = '0190a000-0000-7000-8000-00000000d0c1'
const STATUS = '0190a000-0000-7000-8000-00000000a001'
const NAME = `v_${DOC.replaceAll('-', '_')}_prop_${STATUS.replaceAll('-', '_')}`
const XML = `<expression v="1"><value doc="${DOC}" property="${STATUS}"/>.le</expression>`

function paragraph(content: unknown[]): string {
  return JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content }],
  })
}

const VALUE = {
  type: 'value',
  attrs: {
    block: null,
    column: null,
    doc: DOC,
    field: null,
    of: null,
    property: STATUS,
    row: null,
  },
}

beforeAll(async () => {
  await initWasm()
})

describe('expression document exports (DR-0074 E2)', () => {
  it('expressionToPm reads stored XML as the field’s JSON', () => {
    const answer = JSON.parse(expressionToPm(XML))
    expect(answer.doc.content[0].type).toBe('paragraph')
    expect(answer.doc.content[0].content[1]).toEqual({
      type: 'text',
      text: '.le',
    })
  })

  it('expressionFromPm gives the stored XML and the canonical JSON when it differs', () => {
    const split = paragraph([
      VALUE,
      { type: 'text', text: '.' },
      { type: 'text', text: 'le' },
    ])
    const answer = JSON.parse(expressionFromPm(split))
    expect(answer.xml).toBe(XML)
    expect(answer.canonical.content[0].content[1]).toEqual({
      type: 'text',
      text: '.le',
    })
  })

  it('checkExpressionDocument tells problems in positions and the values read', () => {
    const answer = JSON.parse(
      checkExpressionDocument(
        paragraph([VALUE, { type: 'text', text: ' * 2' }]),
        JSON.stringify({ [NAME]: { type: 'string' } }),
        JSON.stringify({ type: 'integer' }),
        '',
      ),
    )
    expect(answer.canonical).toBeNull()
    expect(answer.diagnostics[0]).toMatchObject({ from: 1, to: 6 })
    expect(answer.values).toEqual([
      { name: NAME, value: { doc: DOC, property: STATUS } },
    ])
  })

  it('completeExpressionDocument offers completions in positions', () => {
    const answer = JSON.parse(
      completeExpressionDocument(
        paragraph([VALUE, { type: 'text', text: '.le' }]),
        5,
        JSON.stringify({ [NAME]: { type: 'string' } }),
        'null',
        '',
      ),
    )
    expect(answer.place).toBe('code')
    expect(
      answer.completions.find((c: { label: string }) => c.label === 'length'),
    ).toMatchObject({ from: 3, to: 5 })
  })

  it('importExpression lifts pasted Rhai, or refuses it', () => {
    expect(JSON.parse(importExpression(`${NAME}.le`, '', false)).xml).toBe(XML)
    expect(JSON.parse(importExpression('a\u0001', '', false))).toMatchObject({
      error: 'forbidden',
      at: 1,
    })
  })
})
