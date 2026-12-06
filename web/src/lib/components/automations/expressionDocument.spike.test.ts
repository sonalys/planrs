import type { JSONContent } from '@tiptap/core'
import { Editor, Node } from '@tiptap/core'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import { afterEach, describe, expect, it } from 'vitest'

/*
 * SPIKE for DR-0074 ("Automation expressions are stored as documents"),
 * question (d): does the expression field's ProseMirror JSON, through a
 * Tiptap editor, map to the stored document and back without loss, and do
 * its positions agree with the ones the Rust spike's span map gives?
 *
 * Not for production, and nothing in the app imports it: the mapping here
 * stands in for the core's (package E1 writes it in Rust, beside each
 * fixture's `.pm.json`), and the schema for the field's (package E3). This
 * file goes when E3's own tests take over (`ExpressionField.test.ts`).
 *
 * The documents and positions are those the Rust spike computed, which
 * DR-0074 package E1 deleted: its shared vectors pin them now
 * (`crates/planrs-automation/tests/document-vectors.json`, "a text value
 * with a template" and "a condition").
 */

const DOC = '0190a000-0000-7000-8000-00000000d0c1'
const STATUS = '0190a000-0000-7000-8000-00000000a001'
const ASSIGNEES = '0190a000-0000-7000-8000-00000000a002'
const NOTES = '0190a000-0000-7000-8000-00000000a003'
const PROGRESS = '0190a000-0000-7000-8000-00000000a004'
const COLUMN = '0190a000-0000-7000-8000-00000000c011'
const ANA = '0190a000-0000-7000-8000-0000000000a1'

const value = (property: string, of?: string): string =>
  `<value doc="${DOC}"${of ? ` of="${of}"` : ''} property="${property}"/>`

/** A text value: `SHIPPED_XML` of the Rust spike. */
const SHIPPED_XML =
  `<expression v="1"><template>Shipped: ${value(NOTES)} (was ${value(STATUS, 'old')}) ` +
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a text value's literal `${`, which generation escapes
  '`q` ${lit} \\' +
  `<code>row.<column id="${COLUMN}"/></code></template></expression>`

/** A condition: `condition()` of the Rust spike. */
const CONDITION_XML =
  `<expression v="1">${value(STATUS)} != ${value(STATUS, 'old')} &amp;&amp; ${value(ASSIGNEES)}.contains(` +
  `<user id="${ANA}"/>) &amp;&amp; \`Status: \${${value(STATUS)}}\` == &quot;Status: Done&quot;</expression>`

/** Rhai that XML escapes, a carriage return, and runs of whitespace. */
const ESCAPED_XML = `<expression v="1">${value(PROGRESS)} &lt; 3 &amp;&amp; &quot;a&quot; != &quot;b&quot;&#xD;\n// done   \t</expression>`

// ------------------------------------------- The format's names and attributes

const VALUE_ATTRS = [
  'block',
  'column',
  'doc',
  'field',
  'of',
  'property',
  'row',
] as const

/** Element and attribute names of the expression format (DR-0074 decision 1). */
const NAMES = {
  value: VALUE_ATTRS,
  column: ['id'],
  user: ['id'],
} as const

// --------------------------------------------- Stored XML ↔ ProseMirror JSON

function inline(parent: Element): JSONContent[] {
  const content: JSONContent[] = []
  for (const child of Array.from(parent.childNodes)) {
    if (child.nodeType === child.TEXT_NODE) {
      const text = child.textContent ?? ''
      if (text !== '') content.push({ type: 'text', text })
      continue
    }
    const element = child as Element
    const name = element.tagName
    if (name === 'code') {
      const inner = inline(element)
      content.push(
        inner.length > 0 ? { type: 'code', content: inner } : { type: 'code' },
      )
      continue
    }
    const attrNames = NAMES[name as keyof typeof NAMES]
    if (!attrNames) throw new Error(`not in the format: ${name}`)
    const attrs: Record<string, string | null> = {}
    for (const attr of attrNames) attrs[attr] = element.getAttribute(attr)
    content.push({ type: name, attrs })
  }
  return content
}

/** The field's ProseMirror JSON of a stored document. */
function toPm(xml: string): JSONContent {
  const root = new DOMParser().parseFromString(
    xml,
    'application/xml',
  ).documentElement
  if (root.tagName !== 'expression' || root.getAttribute('v') !== '1')
    throw new Error('no expression')
  const only = root.childNodes.length === 1 ? root.firstElementChild : null
  const block: JSONContent =
    only?.tagName === 'template'
      ? { type: 'template', content: inline(only) }
      : { type: 'paragraph', content: inline(root) }
  if (block.content?.length === 0) delete block.content
  return { type: 'doc', content: [block] }
}

const escapeText = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\r', '&#xD;')

