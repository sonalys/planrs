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

/**
 * The editor's nodes and marks under the rich-text format's names (DR-0068
 * (c), package 5 step 5d-2): Tiptap's own extensions renamed, each library
 * string that names a node overridden (a list item's content, the lists'
 * item type, the list keymaps, the fallbacks of a heading and a code block
 * to a paragraph, the node after a rule), each attribute renamed to the
 * format's, and each attribute's constraints carried as a `validate`
 * function (`formatConstraints.ts`). The link declares only `href` and
 * `title`, and the colour is a mark of its own holding `value`.
 *
 * Marks are listed in the format's order (`names.json`'s `markOrder`:
 * link, color, b, i, u, s, code), which is how ProseMirror ranks a run's
 * marks; the link's own priority already puts it first.
 */

/** A paragraph: `p`, aligned by `TextAlign`. */
export const FormatParagraph = Paragraph.extend({ name: PARAGRAPH_NODE })

/**
 * A heading: `h` with its `level`, 1 to 6 (default 1). The schema holds
 * every level the format does; the writer is offered 1 to 3 (its input
 * rules and shortcuts), and a level of 4 to 6 is shown as stored.
 */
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

/** A list item: `li`, holding a paragraph and then blocks. */
export const FormatListItem = ListItem.extend({
  name: LIST_ITEM_NODE,
  content: `${PARAGRAPH_NODE} block*`,
}).configure({
  bulletListTypeName: BULLET_LIST_NODE,
  orderedListTypeName: ORDERED_LIST_NODE,
})

/** A bulleted list: `ul` of `li`. */
export const FormatBulletList = BulletList.extend({
  name: BULLET_LIST_NODE,
}).configure({ itemTypeName: LIST_ITEM_NODE })

/** The numbering types the format holds; any other reads as none. */
const ORDERED_LIST_TYPES = ['a', 'A', 'i', 'I'] as const

/** The numbers a list may start at, as the format holds them. */
const LIST_START_MAX = Number.MAX_SAFE_INTEGER

/** A list's start typed or pasted as `text`, clamped into the format's range. */
function listStart(text: string): number {
  const start = Number(text)
  return Number.isFinite(start) ? Math.min(LIST_START_MAX, Math.max(0, Math.trunc(start))) : 1
}

/**
 * The numbering type a list's CSS gives (`list-style-type`, as Google Docs
 * and Word write it), as the format holds it, or null.
 */
function cssListType(style: string | null | undefined): string | null {
  const value = /list-style-type\s*:\s*([^;]+)/i.exec(style ?? '')?.[1]?.trim().toLowerCase()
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

/** Tiptap's plain-text list, as JSON under its own names. */
interface LibraryList {
  attrs?: { start?: unknown; type?: unknown }
  content?: Array<{ content?: Array<{ content?: unknown[] }> }>
}

const ALPHA_ORDERED_LIST_LINE_REGEX = /^([a-z]{1,2}|[A-Z]{1,2})[.)]\s+(.+)$/
const ALPHA_NUMERALS = 'abcdefghijklmnopqrstuvwxyz'
const ALPHA_MARKER_MAX = 26 * 27

/** 1-based position of a 1–2 letter alphabetic list marker (`a` → 1, `aa` → 27). */
function alphaStart(marker: string): number {
  const lower = marker.toLowerCase()
  const base = 'a'.charCodeAt(0)
  if (lower.length === 1) {
    return lower.charCodeAt(0) - base + 1
  }
  if (lower.length === 2) {
    return (
      (lower.charCodeAt(0) - base + 1) * 26 +
      (lower.charCodeAt(1) - base + 1)
    )
  }
  return 0
}

/** Alphabetic marker for 1-based `start` in the given case, or null out of range. */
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

/**
 * Tiptap's `parsePlainTextOrderedListPaste` classifies single ambiguous
 * letters (`c`, `d`, `i`, `l`, `m`, `v`, `x`) as Roman numerals first (`c` =
 * 100), so `c. one\nd. two` fails because the next Roman after `100` is `ci`.
 * When Tiptap declines a multi-line paste, recognize sequential 1–2 letter
 * alphabetic lists (`a` or `A`) directly; genuine Roman lists (`i./ii.`,
 * `II./III.`) are already accepted by Tiptap first.
 */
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

/** Text nodes in a pasted list paragraph stripped of characters XML forbids. */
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

/**
 * A numbered list pasted as plain text (`1. one`, `a) two`), which Tiptap
 * reads as JSON under its own names, under the format's, its start clamped
 * and its numbering type one the format holds.
 */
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

/**
 * Parses a plain-text ordered list under the format's names, normalizing
 * line endings first and recovering sequential alphabetic lists whose opening
 * marker Tiptap classifies as a Roman numeral (`c. one\nd. two`).
 */
function parseOrderedListPaste(text: string): JSONContent | null {
  const normalized = text.replace(/\r\n?/g, '\n')
  const parsed =
    (parsePlainTextOrderedListPaste(normalized) as LibraryList | null) ??
    parseSequentialAlphaListPaste(normalized)
  return parsed ? pastedList(parsed) : null
}

