import {
  type AnyExtension,
  Node,
  type NodeViewRendererProps,
} from '@tiptap/core'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { UserMentionNode } from '@/lib/editor/userMentionNode'

const VALUE_ATTRS = [
  'block',
  'column',
  'doc',
  'field',
  'of',
  'property',
  'row',
] as const

const ITEM_ATTRS = ['column', 'field', 'of'] as const

const ID_ATTRS = ['id'] as const

type AtomName = 'value' | 'column' | 'user' | 'plugin' | 'item'

const CODE_CONTENT = '(text | value | column | user | plugin | item)*'

const TEMPLATE_CONTENT = '(text | value | item | code)*'

export type NodeAttrs = Readonly<Record<string, unknown>>

export interface ExpressionNames {
  value(attrs: NodeAttrs): string | null

  column(id: string): string | null

  user(id: string): string | null

  plugin?(id: string): string | null

  item(): string
}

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

export function atomLabel(
  type: string,
  attrs: NodeAttrs,
  names: ExpressionNames,
): string {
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

function dataAttributes(names: readonly string[]) {
  return Object.fromEntries(
    names.map((name) => [
      name,
      {
        default: null,
        parseHTML: (element: HTMLElement) =>
          element.getAttribute(`data-${name}`),
        renderHTML: (attributes: Record<string, unknown>) => {
          const value = attributes[name]
          return typeof value === 'string' ? { [`data-${name}`]: value } : {}
        },
      },
    ]),
  )
}

export type ExpressionBlock = 'paragraph' | 'template'

export function blockOf(doc: {
  content?: readonly { type: string }[]
}): ExpressionBlock {
  return doc.content?.[0]?.type === 'template' ? 'template' : 'paragraph'
}

export interface ExpressionSchemaOptions {
  names: () => ExpressionNames

  drawn?: Set<() => void>

  block?: ExpressionBlock
}

export function expressionExtensions(
  options: ExpressionSchemaOptions,
): AnyExtension[] {
  const drawn = options.drawn ?? new Set<() => void>()

  const chipView =
    (type: AtomName) =>
    ({ node }: NodeViewRendererProps) => {
      const dom = document.createElement('span')
      dom.className =
        type === 'user' ? 'user-mention' : `expression-chip expression-${type}`
      dom.contentEditable = 'false'
      dom.dataset.expression = type
      let current: ProseMirrorNode = node as ProseMirrorNode
      const draw = (): void => {
        const currentNames = options.names()
        dom.textContent = atomLabel(type, current.attrs, currentNames)
        if (type === 'plugin') {
          const resolved =
            currentNames.plugin?.(text(current.attrs, 'id') ?? '') ?? null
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

  const atom = (
    type: Exclude<AtomName, 'user'>,
    attributes: readonly string[],
  ) =>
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
    renderHTML: () => [
      'span',
      {
        'data-expression': 'code',
        class: 'expression-code',
        contenteditable: 'false',
      },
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
    renderHTML: () => [
      'div',
      { 'data-expression': 'template', class: 'expression-template' },
      0,
    ],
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
