import {
  type JSONContent,
  Mark,
  mergeAttributes,
  textblockTypeInputRule,
  wrappingInputRule,
} from '@tiptap/core'
import { Blockquote } from '@tiptap/extension-blockquote'
import { Bold } from '@tiptap/extension-bold'
import { Code } from '@tiptap/extension-code'
import { CodeBlock } from '@tiptap/extension-code-block'
import { HardBreak } from '@tiptap/extension-hard-break'
import { Heading } from '@tiptap/extension-heading'
import { HorizontalRule } from '@tiptap/extension-horizontal-rule'
import { Italic } from '@tiptap/extension-italic'
import Link from '@tiptap/extension-link'
import {
  BulletList,
  ListItem,
  ListKeymap,
  OrderedList,
  orderedListInputRegex,
  parsePlainTextOrderedListPaste,
} from '@tiptap/extension-list'
import { Paragraph } from '@tiptap/extension-paragraph'
import { Strike } from '@tiptap/extension-strike'
import { Underline } from '@tiptap/extension-underline'
import type { ResolvedPos } from '@tiptap/pm/model'
import {
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import {
  anyString,
  COLOR_PATTERN,
  HEADING_LEVELS,
  integerBetween,
  nonEmptyString,
  OFFERED_HEADING_LEVELS,
  storedColor,
  withoutForbidden,
} from './formatConstraints'
import {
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
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  QUOTE_NODE,
  RULE_NODE,
  SECTION_NODE,
  STRIKE_MARK,
  UNDERLINE_MARK,
} from './storedNames'

export const FormatParagraph = Paragraph.extend({ name: PARAGRAPH_NODE })

export const FormatHeading = Heading.extend({
  name: HEADING_NODE,
  addAttributes() {
    return {
      [HEADING_LEVEL_ATTR]: {
        default: 1,
        rendered: false,
        validate: integerBetween(`${HEADING_NODE}.${HEADING_LEVEL_ATTR}`, 1, 6),
      },
    }
  },
  addCommands() {
    return {
      setHeading:
        (attributes) =>
        ({ commands }) =>
          this.options.levels.includes(attributes.level)
            ? commands.setNode(this.name, attributes)
            : false,
      toggleHeading:
        (attributes) =>
        ({ commands }) =>
          this.options.levels.includes(attributes.level)
            ? commands.toggleNode(this.name, PARAGRAPH_NODE, attributes)
            : false,
    }
  },
  addKeyboardShortcuts() {
    return Object.fromEntries(
      OFFERED_HEADING_LEVELS.map((level) => [
        `Mod-Alt-${level}`,
        () => this.editor.commands.toggleHeading({ level }),
      ]),
    )
  },
  addInputRules() {
    return OFFERED_HEADING_LEVELS.map((level) =>
      textblockTypeInputRule({
        find: new RegExp(`^(#{1,${level}})\\s$`),
        type: this.type,
        getAttributes: { [HEADING_LEVEL_ATTR]: level },
      }),
    )
  },
}).configure({ levels: [...HEADING_LEVELS] })

export const FormatListItem = ListItem.extend({
  name: LIST_ITEM_NODE,
  content: `${PARAGRAPH_NODE} block*`,
}).configure({
  bulletListTypeName: BULLET_LIST_NODE,
  orderedListTypeName: ORDERED_LIST_NODE,
})

export const FormatBulletList = BulletList.extend({
  name: BULLET_LIST_NODE,
}).configure({ itemTypeName: LIST_ITEM_NODE })

const ORDERED_LIST_TYPES = ['a', 'A', 'i', 'I'] as const

const LIST_START_MAX = Number.MAX_SAFE_INTEGER

function listStart(text: string): number {
  const start = Number(text)
  return Number.isFinite(start)
    ? Math.min(LIST_START_MAX, Math.max(0, Math.trunc(start)))
    : 1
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

interface LibraryList {
  attrs?: { start?: unknown; type?: unknown }
  content?: Array<{ content?: Array<{ content?: unknown[] }> }>
}

const ALPHA_ORDERED_LIST_LINE_REGEX = /^([a-z]{1,2}|[A-Z]{1,2})[.)]\s+(.+)$/
const ALPHA_NUMERALS = 'abcdefghijklmnopqrstuvwxyz'
const ALPHA_MARKER_MAX = 26 * 27

function alphaStart(marker: string): number {
  const lower = marker.toLowerCase()
  const base = 'a'.charCodeAt(0)
  if (lower.length === 1) {
    return lower.charCodeAt(0) - base + 1
  }
  if (lower.length === 2) {
    return (
      (lower.charCodeAt(0) - base + 1) * 26 + (lower.charCodeAt(1) - base + 1)
    )
  }
  return 0
}

function startToAlpha(start: number, type: 'a' | 'A'): string | null {
  if (!Number.isInteger(start) || start < 1 || start > ALPHA_MARKER_MAX) {
    return null
  }
  const letters =
    start <= 26
      ? (ALPHA_NUMERALS[start - 1] ?? '')
      : (ALPHA_NUMERALS[Math.floor((start - 1) / 26) - 1] ?? '') +
        (ALPHA_NUMERALS[(start - 1) % 26] ?? '')
  return type === 'A' ? letters.toUpperCase() : letters
}

function parseSequentialAlphaListPaste(text: string): LibraryList | null {
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  if (lines.length < 2) return null
  const items: Array<{ marker: string; content: string }> = []
  for (const line of lines) {
    const match = line.trim().match(ALPHA_ORDERED_LIST_LINE_REGEX)
    if (!match?.[1] || match[2] === undefined) return null
    items.push({ marker: match[1], content: match[2] })
  }
  const firstMarker = items[0]?.marker
  if (!firstMarker) return null
  const type: 'a' | 'A' = /^[a-z]+$/.test(firstMarker) ? 'a' : 'A'
  const start = alphaStart(firstMarker)
  if (start < 1) return null
  const sequential = items.every(
    (item, index) => item.marker === startToAlpha(start + index, type),
  )
  if (!sequential) return null
  return {
    attrs: { start, type },
    content: items.map((item) => ({
      content: [{ content: [{ type: 'text', text: item.content }] }],
    })),
  }
}

function sanitizedPastedInline(content: unknown[] | undefined): JSONContent[] {
  return (content ?? []).flatMap((child) => {
    if (
      child &&
      typeof child === 'object' &&
      'type' in child &&
      child.type === 'text' &&
      'text' in child &&
      typeof child.text === 'string'
    ) {
      const text = withoutForbidden(child.text)
      return text === '' ? [] : [{ type: 'text', text }]
    }
    return [child as JSONContent]
  })
}

function pastedList(list: LibraryList): JSONContent {
  const type = list.attrs?.type
  return {
    type: ORDERED_LIST_NODE,
    attrs: {
      start: listStart(String(list.attrs?.start ?? 1)),
      type: ORDERED_LIST_TYPES.find((option) => option === type) ?? null,
    },
    content: (list.content ?? []).map((item) => ({
      type: LIST_ITEM_NODE,
      content: (item.content ?? []).map((paragraph) => ({
        type: PARAGRAPH_NODE,
        content: sanitizedPastedInline(paragraph.content),
      })),
    })),
  }
}

function parseOrderedListPaste(text: string): JSONContent | null {
  const normalized = text.replace(/\r\n?/g, '\n')
  const parsed =
    (parsePlainTextOrderedListPaste(normalized) as LibraryList | null) ??
    parseSequentialAlphaListPaste(normalized)
  return parsed ? pastedList(parsed) : null
}

function inHeadingSection($pos: ResolvedPos): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type.name === SECTION_NODE && node.attrs.kind === 'heading') {
      return true
    }
  }
  return false
}

