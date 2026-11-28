import { Schema, type Slice } from '@tiptap/pm/model'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { describe, expect, it } from 'vitest'
import {
  clipboardTextFromSlice,
  mentionifySlice,
  parsePlanrsClipboard,
  serializePlanrsClipboard,
} from '@/lib/editor/richTextClipboard'

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      group: 'block',
      content: 'inline*',
      toDOM: () => ['p', 0],
    },
    text: { group: 'inline' },
    hardBreak: {
      inline: true,
      group: 'inline',
      selectable: false,
      toDOM: () => ['br'],
    },
    documentReference: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: {
        docId: { default: null },
        docSection: { default: null },
        docProperty: { default: null },
        label: { default: '' },
      },
      toDOM: (node) => [
        'span',
        {
          'data-doc-ref': node.attrs.docId,
          'data-doc-section': node.attrs.docSection,
          'data-doc-property': node.attrs.docProperty,
        },
        node.attrs.label,
      ],
    },
    userMention: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: {
        userId: { default: null },
        label: { default: '' },
      },
      toDOM: (node) => [
        'span',
        { 'data-user-id': node.attrs.userId },
        `@${node.attrs.label}`,
      ],
    },
  },
  marks: {
    strong: { toDOM: () => ['strong', 0] },
    code: { toDOM: () => ['code', 0] },
  },
})

function paragraph(...children: ProseMirrorNode[]) {
  return schema.node('paragraph', null, children)
}

function fullSlice(...blocks: ProseMirrorNode[]): Slice {
  const doc = schema.node('doc', null, blocks)
  return doc.slice(0, doc.content.size)
}

function mention(id: string, label: string) {
  return schema.node('userMention', { userId: id, label })
}

function reference(label: string) {
  return schema.node('documentReference', {
    docId: '0190a000-0000-7000-8000-000000000099',
    docProperty: 'title',
    label,
  })
}

describe('clipboardTextFromSlice', () => {
  it('keeps reference labels, user tags, and hard breaks in plain text', () => {
    const slice = fullSlice(
      paragraph(
        schema.text('See '),
        reference('Roadmap'),
        schema.text(' with '),
        mention('user-1', 'alice'),
        schema.node('hardBreak'),
        schema.text('tomorrow'),
      ),
    )

    expect(clipboardTextFromSlice(slice)).toBe(
      'See Roadmap with @alice\ntomorrow',
    )
  })

  it('separates paragraphs with a blank line', () => {
    const slice = fullSlice(
      paragraph(schema.text('First')),
      paragraph(schema.text('Second')),
    )

    expect(clipboardTextFromSlice(slice)).toBe('First\n\nSecond')
  })

  it('resolves a mention from the directory when the label is missing', () => {
    const slice = fullSlice(paragraph(mention('user-1', '')))

    expect(
      clipboardTextFromSlice(slice, (id) => (id === 'user-1' ? 'alice' : '')),
    ).toBe('@alice')
  })
})

describe('mentionifySlice', () => {
  const users = [
    { id: 'user-1', username: 'alice' },
    { id: 'user-2', username: 'bob' },
  ]

  it('turns known @names into user tags', () => {
    const slice = fullSlice(
      paragraph(schema.text('Hi @alice and @bob, welcome')),
    )
    const result = mentionifySlice(slice, users)
    if (!result) throw new Error('expected mentions')

    const names: string[] = []
    result.content.descendants((node) => {
      if (node.type.name === 'userMention') {
        names.push(`${node.attrs.userId}:${node.attrs.label}`)
      }
    })
    expect(names).toEqual(['user-1:alice', 'user-2:bob'])
    expect(result.content.textBetween(0, result.content.size)).toBe(
      'Hi  and , welcome',
    )
  })

  it('keeps email addresses and unknown names as text', () => {
    const slice = fullSlice(
      paragraph(schema.text('mail bob@alice.com or ping @nobody')),
    )
    const result = mentionifySlice(slice, users)

    expect(result).toBeNull()
  })

  it('drops trailing sentence punctuation from the matched name', () => {
    const slice = fullSlice(paragraph(schema.text('Ping @alice.')))
    const result = mentionifySlice(slice, users)
    if (!result) throw new Error('expected a mention')

    expect(result.content.textBetween(0, result.content.size)).toBe('Ping .')
  })

  it('keeps marks on the surrounding text', () => {
    const strong = schema.marks.strong.create()
    const slice = fullSlice(paragraph(schema.text('Hi @alice!', [strong])))
    const result = mentionifySlice(slice, users)
    if (!result) throw new Error('expected a mention')

    const trailing = result.content.firstChild?.lastChild
    expect(trailing?.text).toBe('!')
    expect(trailing?.marks.map((mark) => mark.type.name)).toEqual(['strong'])
  })

  it('does not tag @names inside inline code', () => {
    const code = schema.marks.code.create()
    const slice = fullSlice(paragraph(schema.text('Hi @alice', [code])))

    expect(mentionifySlice(slice, users)).toBeNull()
  })
})

describe('Planrs clipboard flavour', () => {
  it('round-trips references and user tags through JSON', () => {
    const slice = fullSlice(
      paragraph(
        schema.text('See '),
        reference('Roadmap'),
        schema.text(' with '),
        mention('user-1', 'alice'),
      ),
    )

    const parsed = parsePlanrsClipboard(serializePlanrsClipboard(slice), schema)
    if (!parsed) throw new Error('expected a parsed slice')

    expect(parsed.toJSON()).toEqual(slice.toJSON())
  })

  it('ignores malformed or foreign payloads', () => {
    expect(parsePlanrsClipboard('', schema)).toBeNull()
    expect(parsePlanrsClipboard('not json', schema)).toBeNull()
    expect(parsePlanrsClipboard('{"version":2,"slice":{}}', schema)).toBeNull()
    expect(parsePlanrsClipboard('{"version":1}', schema)).toBeNull()
  })
})
