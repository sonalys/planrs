import {
  type Node as ProseMirrorNode,
  type NodeSpec,
  Schema,
} from '@tiptap/pm/model'
import type { NodeViewConstructor } from '@tiptap/pm/view'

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

function attrSpecs(names: readonly string[]) {
  return Object.fromEntries(names.map((name) => [name, { default: null }]))
}

function readDataAttrs(
  element: HTMLElement,
  names: readonly string[],
): Record<string, string | null> {
  return Object.fromEntries(
    names.map((name) => [name, element.getAttribute(`data-${name}`)]),
  )
}

function renderDataAttrs(
  attrs: NodeAttrs,
  names: readonly string[],
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const name of names) {
    const value = attrs[name]
    if (typeof value === 'string') result[`data-${name}`] = value
  }
  return result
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

export function createExpressionSchema(
  options: ExpressionSchemaOptions,
): Schema {
  const atomSpec = (
    type: AtomName,
    attributes: readonly string[],
    extraClass?: string,
  ): NodeSpec => ({
    inline: true,
    group: 'inline',
    atom: true,
    selectable: true,
    draggable: false,
    attrs: attrSpecs(attributes),
    parseDOM: [
      {
        tag: `span[data-expression="${type}"]`,
        getAttrs: (node) =>
          node instanceof HTMLElement ? readDataAttrs(node, attributes) : false,
      },
    ],
    toDOM(node) {
      return [
        'span',
        {
          ...renderDataAttrs(node.attrs, attributes),
          'data-expression': type,
          ...(extraClass ? { class: extraClass } : {}),
        },
        atomLabel(type, node.attrs, options.names()),
      ]
    },
    leafText(node) {
      return atomLabel(type, node.attrs, options.names())
    },
  })

  return new Schema({
    nodes: {
      doc: { content: options.block ?? 'paragraph | template' },
      paragraph: {
        group: 'block',
        content: CODE_CONTENT,
        marks: '',
        whitespace: 'pre',
        parseDOM: [{ tag: 'p' }],
        toDOM() {
          return ['p', 0]
        },
      },
      template: {
        group: 'block',
        content: TEMPLATE_CONTENT,
        marks: '',
        whitespace: 'pre',
        parseDOM: [{ tag: 'div[data-expression="template"]' }],
        toDOM() {
          return [
            'div',
            { 'data-expression': 'template', class: 'expression-template' },
            0,
          ]
        },
      },
      code: {
        inline: true,
        atom: true,
        selectable: true,
        draggable: false,
        content: CODE_CONTENT,
        marks: '',
        whitespace: 'pre',
        parseDOM: [{ tag: 'span[data-expression="code"]' }],
        toDOM() {
          return [
            'span',
            {
              'data-expression': 'code',
              class: 'expression-code',
              contenteditable: 'false',
            },
            0,
          ]
        },
      },
      text: { group: 'inline' },
      value: atomSpec('value', VALUE_ATTRS),
      column: atomSpec('column', ID_ATTRS),
      user: atomSpec('user', ID_ATTRS, 'user-mention'),
      plugin: atomSpec('plugin', ID_ATTRS),
      item: atomSpec('item', ITEM_ATTRS),
    },
  })
}

export function createExpressionNodeViews(
  options: ExpressionSchemaOptions,
): Record<string, NodeViewConstructor> {
  const drawn = options.drawn ?? new Set<() => void>()

  const chipView =
    (type: AtomName): NodeViewConstructor =>
    (node) => {
      const dom = document.createElement('span')
      dom.className =
        type === 'user' ? 'user-mention' : `expression-chip expression-${type}`
      dom.contentEditable = 'false'
      dom.dataset.expression = type
      let current: ProseMirrorNode = node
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

  return {
    value: chipView('value'),
    column: chipView('column'),
    user: chipView('user'),
    plugin: chipView('plugin'),
    item: chipView('item'),
  }
}
