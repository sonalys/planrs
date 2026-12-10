/**
 * The expression field's schema (DR-0074 decision 7): the expression
 * format's nodes under the format's names, so the field's ProseMirror JSON
 * is the core's (`expressionToPm`, `expressionFromPm`) and its positions are
 * the ones the core gives problems, completions, and the caret in
 * (decision 3). The document is `doc` holding one `paragraph` (an
 * expression) or one `template` (a text value); `value`, `column`, `user`,
 * and `item` are inline atoms with the format's attributes; `code` is a
 * template's interpolation, an inline node marked `atom` that holds its code
 * as content, so it counts one at each edge and its content between.
 *
 * No name is stored: each node is drawn with the current name the field is
 * handed (`ExpressionNames`), redrawn when they change.
 */
import { type AnyExtension, Node, type NodeViewRendererProps } from '@tiptap/core'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { UserMentionNode } from '@/lib/editor/userMentionNode'

/** A `value`'s attributes (the format's `names.json`). */
const VALUE_ATTRS = ['block', 'column', 'doc', 'field', 'of', 'property', 'row'] as const
/** An `item`'s attributes. */
const ITEM_ATTRS = ['column', 'field', 'of'] as const
/** A `column`'s, `user`'s, and `plugin`'s attribute. */
const ID_ATTRS = ['id'] as const

/** The inline atoms of the format. */
type AtomName = 'value' | 'column' | 'user' | 'plugin' | 'item'

/** What a paragraph and a template's `code` hold. */
const CODE_CONTENT = '(text | value | column | user | plugin | item)*'
/** What a template holds. */
const TEMPLATE_CONTENT = '(text | value | item | code)*'

export type NodeAttrs = Readonly<Record<string, unknown>>

/** The current names the field draws nodes with; none is stored. */
export interface ExpressionNames {
  /** A value's name, or null when the documents no longer hold it. */
  value(attrs: NodeAttrs): string | null
  /** A table column's name, or null. */
  column(id: string): string | null
  /** A user's username, or null. */
  user(id: string): string | null
  /** A plugin installation's display name, or null when uninstalled/disabled (DR-0095). */
  plugin?(id: string): string | null
  /** The For each's item name; empty outside one. */
  item(): string
}

/** No names known: every node drawn as missing. */
export const NO_NAMES: ExpressionNames = {
  value: () => null,
  column: () => null,
  user: () => null,
  plugin: () => null,
  item: () => '',
}

function text(attrs: NodeAttrs, name: string): string | null {
  const value = attrs[name]
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * The words a node is drawn with, as the listing prints it (DR-0074
 * decision 8): `#Status`, `old(#Status)`, `#Due` for a column, `@ana`,
 * `t.checked`, `old(t.label)`.
 */
export function atomLabel(type: string, attrs: NodeAttrs, names: ExpressionNames): string {
  const of = text(attrs, 'of')
  const wrap = (inner: string): string => (of ? `${of}(${inner})` : inner)
  switch (type) {
    case 'value':
      return wrap(`#${names.value(attrs) ?? 'missing value'}`)
    case 'column':
      return `#${names.column(text(attrs, 'id') ?? '') ?? 'missing column'}`
    case 'user':
      return `@${names.user(text(attrs, 'id') ?? '') ?? 'unknown user'}`
    case 'plugin':
      return names.plugin?.(text(attrs, 'id') ?? '') ?? 'Missing plugin'
    case 'item': {
      const column = text(attrs, 'column')
      const field = column
        ? `#${names.column(column) ?? 'missing column'}`
        : (text(attrs, 'field') ?? '')
      return wrap(`${names.item() || 'item'}.${field}`)
    }
    default:
      return ''
  }
}

/** Attributes read from and written to `data-<name>`, null when absent. */
function dataAttributes(names: readonly string[]) {
  return Object.fromEntries(
    names.map((name) => [
      name,
      {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute(`data-${name}`),
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = attributes[name]
          return typeof value === 'string' ? { [`data-${name}`]: value } : {}
        },
      },
    ]),
  )
}

/** The field's one block: an expression (`paragraph`) or a text value (`template`). */
export type ExpressionBlock = 'paragraph' | 'template'

/** The kind of a field's document: its block's, an expression when it has none. */
export function blockOf(doc: { content?: readonly { type: string }[] }): ExpressionBlock {
  return doc.content?.[0]?.type === 'template' ? 'template' : 'paragraph'
}