/**
 * Whether `$pos` sits inside a page heading section (`section` of kind
 * `heading`), which in the stored format holds one `h` and nothing else.
 */
function inHeadingSection($pos: ResolvedPos): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type.name === SECTION_NODE && node.attrs.kind === 'heading') {
      return true
    }
  }
  return false
}

/** Dispatches a paste transaction when it changed the document. */
function dispatchPaste(view: EditorView, tr: Transaction): boolean {
  if (!tr.docChanged) return false
  tr.setMeta('paste', true)
  tr.setMeta('uiEvent', 'paste')
  view.dispatch(tr.scrollIntoView())
  return true
}

/**
 * A numbered list: `ol` of `li`, with its `start` and its numbering `type`.
 * Its input rule (`1. `) starts the list at the number typed, clamped into
 * the format's range: Tiptap's takes any number of digits (DR-0068 5d-2).
 * A list pasted as plain text is built under the format's names, and a
 * pasted list's numbering read from its CSS when it has no `type`
 * (FR-EDITOR-070).
 */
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
        validate: integerBetween(`${ORDERED_LIST_NODE}.start`, 0, LIST_START_MAX),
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
        // Typed at the end of a list of the default numbering whose next
        // number it is, the item joins that list.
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

/** The list keymaps, over the format's list item and lists. */
export const FormatListKeymap = ListKeymap.configure({
  listTypes: [
    {
      itemName: LIST_ITEM_NODE,
      wrapperNames: [BULLET_LIST_NODE, ORDERED_LIST_NODE],
    },
  ],
})

/** A quotation: `quote`. */
export const FormatQuote = Blockquote.extend({ name: QUOTE_NODE })

/** A language as a code block stores it: absent rather than empty. */
function codeLanguage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const language = withoutForbidden(value).trim()
  return language === '' ? null : language
}

/** A code block: `pre` with its language as `lang`. */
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
  // Code copied from VS Code is pasted as a code block of its language,
  // stored as `lang` (FR-EDITOR-070); Tiptap's would store `language`,
  // which the schema drops.
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('formatCodeBlockVSCodePaste'),
        props: {
          handlePaste: (view, event) => {
            if (!event.clipboardData || this.editor.isActive(this.name)) return false
            if (inHeadingSection(view.state.selection.$from)) return false
            const text = event.clipboardData.getData('text/plain')
            let language: unknown = null
            try {
              const data: unknown = JSON.parse(
                event.clipboardData.getData('vscode-editor-data') || 'null',
              )
              if (data && typeof data === 'object' && 'mode' in data) language = data.mode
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
                TextSelection.near(tr.doc.resolve(Math.max(0, tr.selection.from - 2))),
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
        getAttributes: (match) => ({ [CODE_LANG_ATTR]: codeLanguage(match[1]) }),
      }),
    )
  },
})

/** A horizontal rule: `hr`, followed by a paragraph when it ends a block. */
export const FormatRule = HorizontalRule.extend({ name: RULE_NODE }).configure({
  nextNodeType: PARAGRAPH_NODE,
})

/** A line break: `br`. */
export const FormatBreak = HardBreak.extend({ name: BREAK_NODE })

export const FormatBold = Bold.extend({ name: BOLD_MARK })
export const FormatItalic = Italic.extend({ name: ITALIC_MARK })
export const FormatUnderline = Underline.extend({ name: UNDERLINE_MARK })
export const FormatStrike = Strike.extend({ name: STRIKE_MARK })
/** Inline code, which holds no other mark (`excludes: '_'`). */
export const FormatCode = Code.extend({ name: CODE_MARK })

/** A link's address or title as stored: no character XML forbids. */
function linkText(value: unknown): string | null {
  return typeof value === 'string' ? withoutForbidden(value) : null
}

/**
 * A link: `link` holding only `href` and `title`, both declared with a null
 * default so both are always in its stored value; `title` is absent rather
 * than empty. The rest of its HTML (`target`, `rel`) is rendered from the
 * extension's options and never stored. Its rendered `title` falls back to
 * its address.
 */
export const FormatLink = Link.extend({
  name: LINK_MARK,
  addAttributes() {
    return {
      href: {
        default: null,
        parseHTML: (element: HTMLElement) => linkText(element.getAttribute('href')),
        // The format pins only its type: an empty address is a link to none.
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
      /** Colours the selection (`#rrggbb`); another colour colours nothing. */
      setColor: (color: string) => ReturnType
      /** Removes the selection's colour. */
      unsetColor: () => ReturnType
    }
  }
}

/**
 * Coloured text: the `color` mark holding its colour as `value`, `#rrggbb`
 * (DR-0068 (c)). It replaces Tiptap's colour, which is an attribute of a
 * `textStyle` mark; a colour written another way in pasted HTML is read as
 * `#rrggbb` when it is one, and dropped otherwise.
 */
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

/** The label an atom reads as: any string (`alwaysStored`, default ""). */
export function atomLabel(name: string) {
  return anyString(`${name}.label`)
}
