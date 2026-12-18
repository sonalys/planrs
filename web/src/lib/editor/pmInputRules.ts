import {
  InputRule,
  inputRules,
  wrappingInputRule,
} from '@tiptap/pm/inputrules'
import type { MarkType, Schema } from '@tiptap/pm/model'
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import { canJoin, findWrapping } from '@tiptap/pm/transform'
import type { EditorView } from '@tiptap/pm/view'
import { OFFERED_HEADING_LEVELS, withoutForbidden } from './formatConstraints'
import {
  canBeHeadingAt,
  convertBlockToHeading,
  inHeadingSection,
} from './pmCommands'
import { codeLanguage, isAllowedLinkUri } from './pmSchema'
import type { JSONContent } from './pmTypes'
import {
  BOLD_MARK,
  BULLET_LIST_NODE,
  CODE_BLOCK_NODE,
  CODE_LANG_ATTR,
  CODE_MARK,
  HEADING_NODE,
  ITALIC_MARK,
  LINK_MARK,
  LIST_ITEM_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  QUOTE_NODE,
  RULE_NODE,
  STRIKE_MARK,
} from './storedNames'

const ORDERED_LIST_TYPES = ['a', 'A', 'i', 'I'] as const
const LIST_START_MAX = Number.MAX_SAFE_INTEGER
const ORDERED_LIST_INPUT_REGEX = /^(\d+)\.\s$/
const CODE_BLOCK_FENCE_REGEX = /^(?:```|~~~)([a-zA-Z0-9_+#.-]+)?$/
const CODE_BLOCK_INPUT_REGEX = /^(?:```|~~~)([a-zA-Z0-9_+#.-]+)?[\s\n]$/
const ALPHA_ORDERED_LIST_LINE_REGEX = /^([a-z]{1,2}|[A-Z]{1,2})[.)]\s+(.+)$/
const NUMERIC_ORDERED_LIST_LINE_REGEX = /^(\d+)[.)]\s+(.+)$/
const ROMAN_ORDERED_LIST_LINE_REGEX = /^([ivxlcdm]+|[IVXLCDM]+)[.)]\s+(.+)$/
const ALPHA_NUMERALS = 'abcdefghijklmnopqrstuvwxyz'
const ALPHA_MARKER_MAX = 26 * 27

const ROMAN_VALUES: ReadonlyArray<readonly [number, string]> = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
]

function listStart(text: string): number {
  const start = Number(text)
  return Number.isFinite(start)
    ? Math.min(LIST_START_MAX, Math.max(0, Math.trunc(start)))
    : 1
}

function toRoman(num: number): string {
  if (!Number.isInteger(num) || num < 1 || num > 3999) return ''
  let remaining = num
  let result = ''
  for (const [value, symbol] of ROMAN_VALUES) {
    while (remaining >= value) {
      result += symbol
      remaining -= value
    }
  }
  return result
}

function fromRoman(marker: string): number {
  const lower = marker.toLowerCase()
  let index = 0
  let total = 0
  for (const [value, symbol] of ROMAN_VALUES) {
    while (lower.startsWith(symbol, index)) {
      total += value
      index += symbol.length
    }
  }
  if (index !== lower.length || total < 1) return 0
  return toRoman(total) === lower ? total : 0
}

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

function buildPastedOrderedList(
  start: number,
  type: (typeof ORDERED_LIST_TYPES)[number] | null,
  contents: readonly string[],
): JSONContent {
  return {
    type: ORDERED_LIST_NODE,
    attrs: {
      start: listStart(String(start)),
      type,
    },
    content: contents.map((raw) => {
      const text = withoutForbidden(raw)
      return {
        type: LIST_ITEM_NODE,
        content: [
          {
            type: PARAGRAPH_NODE,
            content: text === '' ? [] : [{ type: 'text', text }],
          },
        ],
      }
    }),
  }
}

function parseNumericList(lines: readonly string[]): JSONContent | null {
  const items: Array<{ num: number; content: string }> = []
  for (const line of lines) {
    const match = line.match(NUMERIC_ORDERED_LIST_LINE_REGEX)
    if (!match?.[1] || match[2] === undefined) return null
    const num = Number(match[1])
    if (!Number.isSafeInteger(num) || num < 0) return null
    items.push({ num, content: match[2] })
  }
  const first = items[0]
  if (!first) return null
  if (!items.every((item, idx) => item.num === first.num + idx)) return null
  return buildPastedOrderedList(
    first.num,
    null,
    items.map((item) => item.content),
  )
}

