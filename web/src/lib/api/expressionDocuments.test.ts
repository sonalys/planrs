// DR-0074 packages E2 and E3: the expression document exports through the
// WASM core and `wasm.ts`'s typed wrappers. They answer as the core's tests
// (`src/expression.rs`) say: positions of the canonical document, messages
// naming values by the labels handed, an item name, a text value, and input
// past 32 KiB refused unread.
import { beforeAll, describe, expect, it } from 'vitest'
import {
  checkExpressionDoc,
  completeExpressionDoc,
  type ExpressionContext,
  type ExpressionPmNode,
  expressionPmFromXml,
  expressionXmlFromPm,
  importExpressionText,
  initWasm,
} from '@/lib/api/wasm'

const DOC = '0190a000-0000-7000-8000-00000000d0c1'
const STATUS = '0190a000-0000-7000-8000-00000000a001'
const NAME = `v_${DOC.replaceAll('-', '_')}_prop_${STATUS.replaceAll('-', '_')}`
const XML = `<expression v="1"><value doc="${DOC}" property="${STATUS}"/>.le</expression>`
/** Past the 32 KiB every input is refused at. */
const HUGE = 'x'.repeat(32 * 1024 + 1)

function paragraph(content: ExpressionPmNode[]): ExpressionPmNode {
  return { type: 'doc', content: [{ type: 'paragraph', content }] }
}

const VALUE: ExpressionPmNode = {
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

function context(over: Partial<ExpressionContext> = {}): ExpressionContext {
  return {
    env: { [NAME]: { type: 'string' } },
    expected: null,
    item: '',
    labels: { [NAME]: 'Status' },
    ...over,
  }
}

beforeAll(async () => {
  await initWasm()
})

describe('expression document exports (DR-0074 E2, E3)', () => {
  it('reads stored XML as the field’s JSON, or refuses it', () => {
    const answer = expressionPmFromXml(XML)
    expect('doc' in answer && answer.doc.content?.[0]?.content?.[1]).toEqual({
      type: 'text',
      text: '.le',
    })
    expect(expressionPmFromXml(HUGE)).toEqual({ error: 'tooLarge' })
  })

  it('gives the stored XML and the canonical JSON when it differs', () => {
    const split = paragraph([
      VALUE,
      { type: 'text', text: '.' },
      { type: 'text', text: 'le' },
    ])
    const answer = expressionXmlFromPm(split)
    expect(answer).toMatchObject({ xml: XML })
    expect(
      'canonical' in answer && answer.canonical?.content?.[0]?.content?.[1],
    ).toEqual({ type: 'text', text: '.le' })
    expect(
      expressionXmlFromPm(paragraph([{ type: 'text', text: HUGE }])),
    ).toEqual({ error: 'tooLarge' })
  })

  it('checks in positions, naming values by their labels', () => {
    const answer = checkExpressionDoc(
      paragraph([VALUE, { type: 'text', text: ' * 2' }]),
      context({ expected: { type: 'integer' } }),
    )
    expect(answer).toMatchObject({
      canonical: null,
      diagnostics: [{ from: 1, to: 6 }],
      values: [{ name: NAME, value: { doc: DOC, property: STATUS } }],
    })
    const named = checkExpressionDoc(
      paragraph([VALUE, { type: 'text', text: ' == nope' }]),
      context({ labels: { nope: 'Nope' } }),
    )
    expect('diagnostics' in named && named.diagnostics[0]?.message).toBe(
      // Only a generated name is named by its label: a word of the message
      // that is a key stays as it is (the P1 review, DR-0074 package P2).
      '‘nope’ is not a value of this automation',
    )
    expect(
      checkExpressionDoc(paragraph([VALUE]), context({ item: 't t' })),
    ).toEqual({ error: 'itemName' })
  })

  it('reads an item’s field in its For each', () => {
    const item: ExpressionPmNode = {
      type: 'item',
      attrs: { field: 'checked', column: null, of: null },
    }
    const inside = checkExpressionDoc(
      paragraph([item]),
      context({
        env: { t: { type: 'record', fields: { checked: { type: 'boolean' } } } },
        item: 't',
      }),
    )
    expect(inside).toMatchObject({ diagnostics: [], type_name: 'a boolean' })
    const outside = checkExpressionDoc(paragraph([item]), context())
    expect('diagnostics' in outside && outside.diagnostics[0]).toMatchObject({
      from: 1,
      to: 2,
    })
  })

  it('completes in positions, and hands the canonical document back', () => {
    const answer = completeExpressionDoc(
      paragraph([VALUE, { type: 'text', text: '.le' }]),
      5,
      context(),
    )
    expect(answer).toMatchObject({ place: 'code', canonical: null })
    expect(
      'completions' in answer &&
        answer.completions.find((c) => c.label === 'length'),
    ).toMatchObject({ from: 3, to: 5 })
  })

  it('imports pasted Rhai, as a text value too, or refuses it', () => {
    expect(importExpressionText(`${NAME}.le`, '', false)).toMatchObject({
      xml: XML,
    })
    expect(importExpressionText('"a b"', '', true)).toMatchObject({
      xml: '<expression v="1"><template>a b</template></expression>',
    })
    expect(importExpressionText('1 + 1', '', true)).toEqual({ template: null })
    expect(importExpressionText('t.checked', 't', false)).toMatchObject({
      xml: '<expression v="1"><item field="checked"/></expression>',
    })
    expect(importExpressionText('a\u0001', '', false)).toMatchObject({
      error: 'forbidden',
      at: 1,
    })
    expect(importExpressionText(HUGE, '', false)).toEqual({ error: 'tooLarge' })
  })
})