export interface ExpressionSchemaOptions {
  /** The names the nodes are drawn with now. */
  names: () => ExpressionNames
  /** Each drawn node's redraw, called when the names change. */
  drawn?: Set<() => void>
  /**
   * The one kind of block the document holds. A field's schema holds its
   * own kind only, so no edit (Backspace at the start, a selection of all
   * deleted, typed over, or pasted over) turns a text value into code or the
   * reverse: what refills the document is its kind's block. Both when not
   * given (reading any document).
   */
  block?: ExpressionBlock
}

/**
 * The field's extensions: the schema of decision 7, each atom drawn with
 * its current name, read-only (`contenteditable=false`), and written to
 * HTML with its attributes, so a fragment copied from a field pastes as the
 * same nodes (`FR-AUTO-219`).
 */
export function expressionExtensions(options: ExpressionSchemaOptions): AnyExtension[] {
  const drawn = options.drawn ?? new Set<() => void>()

  /** A chip's node view: its current name, redrawn when the names change. */
  const chipView =
    (type: AtomName) =>
    ({ node }: NodeViewRendererProps) => {
      const dom = document.createElement('span')
      dom.className = type === 'user' ? 'user-mention' : `expression-chip expression-${type}`
      dom.contentEditable = 'false'
      dom.dataset.expression = type
      let current: ProseMirrorNode = node as ProseMirrorNode
      const draw = (): void => {
        const currentNames = options.names()
        dom.textContent = atomLabel(type, current.attrs, currentNames)
        if (type === 'plugin') {
          const resolved = currentNames.plugin?.(text(current.attrs, 'id') ?? '') ?? null
          if (resolved === null) dom.dataset.missing = 'true'
          else delete dom.dataset.missing
        }
      }
      draw()
      drawn.add(draw)
      return {
        dom,
        update: (next: ProseMirrorNode) => {
          if (next.type !== current.type) return false
          current = next
          draw()
          return true
        },
        destroy: () => {
          drawn.delete(draw)
        },
        ignoreMutation: () => true,
      }
    }

  const atom = (type: Exclude<AtomName, 'user'>, attributes: readonly string[]) =>
    Node.create({
      name: type,
      inline: true,
      group: 'inline',
      atom: true,
      selectable: true,
      draggable: false,
      addAttributes: () => dataAttributes(attributes),
      parseHTML: () => [{ tag: `span[data-expression="${type}"]` }],
      renderHTML: ({ HTMLAttributes, node }) => [
        'span',
        { ...HTMLAttributes, 'data-expression': type },
        atomLabel(type, node.attrs, options.names()),
      ],
      renderText: ({ node }) => atomLabel(type, node.attrs, options.names()),
      addNodeView: () => chipView(type),
    })

  // The page's mention (DR-0069), under the format's name and attribute.
  const User = UserMentionNode.extend({
    name: 'user',
    addAttributes: () => dataAttributes(ID_ATTRS),
    parseHTML: () => [{ tag: 'span[data-expression="user"]' }],
    renderHTML: ({ HTMLAttributes, node }) => [
      'span',
      { ...HTMLAttributes, 'data-expression': 'user', class: 'user-mention' },
      atomLabel('user', node.attrs, options.names()),
    ],
    renderText: ({ node }) => atomLabel('user', node.attrs, options.names()),
    addNodeView: () => chipView('user'),
  })

  const Code = Node.create({
    name: 'code',
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,
    content: CODE_CONTENT,
    marks: '',
    whitespace: 'pre',
    parseHTML: () => [{ tag: 'span[data-expression="code"]' }],
    // Drawn read-only as its code and chips; edited by switching to an
    // expression (decision 7).
    renderHTML: () => [
      'span',
      { 'data-expression': 'code', class: 'expression-code', contenteditable: 'false' },
      0,
    ],
  })

  const Template = Node.create({
    name: 'template',
    group: 'block',
    content: TEMPLATE_CONTENT,
    marks: '',
    whitespace: 'pre',
    parseHTML: () => [{ tag: 'div[data-expression="template"]' }],
    renderHTML: () => ['div', { 'data-expression': 'template', class: 'expression-template' }, 0],
  })

  return [
    Document.extend({ content: options.block ?? 'paragraph | template' }),
    Paragraph.extend({ content: CODE_CONTENT, marks: '', whitespace: 'pre' }),
    Template,
    Code,
    Text,
    atom('value', VALUE_ATTRS),
    atom('column', ID_ATTRS),
    User,
    atom('plugin', ID_ATTRS),
    atom('item', ITEM_ATTRS),
  ]
}