function parseRomanList(lines: readonly string[]): JSONContent | null {
  if (lines.length < 2) return null
  const items: Array<{ marker: string; num: number; content: string }> = []
  for (const line of lines) {
    const match = line.match(ROMAN_ORDERED_LIST_LINE_REGEX)
    if (!match?.[1] || match[2] === undefined) return null
    const num = fromRoman(match[1])
    if (num < 1) return null
    items.push({ marker: match[1], num, content: match[2] })
  }
  const first = items[0]
  if (!first) return null
  const upper = /^[IVXLCDM]+$/.test(first.marker)
  const lower = /^[ivxlcdm]+$/.test(first.marker)
  if (!upper && !lower) return null
  const sequential = items.every((item, idx) => {
    const expected = toRoman(first.num + idx)
    return item.marker === (upper ? expected.toUpperCase() : expected)
  })
  if (!sequential) return null
  return buildPastedOrderedList(
    first.num,
    upper ? 'I' : 'i',
    items.map((item) => item.content),
  )
}

function parseSequentialAlphaList(lines: readonly string[]): JSONContent | null {
  if (lines.length < 2) return null
  const items: Array<{ marker: string; content: string }> = []
  for (const line of lines) {
    const match = line.match(ALPHA_ORDERED_LIST_LINE_REGEX)
    if (!match?.[1] || match[2] === undefined) return null
    items.push({ marker: match[1], content: match[2] })
  }
  const firstMarker = items[0]?.marker
  if (!firstMarker) return null
  const isLower = /^[a-z]+$/.test(firstMarker)
  const isUpper = /^[A-Z]+$/.test(firstMarker)
  if (!isLower && !isUpper) return null
  const type: 'a' | 'A' = isLower ? 'a' : 'A'
  const start = alphaStart(firstMarker)
  if (start < 1) return null
  const sequential = items.every(
    (item, idx) => item.marker === startToAlpha(start + idx, type),
  )
  if (!sequential) return null
  return buildPastedOrderedList(
    start,
    type,
    items.map((item) => item.content),
  )
}

function parseOrderedListPaste(text: string): JSONContent | null {
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return null
  return (
    parseNumericList(lines) ??
    parseRomanList(lines) ??
    parseSequentialAlphaList(lines)
  )
}

export function matchCodeBlockFence(
  state: EditorState,
): { lang: string | null } | null {
  const codeBlockType = state.schema.nodes[CODE_BLOCK_NODE]
  const paraType = state.schema.nodes[PARAGRAPH_NODE]
  if (!codeBlockType || !paraType) return null
  const { $from, empty } = state.selection
  if (
    !empty ||
    $from.parent.type !== paraType ||
    $from.parentOffset !== $from.parent.content.size ||
    inHeadingSection($from)
  ) {
    return null
  }
  const codeMarkType = state.schema.marks[CODE_MARK]
  if (
    codeMarkType &&
    state.doc.rangeHasMark($from.start(), $from.end(), codeMarkType)
  ) {
    return null
  }
  const text = $from.parent.textBetween(
    0,
    $from.parentOffset,
    undefined,
    '\ufffc',
  )
  const match = CODE_BLOCK_FENCE_REGEX.exec(text)
  if (!match) return null
  if (
    !$from
      .node(-1)
      .canReplaceWith($from.index(-1), $from.indexAfter(-1), codeBlockType)
  ) {
    return null
  }
  return { lang: codeLanguage(match[1]) }
}

export function isCodeBlockFenceTrigger(state: EditorState): boolean {
  return matchCodeBlockFence(state) !== null
}

function dispatchPaste(view: EditorView, tr: Transaction): boolean {
  if (!tr.docChanged) return false
  tr.setMeta('paste', true)
  tr.setMeta('uiEvent', 'paste')
  view.dispatch(tr.scrollIntoView())
  return true
}

function markInputRule(regexp: RegExp, markType: MarkType): InputRule {
  return new InputRule(
    regexp,
    (state, match, start, end, text) => {
      const open = match[1]
      const inner = match[2]
      const close = match[3]
      if (!open || !inner || !close) return null
      const from = start + match[0].length - text.length
      const openStart =
        start + match[0].length - open.length - inner.length - close.length
      if (
        openStart < 0 ||
        !state.doc.resolve(openStart).parent.type.allowsMarkType(markType)
      ) {
        return null
      }
      const textStart = openStart + open.length
      const textEnd = textStart + inner.length
      const tr = state.tr
      if (from >= textEnd) {
        if (textEnd < end) tr.delete(textEnd, end)
        tr.delete(openStart, textStart)
      } else if (from >= textStart) {
        tr.insertText(inner.slice(from - textStart), from, end)
        tr.delete(openStart, textStart)
      } else {
        tr.insertText(inner, openStart, end)
      }
      tr.addMark(openStart, openStart + inner.length, markType.create())
      tr.removeStoredMark(markType)
      return tr
    },
    { inCodeMark: false },
  )
}