function dispatchPaste(view: EditorView, tr: Transaction): boolean {
  if (!tr.docChanged) return false
  tr.setMeta('paste', true)
  tr.setMeta('uiEvent', 'paste')
  view.dispatch(tr.scrollIntoView())
  return true
}

export const FormatOrderedList = OrderedList.extend({
  name: ORDERED_LIST_NODE,
  addAttributes() {
    return {
      start: {
        default: 1,
        parseHTML: (element: HTMLElement) => {
          const start = Number(element.getAttribute('start') ?? '1')
          return Number.isSafeInteger(start) && start >= 0 ? start : 1
        },
        validate: integerBetween(
          `${ORDERED_LIST_NODE}.start`,
          0,
          LIST_START_MAX,
        ),
      },
      type: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const type =
            element.getAttribute('type') ||
            cssListType(element.getAttribute('style')) ||
            cssListType(element.querySelector('li')?.getAttribute('style'))
          return ORDERED_LIST_TYPES.find((option) => option === type) ?? null
        },
        validate: nonEmptyString(`${ORDERED_LIST_NODE}.type`, {
          nullable: true,
          oneOf: ORDERED_LIST_TYPES,
        }),
      },
    }
  },
  addInputRules() {
    return [
      wrappingInputRule({
        find: orderedListInputRegex,
        type: this.type,
        getAttributes: (match) => ({ start: listStart(match[1] ?? '1') }),
        joinPredicate: (match, node) =>
          !node.attrs.type &&
          node.childCount + node.attrs.start === listStart(match[1] ?? '1'),
      }),
    ]
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('formatOrderedListPaste'),
        props: {
          handlePaste: (view, event) => {
            if (event.clipboardData?.getData('text/html')?.trim()) return false
            const { $from } = view.state.selection
            if ($from.parent.type.spec.code || inHeadingSection($from)) {
              return false
            }
            const text = event.clipboardData?.getData('text/plain')
            const list = text ? parseOrderedListPaste(text) : null
            if (!list) return false
            try {
              const node = view.state.schema.nodeFromJSON(list)
              return dispatchPaste(
                view,
                view.state.tr.replaceSelectionWith(node, false),
              )
            } catch {
              return false
            }
          },
        },
      }),
    ]
  },
}).configure({ itemTypeName: LIST_ITEM_NODE })

