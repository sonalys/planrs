import {
  DOMParser as ProseMirrorDOMParser,
  DOMSerializer,
  type MarkSpec,
  type Node as ProseMirrorNode,
  type NodeSpec,
  Schema,
  type TagParseRule,
} from '@tiptap/pm/model'
import {
  anyString,
  COLOR_PATTERN,
  HEADING_LEVELS,
  integerBetween,
  nonEmptyString,
  storedColor,
  withoutForbidden,
} from './formatConstraints'
import { type JSONContent, mergeAttributes } from './pmTypes'
import {
  ALIGN_ATTR,
  BOLD_MARK,
  BREAK_NODE,
  BULLET_LIST_NODE,
  CODE_BLOCK_NODE,
  CODE_LANG_ATTR,
  CODE_MARK,
  COLOR_MARK,
  COLOR_VALUE_ATTR,
  HEADING_LEVEL_ATTR,
  HEADING_NODE,
  ITALIC_MARK,
  LINK_MARK,
  LIST_ITEM_NODE,
  MENTION_NODE,
  MENTION_USER_ATTR,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  QUOTE_NODE,
  REF_DOC_ATTR,
  REF_NODE,
  REF_PATH_ATTR,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
  RULE_NODE,
  SECTION_NODE,
  STRIKE_MARK,
  UNDERLINE_MARK,
  WIDGET_NODE,
} from './storedNames'
import { storedTextAlign } from './textAlign'
import { sectionHeadingLevel } from './virtualSectionRange'

export interface EditorSchemaOptions {
  flow?: boolean
  heading?: boolean
  sectionWidgets?: boolean
}

const ORDERED_LIST_TYPES = ['a', 'A', 'i', 'I'] as const
const LIST_START_MAX = Number.MAX_SAFE_INTEGER
const CODE_LANGUAGE_PREFIX = 'language-'

function referenceId(element: HTMLElement, attribute: string): string | null {
  const value = withoutForbidden(element.getAttribute(attribute) ?? '')
  return value === '' ? null : value
}

function cssListType(style: string | null | undefined): string | null {
  const value = /list-style-type\s*:\s*([^;]+)/i
    .exec(style ?? '')?.[1]
    ?.trim()
    .toLowerCase()
  switch (value) {
    case 'upper-roman':
      return 'I'
    case 'lower-roman':
      return 'i'
    case 'upper-alpha':
    case 'upper-latin':
      return 'A'
    case 'lower-alpha':
    case 'lower-latin':
      return 'a'
    default:
      return null
  }
}

export function codeLanguage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const language = withoutForbidden(value).trim()
  return language === '' ? null : language
}

function linkText(value: unknown): string | null {
  return typeof value === 'string' ? withoutForbidden(value) : null
}