export function createFormatInputRulesPlugin(schema: Schema): Plugin {
  const rules: InputRule[] = []
  const headingType = schema.nodes[HEADING_NODE]
  if (headingType) {
    const maxHeadingLevel = Math.max(...OFFERED_HEADING_LEVELS)
    rules.push(
      new InputRule(
        new RegExp(`^(#{1,${maxHeadingLevel}})\\s$`),
        (state, match, start, end) => {
          const $start = state.doc.resolve(start)
          if (!canBeHeadingAt($start)) return null
          const level = match[1]?.length ?? 1
          const tr = state.tr.delete(start, end)
          const blockPos = tr.doc.resolve(start).before()
          if (!convertBlockToHeading(tr, blockPos, level, 0, 0)) {
            return null
          }
          return tr
        },
        { inCodeMark: false },
      ),
    )
  }
  const bulletType = schema.nodes[BULLET_LIST_NODE]
  if (bulletType) {
    rules.push(
      wrappingInputRule(/^\s*([-+*])\s$/, {
        nodeType: bulletType,
        inCodeMark: false,
      }),
    )
  }
  const orderedType = schema.nodes[ORDERED_LIST_NODE]
  if (orderedType) {
    rules.push(
      wrappingInputRule(ORDERED_LIST_INPUT_REGEX, {
        nodeType: orderedType,
        getAttrs: (match) => ({ start: listStart(match[1] ?? '1') }),
        joinPredicate: (match, node) =>
          !node.attrs.type &&
          node.childCount + Number(node.attrs.start ?? 1) ===
            listStart(match[1] ?? '1'),
        inCodeMark: false,
      }),
    )
  }
  const quoteType = schema.nodes[QUOTE_NODE]
  if (quoteType) {
    rules.push(
      new InputRule(
        /^\s*>\s$/,
        (state, _match, start, end) => {
          if (inHeadingSection(state.doc.resolve(start))) return null
          const tr = state.tr.delete(start, end)
          const $start = tr.doc.resolve(start)
          const range = $start.blockRange()
          const wrapping = range && findWrapping(range, quoteType)
          if (!range || !wrapping) return null
          tr.wrap(range, wrapping)
          const before = tr.doc.resolve(start - 1).nodeBefore
          if (
            before &&
            before.type === quoteType &&
            canJoin(tr.doc, start - 1)
          ) {
            tr.join(start - 1)
          }
          return tr
        },
        { inCodeMark: false },
      ),
    )
  }
  const codeBlockType = schema.nodes[CODE_BLOCK_NODE]
  if (codeBlockType) {
    rules.push(
      new InputRule(
        CODE_BLOCK_INPUT_REGEX,
        (state, match, start, end) => {
          const $start = state.doc.resolve(start)
          if (inHeadingSection($start)) return null
          if (
            !$start
              .node(-1)
              .canReplaceWith(
                $start.index(-1),
                $start.indexAfter(-1),
                codeBlockType,
              )
          ) {
            return null
          }
          return state.tr
            .delete(start, end)
            .setBlockType(start, start, codeBlockType, {
              [CODE_LANG_ATTR]: codeLanguage(match[1]),
            })
        },
        { inCodeMark: false },
      ),
    )
  }
  const ruleType = schema.nodes[RULE_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (ruleType) {
    rules.push(
      new InputRule(/^(?:---|—-|___\s|\*\*\*\s)$/, (state, _match, start, end) => {
        const $start = state.doc.resolve(start)
        if ($start.parent.type.spec.code || inHeadingSection($start)) return null
        const tr = state.tr.replaceWith(start - 1, end, ruleType.create())
        if (paraType) {
          const after = tr.mapping.map(end)
          try {
            tr.insert(after, paraType.create())
            tr.setSelection(TextSelection.near(tr.doc.resolve(after + 1)))
          } catch {}
        }
        return tr
      }),
    )
  }
  const boldType = schema.marks[BOLD_MARK]
  if (boldType) {
    rules.push(markInputRule(/(?<=^|[\s\ufffc])(\*\*)([^*]+)(\*\*)$/, boldType))
    rules.push(markInputRule(/(?<=^|[\s\ufffc])(__)([^_]+)(__)$/, boldType))
  }
  const italicType = schema.marks[ITALIC_MARK]
  if (italicType) {
    rules.push(markInputRule(/(?<=^|[\s\ufffc])(\*)([^*]+)(\*)$/, italicType))
    rules.push(markInputRule(/(?<=^|[\s\ufffc])(_)([^_]+)(_)$/, italicType))
  }
  const strikeType = schema.marks[STRIKE_MARK]
  if (strikeType) {
    rules.push(markInputRule(/(?<=^|[\s\ufffc])(~~)([^~]+)(~~)$/, strikeType))
  }
  const codeType = schema.marks[CODE_MARK]
  if (codeType) {
    rules.push(markInputRule(/(?<=^|[^`])(`)([^`]+)(`)$/, codeType))
  }
  return inputRules({ rules })
}

export function createOrderedListPastePlugin(): Plugin {
  return new Plugin({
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
  })
}

export function createCodeBlockPastePlugin(): Plugin {
  return new Plugin({
    key: new PluginKey('formatCodeBlockVSCodePaste'),
    props: {
      handlePaste: (view, event) => {
        const codeBlockType = view.state.schema.nodes[CODE_BLOCK_NODE]
        if (!codeBlockType || !event.clipboardData) return false
        const { $from } = view.state.selection
        if ($from.parent.type === codeBlockType || inHeadingSection($from)) {
          return false
        }
        const text = event.clipboardData.getData('text/plain')
        let language: unknown = null
        try {
          const data: unknown = JSON.parse(
            event.clipboardData.getData('vscode-editor-data') || 'null',
          )
          if (data && typeof data === 'object' && 'mode' in data) {
            language = data.mode
          }
        } catch {
          return false
        }
        const lang = codeLanguage(language)
        const code = withoutForbidden(text.replace(/\r\n?/g, '\n'))
        if (!code || !lang) return false
        const { tr, schema } = view.state
        tr.replaceSelectionWith(
          codeBlockType.create({ [CODE_LANG_ATTR]: lang }, schema.text(code)),
          false,
        )
        if (!tr.docChanged) return false
        if (tr.selection.$from.parent.type !== codeBlockType) {
          tr.setSelection(
            TextSelection.near(
              tr.doc.resolve(Math.max(0, tr.selection.from - 2)),
            ),
          )
        }
        return dispatchPaste(view, tr)
      },
    },
  })
}

const SINGLE_URL_PATTERN = /^https?:\/\/[^\s<>"]+$/i
const AUTOLINK_PATTERN = /(https?:\/\/[^\s<>"]+?)([.,;:!?)}\]]*)$/i

export function createLinkPastePlugin(): Plugin {
  return new Plugin({
    key: new PluginKey('formatLinkPaste'),
    props: {
      handlePaste: (view, event) => {
        const linkType = view.state.schema.marks[LINK_MARK]
        if (!linkType || view.state.selection.empty) return false
        const text = event.clipboardData?.getData('text/plain')?.trim() ?? ''
        if (!SINGLE_URL_PATTERN.test(text) || !isAllowedLinkUri(text)) {
          return false
        }
        const { from, to } = view.state.selection
        const tr = view.state.tr.addMark(
          from,
          to,
          linkType.create({ href: text, title: null }),
        )
        view.dispatch(tr)
        return true
      },
    },
  })
}

export function createAutolinkPlugin(): Plugin {
  return new Plugin({
    key: new PluginKey('formatAutolink'),
    appendTransaction(transactions, _oldState, newState) {
      const linkType = newState.schema.marks[LINK_MARK]
      if (!linkType) return null
      const docChanged = transactions.some((tr) => tr.docChanged)
      if (!docChanged) return null
      const lastTr = transactions[transactions.length - 1]
      if (!lastTr || lastTr.getMeta('paste') || lastTr.getMeta('history$')) {
        return null
      }
      const { $from, empty } = newState.selection
      if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) {
        return null
      }
      const textBefore = $from.parent.textBetween(
        0,
        $from.parentOffset,
        undefined,
        '\ufffc',
      )
      if (!/\s$/.test(textBefore)) return null
      const withoutSpace = textBefore.slice(0, -1)
      const tokenStart = withoutSpace.search(/[^\s\ufffc]+$/)
      if (tokenStart < 0) return null
      const token = withoutSpace.slice(tokenStart)
      const match = AUTOLINK_PATTERN.exec(token)
      const href = match?.[1]
      if (!href || !isAllowedLinkUri(href)) return null
      const startPos = $from.start() + tokenStart
      const endPos = startPos + href.length
      if (newState.doc.rangeHasMark(startPos, endPos, linkType)) return null
      return newState.tr.addMark(
        startPos,
        endPos,
        linkType.create({ href, title: null }),
      )
    },
  })
}