export const FormatListKeymap = ListKeymap.configure({
  listTypes: [
    {
      itemName: LIST_ITEM_NODE,
      wrapperNames: [BULLET_LIST_NODE, ORDERED_LIST_NODE],
    },
  ],
})

export const FormatQuote = Blockquote.extend({ name: QUOTE_NODE })

function codeLanguage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const language = withoutForbidden(value).trim()
  return language === '' ? null : language
}

export const FormatCodeBlock = CodeBlock.extend({
  name: CODE_BLOCK_NODE,
  addAttributes() {
    return {
      [CODE_LANG_ATTR]: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const prefix = this.options.languageClassPrefix
          if (!prefix) return null
          const found = [...(element.firstElementChild?.classList ?? [])].find(
            (name) => name.startsWith(prefix),
          )
          return codeLanguage(found?.slice(prefix.length))
        },
        rendered: false,
        validate: nonEmptyString(`${CODE_BLOCK_NODE}.${CODE_LANG_ATTR}`, {
          nullable: true,
        }),
      },
    }
  },
  renderHTML({ node, HTMLAttributes }) {
    const language = codeLanguage(node.attrs[CODE_LANG_ATTR])
    return [
      'pre',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
      [
        'code',
        {
          class: language
            ? `${this.options.languageClassPrefix ?? ''}${language}`
            : null,
        },
        0,
      ],
    ]
  },
  addCommands() {
    return {
      setCodeBlock:
        (attributes) =>
        ({ commands }) =>
          commands.setNode(this.name, {
            [CODE_LANG_ATTR]: codeLanguage(attributes?.language),
          }),
      toggleCodeBlock:
        (attributes) =>
        ({ commands }) =>
          commands.toggleNode(this.name, PARAGRAPH_NODE, {
            [CODE_LANG_ATTR]: codeLanguage(attributes?.language),
          }),
    }
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('formatCodeBlockVSCodePaste'),
        props: {
          handlePaste: (view, event) => {
            if (!event.clipboardData || this.editor.isActive(this.name))
              return false
            if (inHeadingSection(view.state.selection.$from)) return false
            const text = event.clipboardData.getData('text/plain')
            let language: unknown = null
            try {
              const data: unknown = JSON.parse(
                event.clipboardData.getData('vscode-editor-data') || 'null',
              )
              if (data && typeof data === 'object' && 'mode' in data)
                language = data.mode
            } catch {
              return false
            }
            const lang = codeLanguage(language)
            const code = withoutForbidden(text.replace(/\r\n?/g, '\n'))
            if (!code || !lang) return false
            const { tr, schema } = view.state
            tr.replaceSelectionWith(
              this.type.create({ [CODE_LANG_ATTR]: lang }, schema.text(code)),
              false,
            )
            if (!tr.docChanged) return false
            if (tr.selection.$from.parent.type !== this.type) {
              tr.setSelection(
                TextSelection.near(
                  tr.doc.resolve(Math.max(0, tr.selection.from - 2)),
                ),
              )
            }
            return dispatchPaste(view, tr)
          },
        },
      }),
    ]
  },
  addInputRules() {
    return [/^```([a-z]+)?[\s\n]$/, /^~~~([a-z]+)?[\s\n]$/].map((find) =>
      textblockTypeInputRule({
        find,
        type: this.type,
        getAttributes: (match) => ({
          [CODE_LANG_ATTR]: codeLanguage(match[1]),
        }),
      }),
    )
  },
})

export const FormatRule = HorizontalRule.extend({ name: RULE_NODE }).configure({
  nextNodeType: PARAGRAPH_NODE,
})

export const FormatBreak = HardBreak.extend({ name: BREAK_NODE })

export const FormatBold = Bold.extend({ name: BOLD_MARK })
export const FormatItalic = Italic.extend({ name: ITALIC_MARK })
export const FormatUnderline = Underline.extend({ name: UNDERLINE_MARK })
export const FormatStrike = Strike.extend({ name: STRIKE_MARK })

export const FormatCode = Code.extend({ name: CODE_MARK })

function linkText(value: unknown): string | null {
  return typeof value === 'string' ? withoutForbidden(value) : null
}

export const FormatLink = Link.extend({
  name: LINK_MARK,
  addAttributes() {
    return {
      href: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          linkText(element.getAttribute('href')),
        validate: anyString(`${LINK_MARK}.href`),
      },
      title: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const title = linkText(element.getAttribute('title'))
          return title === '' ? null : title
        },
        validate: nonEmptyString(`${LINK_MARK}.title`, { nullable: true }),
      },
    }
  },
  renderHTML({ HTMLAttributes }) {
    const allowed = this.options.isAllowedUri(HTMLAttributes.href, {
      defaultValidate: (href: string) =>
        /^(https?:|mailto:|tel:|sms:|ftp:|ftps:|#|\/)/i.test(href),
      protocols: this.options.protocols,
      defaultProtocol: this.options.defaultProtocol,
    })
    if (!allowed) {
      return [
        'a',
        mergeAttributes(this.options.HTMLAttributes, {
          ...HTMLAttributes,
          href: '',
        }),
        0,
      ]
    }
    const title =
      typeof HTMLAttributes.title === 'string' && HTMLAttributes.title !== ''
        ? HTMLAttributes.title
        : typeof HTMLAttributes.href === 'string'
          ? HTMLAttributes.href
          : undefined
    return [
      'a',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { title }),
      0,
    ]
  },
}).configure({
  openOnClick: false,
  autolink: true,
  linkOnPaste: true,
})

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    formatColor: {
      setColor: (color: string) => ReturnType

      unsetColor: () => ReturnType
    }
  }
}

export const FormatColor = Mark.create({
  name: COLOR_MARK,
  addAttributes() {
    return {
      [COLOR_VALUE_ATTR]: {
        default: null,
        parseHTML: (element: HTMLElement) => storedColor(element.style.color),
        renderHTML: (attributes: Record<string, unknown>) => {
          const color = storedColor(attributes[COLOR_VALUE_ATTR])
          return color ? { style: `color: ${color}` } : {}
        },
        validate: nonEmptyString(`${COLOR_MARK}.${COLOR_VALUE_ATTR}`, {
          nullable: false,
          pattern: COLOR_PATTERN,
        }),
      },
    }
  },
  parseHTML() {
    return [
      {
        style: 'color',
        getAttrs: (value) => {
          const color = storedColor(value)
          return color ? { [COLOR_VALUE_ATTR]: color } : false
        },
      },
    ]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', HTMLAttributes, 0]
  },
  addCommands() {
    return {
      setColor:
        (color) =>
        ({ commands }) => {
          const value = storedColor(color)
          return value === null
            ? false
            : commands.setMark(this.name, { [COLOR_VALUE_ATTR]: value })
        },
      unsetColor:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name),
    }
  },
})

export function atomLabel(name: string) {
  return anyString(`${name}.label`)
}