export function isAllowedLinkUri(href: unknown): boolean {
  if (typeof href !== 'string') return false
  const trimmed = href.trim()
  if (trimmed === '') return false
  return /^(https?:|mailto:|tel:|sms:|ftp:|ftps:|#|\/)/i.test(trimmed)
}

function atomLabel(name: string) {
  return anyString(`${name}.label`)
}

export function userMentionNodeSpec(): NodeSpec {
  return {
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,
    attrs: {
      [MENTION_USER_ATTR]: {
        default: null,
        validate: nonEmptyString(`${MENTION_NODE}.${MENTION_USER_ATTR}`, {
          nullable: false,
        }),
      },
      label: {
        default: '',
        validate: anyString(`${MENTION_NODE}.label`),
      },
    },
    parseDOM: [
      {
        tag: '[data-user-id]',
        getAttrs: (node) => {
          if (!(node instanceof HTMLElement)) return false
          const user = withoutForbidden(node.getAttribute('data-user-id') ?? '')
          if (user === '') return false
          return {
            [MENTION_USER_ATTR]: user,
            label: withoutForbidden(
              node.textContent?.replace(/^@/, '') ?? '',
            ),
          }
        },
      },
    ],
    toDOM(node) {
      const user = node.attrs[MENTION_USER_ATTR]
      const rawId = typeof user === 'string' ? user : ''
      const label = typeof node.attrs.label === 'string' ? node.attrs.label : ''
      const className = rawId.startsWith('group:')
        ? 'user-mention group-mention'
        : 'user-mention'
      return [
        'span',
        mergeAttributes(rawId ? { 'data-user-id': rawId } : {}, {
          class: className,
        }),
        `@${label}`,
      ]
    },
  }
}

function documentReferenceNodeSpec(): NodeSpec {
  return {
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,
    marks: '',
    attrs: {
      [REF_DOC_ATTR]: {
        default: null,
        validate: nonEmptyString(`${REF_NODE}.${REF_DOC_ATTR}`, {
          nullable: false,
        }),
      },
      [REF_SECTION_ATTR]: {
        default: null,
        validate: nonEmptyString(`${REF_NODE}.${REF_SECTION_ATTR}`, {
          nullable: true,
        }),
      },
      [REF_PROPERTY_ATTR]: {
        default: null,
        validate: nonEmptyString(`${REF_NODE}.${REF_PROPERTY_ATTR}`, {
          nullable: true,
        }),
      },
      [REF_PATH_ATTR]: {
        default: null,
        validate: nonEmptyString(`${REF_NODE}.${REF_PATH_ATTR}`, {
          nullable: true,
        }),
      },
      label: {
        default: '',
        validate: atomLabel(REF_NODE),
      },
    },
    parseDOM: [
      {
        tag: '[data-doc-ref]',
        getAttrs: (node) => {
          if (!(node instanceof HTMLElement)) return false
          const docRef = referenceId(node, 'data-doc-ref')
          if (docRef === null) return false
          return {
            [REF_DOC_ATTR]: docRef,
            [REF_SECTION_ATTR]: referenceId(node, 'data-doc-section'),
            [REF_PROPERTY_ATTR]: referenceId(node, 'data-doc-property'),
            [REF_PATH_ATTR]: referenceId(node, 'data-doc-path'),
            label: withoutForbidden(node.textContent ?? ''),
          }
        },
      },
    ],
    toDOM(node) {
      const label = typeof node.attrs.label === 'string' ? node.attrs.label : ''
      return [
        'span',
        mergeAttributes(
          {
            'data-doc-ref': node.attrs[REF_DOC_ATTR],
            ...(node.attrs[REF_SECTION_ATTR]
              ? { 'data-doc-section': node.attrs[REF_SECTION_ATTR] }
              : {}),
            ...(node.attrs[REF_PROPERTY_ATTR]
              ? { 'data-doc-property': node.attrs[REF_PROPERTY_ATTR] }
              : {}),
            ...(node.attrs[REF_PATH_ATTR]
              ? { 'data-doc-path': node.attrs[REF_PATH_ATTR] }
              : {}),
          },
          { class: 'document-reference' },
        ),
        label,
      ]
    },
  }
}

function flowSectionNodeSpec(): NodeSpec {
  return {
    group: 'block',
    content: `(${PARAGRAPH_NODE} | ${HEADING_NODE} | ${BULLET_LIST_NODE} | ${ORDERED_LIST_NODE} | ${QUOTE_NODE} | ${CODE_BLOCK_NODE} | ${RULE_NODE})+`,
    defining: true,
    isolating: true,
    attrs: {
      id: {
        default: null,
        validate: nonEmptyString(`${SECTION_NODE}.id`, { nullable: false }),
      },
      kind: {
        default: 'text',
        validate: nonEmptyString(`${SECTION_NODE}.kind`, {
          nullable: false,
          oneOf: ['text', 'heading'],
        }),
      },
    },
    parseDOM: [
      {
        tag: 'section[data-section-id]:not([data-section-widget])',
        getAttrs: (node) => {
          if (!(node instanceof HTMLElement)) return false
          return {
            id: node.getAttribute('data-section-id'),
            kind:
              node.getAttribute('data-section-kind') === 'heading'
                ? 'heading'
                : 'text',
          }
        },
      },
    ],
    toDOM(node) {
      const kind = node.attrs.kind === 'heading' ? 'heading' : 'text'
      const level = kind === 'heading' ? sectionHeadingLevel(node) : null
      const classes =
        kind === 'heading'
          ? 'block heading-block page-block flow-section flow-heading'
          : 'block text-block page-block flow-section flow-text'
      return [
        'section',
        mergeAttributes({
          class: classes,
          'data-section-id': node.attrs.id,
          'data-section-kind': kind,
          'data-page-section': node.attrs.id,
          'data-focus-key': node.attrs.id,
          ...(level ? { 'data-heading-level': String(level) } : {}),
        }),
        [
          'div',
          { class: 'page-block-content' },
          [
            'div',
            {
              class: kind === 'heading' ? 'heading-editor' : 'section-editor',
            },
            [
              'div',
              {
                class:
                  kind === 'heading' ? 'heading-input' : 'rich-text-section',
                'data-selection-key': node.attrs.id,
                ...(level ? { 'data-heading-level': String(level) } : {}),
              },
              0,
            ],
          ],
        ],
      ]
    },
  }
}

function sectionWidgetNodeSpec(): NodeSpec {
  return {
    group: 'block',
    atom: true,
    selectable: false,
    draggable: false,
    isolating: true,
    attrs: {
      id: { default: null },
      kind: { default: 'checklist' },
    },
    parseDOM: [
      {
        tag: 'section[data-section-widget]',
        priority: 60,
        getAttrs: (node) => {
          if (!(node instanceof HTMLElement)) return false
          return {
            id: node.getAttribute('data-section-id'),
            kind: node.getAttribute('data-section-widget') ?? 'checklist',
          }
        },
      },
    ],
    toDOM(node) {
      const id = String(node.attrs.id ?? '')
      const kind = String(node.attrs.kind ?? 'checklist')
      return [
        'section',
        {
          class: 'block page-block page-section-widget',
          'data-section-widget': kind,
          'data-section-id': id,
          'data-page-section': id,
          'data-focus-key': id,
        },
      ]
    },
  }
}

const alignAttrSpec = {
  default: null,
  validate: nonEmptyString(ALIGN_ATTR, {
    nullable: true,
    oneOf: ['center', 'right'],
  }),
}

function headingParseRules(): TagParseRule[] {
  return HEADING_LEVELS.map((level) => ({
    tag: `h${level}`,
    getAttrs: (node) => {
      if (!(node instanceof HTMLElement)) return { [HEADING_LEVEL_ATTR]: level }
      return {
        [HEADING_LEVEL_ATTR]: level,
        [ALIGN_ATTR]: storedTextAlign(node.style.textAlign),
      }
    },
  }))
}

export function createEditorSchema({
  flow = false,
  heading = flow,
  sectionWidgets = false,
}: EditorSchemaOptions = {}): Schema {
  const nodes: Record<string, NodeSpec> = {
    doc: {
      content: 'block+',
    },
    text: {
      group: 'inline',
    },
    [PARAGRAPH_NODE]: {
      group: 'block',
      content: 'inline*',
      attrs: {
        [ALIGN_ATTR]: alignAttrSpec,
      },
      parseDOM: [
        {
          tag: 'p',
          getAttrs: (node) =>
            node instanceof HTMLElement
              ? { [ALIGN_ATTR]: storedTextAlign(node.style.textAlign) }
              : null,
        },
      ],
      toDOM(node) {
        const align = storedTextAlign(node.attrs[ALIGN_ATTR])
        return align ? ['p', { style: `text-align: ${align}` }, 0] : ['p', 0]
      },
    },
  }
  if (heading) {
    nodes[HEADING_NODE] = {
      group: 'block',
      content: 'inline*',
      defining: true,
      attrs: {
        [HEADING_LEVEL_ATTR]: {
          default: 1,
          validate: integerBetween(
            `${HEADING_NODE}.${HEADING_LEVEL_ATTR}`,
            1,
            6,
          ),
        },
        [ALIGN_ATTR]: alignAttrSpec,
      },
      parseDOM: headingParseRules(),
      toDOM(node) {
        const raw = Number(node.attrs[HEADING_LEVEL_ATTR] ?? 1)
        const level =
          Number.isInteger(raw) && raw >= 1 && raw <= 6 ? raw : 1
        const align = storedTextAlign(node.attrs[ALIGN_ATTR])
        return align
          ? [`h${level}`, { style: `text-align: ${align}` }, 0]
          : [`h${level}`, 0]
      },
    }
  }
  nodes[BULLET_LIST_NODE] = {
    group: 'block list',
    content: `${LIST_ITEM_NODE}+`,
    parseDOM: [{ tag: 'ul' }],
    toDOM() {
      return ['ul', 0]
    },
  }
  nodes[ORDERED_LIST_NODE] = {
    group: 'block list',
    content: `${LIST_ITEM_NODE}+`,
    attrs: {
      start: {
        default: 1,
        validate: integerBetween(
          `${ORDERED_LIST_NODE}.start`,
          0,
          LIST_START_MAX,
        ),
      },
      type: {
        default: null,
        validate: nonEmptyString(`${ORDERED_LIST_NODE}.type`, {
          nullable: true,
          oneOf: ORDERED_LIST_TYPES,
        }),
      },
    },
    parseDOM: [
      {
        tag: 'ol',
        getAttrs: (node) => {
          if (!(node instanceof HTMLElement)) return null
          const rawStart = Number(node.getAttribute('start') ?? '1')
          const start =
            Number.isSafeInteger(rawStart) && rawStart >= 0 ? rawStart : 1
          const rawType =
            node.getAttribute('type') ||
            cssListType(node.getAttribute('style')) ||
            cssListType(node.querySelector('li')?.getAttribute('style'))
          const type =
            ORDERED_LIST_TYPES.find((option) => option === rawType) ?? null
          return { start, type }
        },
      },
    ],
    toDOM(node) {
      const attrs: Record<string, string> = {}
      const start = node.attrs.start
      if (typeof start === 'number' && start !== 1) {
        attrs.start = String(start)
      }
      if (typeof node.attrs.type === 'string' && node.attrs.type !== '') {
        attrs.type = node.attrs.type
      }
      return Object.keys(attrs).length > 0 ? ['ol', attrs, 0] : ['ol', 0]
    },
  }
  nodes[LIST_ITEM_NODE] = {
    content: `${PARAGRAPH_NODE} block*`,
    defining: true,
    parseDOM: [{ tag: 'li' }],
    toDOM() {
      return ['li', 0]
    },
  }
  nodes[QUOTE_NODE] = {
    group: 'block',
    content: 'block+',
    defining: true,
    parseDOM: [{ tag: 'blockquote' }],
    toDOM() {
      return ['blockquote', 0]
    },
  }
  nodes[CODE_BLOCK_NODE] = {
    group: 'block',
    content: 'text*',
    marks: '',
    code: true,
    defining: true,
    attrs: {
      [CODE_LANG_ATTR]: {
        default: null,
        validate: nonEmptyString(`${CODE_BLOCK_NODE}.${CODE_LANG_ATTR}`, {
          nullable: true,
        }),
      },
    },
    parseDOM: [
      {
        tag: 'pre',
        preserveWhitespace: 'full',
        getAttrs: (node) => {
          if (!(node instanceof HTMLElement)) return null
          const found = [
            ...(node.firstElementChild?.classList ?? []),
          ].find((name) => name.startsWith(CODE_LANGUAGE_PREFIX))
          return {
            [CODE_LANG_ATTR]: codeLanguage(
              found?.slice(CODE_LANGUAGE_PREFIX.length),
            ),
          }
        },
      },
    ],
    toDOM(node) {
      const language = codeLanguage(node.attrs[CODE_LANG_ATTR])
      return [
        'pre',
        [
          'code',
          language ? { class: `${CODE_LANGUAGE_PREFIX}${language}` } : {},
          0,
        ],
      ]
    },
  }
  nodes[RULE_NODE] = {
    group: 'block',
    parseDOM: [{ tag: 'hr' }],
    toDOM() {
      return ['hr']
    },
  }
  nodes[BREAK_NODE] = {
    group: 'inline',
    inline: true,
    selectable: false,
    parseDOM: [{ tag: 'br' }],
    toDOM() {
      return ['br']
    },
  }
  if (flow) {
    nodes[SECTION_NODE] = flowSectionNodeSpec()
  }
  if (sectionWidgets) {
    nodes[WIDGET_NODE] = sectionWidgetNodeSpec()
  }
  nodes[REF_NODE] = documentReferenceNodeSpec()
  nodes[MENTION_NODE] = userMentionNodeSpec()

  const marks: Record<string, MarkSpec> = {
    [LINK_MARK]: {
      attrs: {
        href: {
          default: null,
          validate: anyString(`${LINK_MARK}.href`),
        },
        title: {
          default: null,
          validate: nonEmptyString(`${LINK_MARK}.title`, { nullable: true }),
        },
      },
      inclusive: false,
      parseDOM: [
        {
          tag: 'a[href]',
          getAttrs: (node) => {
            if (!(node instanceof HTMLElement)) return false
            const href = linkText(node.getAttribute('href'))
            if (!href || !isAllowedLinkUri(href)) return false
            const title = linkText(node.getAttribute('title'))
            return {
              href,
              title: title === '' ? null : title,
            }
          },
        },
      ],
      toDOM(mark) {
        const href = mark.attrs.href
        const allowed = isAllowedLinkUri(href)
        const baseAttrs: Record<string, string> = {
          target: '_blank',
          rel: 'noopener noreferrer nofollow',
        }
        if (!allowed) {
          return ['a', { ...baseAttrs, href: '' }, 0]
        }
        const rawTitle = mark.attrs.title
        const title =
          typeof rawTitle === 'string' && rawTitle !== ''
            ? rawTitle
            : typeof href === 'string'
              ? href
              : undefined
        return [
          'a',
          {
            ...baseAttrs,
            href: String(href),
            ...(title !== undefined ? { title } : {}),
          },
          0,
        ]
      },
    },
    [COLOR_MARK]: {
      attrs: {
        [COLOR_VALUE_ATTR]: {
          default: null,
          validate: nonEmptyString(`${COLOR_MARK}.${COLOR_VALUE_ATTR}`, {
            nullable: false,
            pattern: COLOR_PATTERN,
          }),
        },
      },
      parseDOM: [
        {
          style: 'color',
          getAttrs: (value) => {
            const color = storedColor(value)
            return color ? { [COLOR_VALUE_ATTR]: color } : false
          },
        },
      ],
      toDOM(mark) {
        const color = storedColor(mark.attrs[COLOR_VALUE_ATTR])
        return ['span', color ? { style: `color: ${color}` } : {}, 0]
      },
    },
    [BOLD_MARK]: {
      parseDOM: [
        { tag: 'strong' },
        {
          tag: 'b',
          getAttrs: (node) =>
            node instanceof HTMLElement &&
            node.style.fontWeight !== 'normal' &&
            null,
        },
        {
          style: 'font-weight=400',
          clearMark: (mark) => mark.type.name === BOLD_MARK,
        },
        {
          style: 'font-weight',
          getAttrs: (value) =>
            typeof value === 'string' &&
            /^(bold(er)?|[5-9]\d{2,})$/.test(value) &&
            null,
        },
      ],
      toDOM() {
        return ['strong', 0]
      },
    },
    [ITALIC_MARK]: {
      parseDOM: [
        {
          tag: 'i',
          getAttrs: (node) =>
            node instanceof HTMLElement &&
            node.style.fontStyle !== 'normal' &&
            null,
        },
        { tag: 'em' },
        {
          style: 'font-style=italic',
        },
        {
          style: 'font-style=normal',
          clearMark: (mark) => mark.type.name === ITALIC_MARK,
        },
      ],
      toDOM() {
        return ['em', 0]
      },
    },
    [UNDERLINE_MARK]: {
      parseDOM: [
        { tag: 'u' },
        {
          style: 'text-decoration',
          consuming: false,
          getAttrs: (style) =>
            typeof style === 'string' && style.includes('underline')
              ? {}
              : false,
        },
      ],
      toDOM() {
        return ['u', 0]
      },
    },
    [STRIKE_MARK]: {
      parseDOM: [
        { tag: 's' },
        { tag: 'del' },
        { tag: 'strike' },
        {
          style: 'text-decoration',
          consuming: false,
          getAttrs: (style) =>
            typeof style === 'string' && style.includes('line-through')
              ? {}
              : false,
        },
      ],
      toDOM() {
        return ['s', 0]
      },
    },
    [CODE_MARK]: {
      excludes: '_',
      code: true,
      parseDOM: [{ tag: 'code' }],
      toDOM() {
        return ['code', 0]
      },
    },
  }

  return new Schema({ nodes, marks })
}

const cachedSchemas = new Map<string, Schema>()
const cachedParsersBySchema = new WeakMap<Schema, ProseMirrorDOMParser>()
const cachedSerializersBySchema = new WeakMap<Schema, DOMSerializer>()

export function cachedEditorSchema(
  flow = false,
  sectionWidgets = false,
  heading = flow,
): Schema {
  const key = `${flow ? 1 : 0}:${sectionWidgets ? 1 : 0}:${heading ? 1 : 0}`
  let schema = cachedSchemas.get(key)
  if (!schema) {
    schema = createEditorSchema({ flow, sectionWidgets, heading })
    cachedSchemas.set(key, schema)
  }
  return schema
}

export function parseHtmlWithSchema(
  html: string,
  schema: Schema,
  htmlParser?: globalThis.DOMParser,
): ProseMirrorNode {
  if (typeof window === 'undefined') {
    throw new Error('parseHtmlWithSchema requires a browser environment')
  }
  let pmParser = cachedParsersBySchema.get(schema)
  if (!pmParser) {
    pmParser = ProseMirrorDOMParser.fromSchema(schema)
    cachedParsersBySchema.set(schema, pmParser)
  }
  const parser = htmlParser ?? new window.DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  if (!doc) throw new Error('Failed to parse HTML string')
  return pmParser.parse(doc.body)
}

export function serializeDocHtml(doc: ProseMirrorNode): string {
  const schema = doc.type.schema
  let serializer = cachedSerializersBySchema.get(schema)
  if (!serializer) {
    serializer = DOMSerializer.fromSchema(schema)
    cachedSerializersBySchema.set(schema, serializer)
  }
  const host = document.createElement('div')
  host.appendChild(serializer.serializeFragment(doc.content))
  return host.innerHTML
}

export function generateJsonFromHtml(html: string, schema: Schema): JSONContent {
  return parseHtmlWithSchema(html, schema).toJSON() as JSONContent
}