function writeInline(content: readonly JSONContent[] | undefined): string {
  let out = ''
  for (const node of content ?? []) {
    if (node.type === 'text') out += escapeText(node.text ?? '')
    else if (node.type === 'code')
      out += node.content?.length
        ? `<code>${writeInline(node.content)}</code>`
        : '<code/>'
    else {
      const attrs = Object.entries(node.attrs ?? {})
        .filter(([, entry]) => entry !== null && entry !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([name, entry]) => ` ${name}="${escapeText(String(entry))}"`)
        .join('')
      out += `<${node.type}${attrs}/>`
    }
  }
  return out
}

/** The stored document (canonical XML) of the field's ProseMirror JSON. */
function fromPm(json: JSONContent): string {
  const block = json.content?.[0]
  const inner =
    block?.type === 'template'
      ? block.content?.length
        ? `<template>${writeInline(block.content)}</template>`
        : '<template/>'
      : writeInline(block?.content)
  return inner === ''
    ? '<expression v="1"/>'
    : `<expression v="1">${inner}</expression>`
}

// ------------------------------------------------------ The field's schema

const atom = (name: keyof typeof NAMES) =>
  Node.create({
    name,
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return Object.fromEntries(
        NAMES[name].map((attr) => [attr, { default: null }]),
      )
    },
    renderHTML: () => ['span', { [`data-${name}`]: '' }],
  })

/** An interpolation of code in a template: holds code, edited as a whole. */
const Code = Node.create({
  name: 'code',
  inline: true,
  atom: true,
  selectable: true,
  content: '(text | value | column | user)*',
  marks: '',
  renderHTML: () => ['span', { 'data-code': '' }, 0],
})

/** A text value: literal text, values, and code. */
const Template = Node.create({
  name: 'template',
  content: '(text | value | code)*',
  marks: '',
  whitespace: 'pre',
  renderHTML: () => ['p', { 'data-template': '' }, 0],
})

const editors: Editor[] = []

function field(xml: string): Editor {
  const editor = new Editor({
    extensions: [
      Document.extend({ content: 'paragraph | template' }),
      Paragraph.extend({
        content: '(text | value | column | user)*',
        marks: '',
        whitespace: 'pre',
      }),
      Text,
      Template,
      Code,
      atom('value'),
      atom('column'),
      atom('user'),
    ],
    content: toPm(xml),
  })
  editors.push(editor)
  return editor
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
})

describe('DR-0074 spike (d): the field binds the stored document', () => {
  it.each([
    ['a text value with a template, an old value, and code', SHIPPED_XML],
    [
      'a condition with chips, an old value, a user, and a Rhai template',
      CONDITION_XML,
    ],
    ['Rhai that XML escapes, a carriage return, and whitespace', ESCAPED_XML],
    ['an empty expression', '<expression v="1"/>'],
    ['an empty text value', '<expression v="1"><template/></expression>'],
  ])('%s goes through the editor and back unchanged', (_, xml) => {
    const editor = field(xml)
    expect(editor.getJSON()).toEqual(toPm(xml))
    expect(fromPm(editor.getJSON())).toBe(xml)
  })

  it("counts positions as the Rust spike's span map does, a code as two edges and its content", () => {
    const shipped = field(SHIPPED_XML).state.doc
    const at = (position: number) => {
      const node = shipped.nodeAt(position)
      return [
        node?.type.name,
        node?.attrs.property ?? node?.attrs.id ?? null,
        node?.attrs.of ?? null,
      ]
    }
    expect(at(10)).toEqual(['value', NOTES, null])
    expect(at(17)).toEqual(['value', STATUS, 'old'])
    expect(at(32)).toEqual(['code', null, null])
    expect(shipped.nodeAt(32)?.nodeSize).toBe(7)
    expect(at(37)).toEqual(['column', COLUMN, null])
    expect(shipped.content.size).toBe(40)

    const condition = field(CONDITION_XML).state.doc
    const kinds = [1, 6, 11, 22, 39].map(
      (position) => condition.nodeAt(position)?.type.name,
    )
    expect(kinds).toEqual(['value', 'value', 'value', 'user', 'value'])
    // The paragraph's content is the document's: positions 1 to 60.
    expect(condition.firstChild?.content.size).toBe(59)
  })

  it('edits keep the nodes and the text as they are, and write back as the format', () => {
    const editor = field(CONDITION_XML)
    // Text typed after a node, with a line break and spaces kept, as the
    // field inserts text (Enter writes a line break as text).
    editor.view.dispatch(editor.state.tr.insertText('  \n ', 2))
    // A node deleted whole: the user, at 22 before the four characters.
    editor.view.dispatch(editor.state.tr.delete(26, 27))
    const xml = fromPm(editor.getJSON())
    expect(xml).toBe(
      `<expression v="1">${value(STATUS)}  \n  != ${value(STATUS, 'old')} &amp;&amp; ${value(ASSIGNEES)}.contains(` +
        ') &amp;&amp; `Status: ${' +
        `${value(STATUS)}}\` == &quot;Status: Done&quot;</expression>`,
    )
  })
})
