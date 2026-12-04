import { describe, expect, it } from 'vitest'
import {
  docToText,
  expressionDocument,
  expressionSegments,
  isUserIdText,
  mentionQueryAt,
  nodeSegments,
  offsetMap,
  segmentsText,
  textToDoc,
  userCall,
} from './expressionDocument'

/*
 * Requirements (DR-0069, FR-AUTO-110): a stored `user("<id>")` is shown as
 * a mention and written back unchanged; one inside text, a comment, or after
 * a `.` stays text; the checker's places map onto the document across a
 * mention, and a place inside one snaps to its edges.
 */

const ADA = '0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b'
const BOB = '1c8f4a5b-0d3e-4f2a-9b7c-6d5e4f3a2b1c'
const ada = userCall(ADA)

describe('expressionSegments', () => {
  // FR-AUTO-110
  it('reads each user written by their id as a mention', () => {
    expect(expressionSegments(`owner == ${ada}`)).toEqual([
      { kind: 'text', text: 'owner == ' },
      { kind: 'user', id: ADA },
    ])
    expect(expressionSegments(`[${ada},${userCall(BOB)}]`)).toEqual([
      { kind: 'text', text: '[' },
      { kind: 'user', id: ADA },
      { kind: 'text', text: ',' },
      { kind: 'user', id: BOB },
      { kind: 'text', text: ']' },
    ])
    expect(expressionSegments(ada)).toEqual([{ kind: 'user', id: ADA }])
    expect(expressionSegments('')).toEqual([])
  })

  it('keeps as text what the language reads otherwise', () => {
    const texts = [
      `"${ada}"`,
      `'u' + "x ${ada}"`,
      `// ${ada}`,
      `/* ${ada} */ x`,
      `\`${ada}\``,
      `x.${ada}`,
      `x . ${ada}`,
      `myuser("${ADA}")`,
      `user("${ADA.toUpperCase()}")`,
      `user( "${ADA}")`,
      `user('${ADA}')`,
      `user("${ADA.slice(1)}")`,
      `user(status)`,
    ]
    for (const text of texts) {
      expect(expressionSegments(text).filter((segment) => segment.kind === 'user')).toEqual([])
    }
  })

  it('reads a user in a template string’s code and after a range', () => {
    expect(expressionSegments(`\`a \${${ada}} b\``).filter((segment) => segment.kind === 'user')).toHaveLength(1)
    expect(expressionSegments(`0..${ada}`).filter((segment) => segment.kind === 'user')).toHaveLength(1)
  })

  it('writes every expression back unchanged', () => {
    const texts = [
      '',
      'status == "Done"',
      `owner == ${ada} && !assignees.contains(${userCall(BOB)})`,
      `"${ada}" + ${ada}\n// ${ada}\n${ada}`,
      `x.${ada}`,
      'unterminated "string',
      '/* open comment',
      `${ada}${ada}`,
    ]
    for (const text of texts) expect(segmentsText(expressionSegments(text))).toBe(text)
  })
})

describe('expressionDocument', () => {
  it('is one paragraph of text and mentions, read back as the same segments', () => {
    const text = `owner == ${ada}\n`
    const doc = expressionDocument(text)
    expect(doc).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'owner == ' },
            { type: 'userMention', attrs: { userId: ADA, label: '' } },
            { type: 'text', text: '\n' },
          ],
        },
      ],
    })
    expect(segmentsText(nodeSegments(doc.content[0].content ?? []))).toBe(text)
    expect(expressionDocument('')).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] })
  })

  it('joins neighbouring text nodes', () => {
    expect(
      nodeSegments([
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
        { type: 'userMention', attrs: { userId: ADA } },
        { type: 'hardBreak' },
      ]),
    ).toEqual([
      { kind: 'text', text: 'ab' },
      { kind: 'user', id: ADA },
    ])
  })
})

describe('offset map', () => {
  // `x == ` is 5 characters, the mention 1 in the document and 44 in the text.
  const text = `x == ${ada} && y`
  const map = offsetMap(expressionSegments(text))
  const after = 5 + ada.length

  it('maps places before, at, and after a mention', () => {
    expect(ada).toHaveLength(44)
    expect(textToDoc(map, 0)).toBe(0)
    expect(textToDoc(map, 5)).toBe(5)
    expect(textToDoc(map, after)).toBe(6)
    expect(textToDoc(map, text.length)).toBe(6 + ' && y'.length)
    expect(docToText(map, 5)).toBe(5)
    expect(docToText(map, 6)).toBe(after)
    expect(docToText(map, 10)).toBe(after + 4)
  })

  it('snaps a place inside a mention to its edges', () => {
    expect(textToDoc(map, 7, 'before')).toBe(5)
    expect(textToDoc(map, 7, 'after')).toBe(6)
    expect(textToDoc(map, 7)).toBe(5)
    expect(textToDoc(map, after - 2)).toBe(6)
  })

  it('measures a mention by the call it writes, whatever its id', () => {
    expect(offsetMap([{ kind: 'user', id: 'abc' }, { kind: 'text', text: 'x' }])).toEqual([
      { docFrom: 0, docTo: 1, textFrom: 0, textTo: 'user("abc")'.length, user: true },
      { docFrom: 1, docTo: 2, textFrom: 11, textTo: 12, user: false },
    ])
    expect(isUserIdText(ADA)).toBe(true)
    expect(isUserIdText(ADA.toUpperCase())).toBe(false)
    expect(isUserIdText('abc')).toBe(false)
  })

  it('maps an empty expression and places past its end', () => {
    expect(textToDoc([], 3)).toBe(0)
    expect(docToText([], 3)).toBe(0)
    expect(textToDoc(map, text.length + 10)).toBe(6 + ' && y'.length)
  })
})

// FR-AUTO-109
describe('mentionQueryAt', () => {
  it('finds the @ being typed and what follows it', () => {
    expect(mentionQueryAt('owner == @', 10)).toEqual({ from: 9, query: '' })
    expect(mentionQueryAt('owner == @ad', 12)).toEqual({ from: 9, query: 'ad' })
    expect(mentionQueryAt('x.contains(@ada_l', 17)).toEqual({ from: 11, query: 'ada_l' })
  })

  it('is nothing outside code or with no @', () => {
    expect(mentionQueryAt('"a@b', 4)).toBeNull()
    expect(mentionQueryAt('// @a', 5)).toBeNull()
    expect(mentionQueryAt('owner == ada', 12)).toBeNull()
    expect(mentionQueryAt('@a b', 4)).toBeNull()
  })
})
