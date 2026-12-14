import { Editor, Extension } from '@tiptap/core'
import { closeHistory, history, redo, undo } from '@tiptap/pm/history'
import {
  Fragment,
  type Node as ProseMirrorNode,
  type Schema,
  Slice,
} from '@tiptap/pm/model'
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import {
  checkExpressionDoc,
  completeExpressionDoc,
  type ExpressionCaretPlace,
  type ExpressionContext,
  type ExpressionDocumentCheck,
  type ExpressionDocumentCompletions,
  type ExpressionImport,
  type ExpressionPmNode,
  expressionRhaiOf,
  expressionXmlFromPm,
  importExpressionText,
} from '@/lib/api/wasm'
import type {
  Completion,
  Diagnostic,
} from '@/lib/models/automations/automations'
import {
  blockOf,
  type ExpressionNames,
  expressionExtensions,
} from '@/lib/models/automations/expressionSchema'

export interface ExpressionDocumentEditorOptions {
  element: HTMLElement

  doc: ExpressionPmNode

  context: () => ExpressionContext

  names: () => ExpressionNames

  onChange: () => void

  onSelect: () => void

  onKeyDown: (event: KeyboardEvent) => boolean
  onBlur: () => void

  onRefused: (message: string) => void
}

export type ExpressionAttributes = Record<string, string | undefined>

export interface ExpressionFindings {
  xml: string | null
  diagnostics: Diagnostic[]

  check: ExpressionDocumentCheck | null
}

export interface ExpressionDocumentEditor {
  readonly editor: Editor

  doc(): ExpressionPmNode

  findings(): ExpressionFindings

  setDoc(doc: ExpressionPmNode): boolean

  recheck(): void

  caret(): number

  completions(): {
    place: ExpressionCaretPlace
    completions: Completion[]
  } | null

  mentionQuery(): { from: number; to: number; query: string } | null

  insertUser(from: number, to: number, id: string): void

  valueQuery(): ValueQuery | null

  insertValue(
    from: number,
    to: number,
    type: 'value' | 'item' | 'column',
    attrs: Record<string, string>,
  ): void

  acceptCompletion(completion: Completion): void

  redraw(): void
  setAttributes(attributes: ExpressionAttributes): void
  focus(): void
  destroy(): void
}

export interface ValueQuery {
  from: number
  to: number
  query: string

  column: boolean

  before: Readonly<Record<string, unknown>> | null
}

const EXTERNAL = 'expressionExternal'

interface CheckState {
  findings: ExpressionFindings
  decorations: DecorationSet
}

const checkKey = new PluginKey<CheckState>('expressionCheck')

const canonicalKey = new PluginKey('expressionCanonical')

const recheckKey = new PluginKey<'check' | 'draw'>('expressionRecheck')

export const COMPOSE_END_MS = 50

export function contentEnd(doc: ProseMirrorNode): number {
  return doc.content.size - 1
}

export function isWholeField(diagnostic: Diagnostic): boolean {
  return diagnostic.from === 0 && diagnostic.to === 0
}

function uncheckedFindings(doc: ExpressionPmNode): ExpressionFindings {
  let xml: string | null = null
  try {
    const converted = expressionXmlFromPm(doc)
    if ('xml' in converted) xml = converted.xml
  } catch {
    xml = null
  }
  return {
    xml,
    diagnostics: [
      {
        from: 0,
        to: 0,
        severity: 'error',
        message: 'This expression cannot be checked.',
      },
    ],
    check: null,
  }
}

function runCheck(
  doc: ProseMirrorNode,
  context: ExpressionContext,
): ExpressionFindings {
  const json = doc.toJSON() as ExpressionPmNode
  let answer: ReturnType<typeof checkExpressionDoc>
  try {
    answer = checkExpressionDoc(json, context)
  } catch {
    return uncheckedFindings(json)
  }
  if ('error' in answer) {
    const message =
      answer.error === 'tooLarge'
        ? 'This expression is too long to read.'
        : answer.error === 'itemName'
          ? 'This For each’s item name cannot be read.'
          : 'This expression cannot be read.'
    return {
      xml: null,
      diagnostics: [{ from: 0, to: 0, severity: 'error', message }],
      check: null,
    }
  }
  return { xml: answer.xml, diagnostics: answer.diagnostics, check: answer }
}

export function diagnosticDecorations(
  doc: ProseMirrorNode,
  diagnostics: readonly Diagnostic[],
): DecorationSet {
  const end = contentEnd(doc)
  const decorations: Decoration[] = []
  const ordered = [...diagnostics].sort((left, right) =>
    left.severity === right.severity ? 0 : left.severity === 'warning' ? -1 : 1,
  )
  for (const diagnostic of ordered) {
    if (isWholeField(diagnostic)) continue
    const attrs = {
      class: `expression-mark expression-mark-${diagnostic.severity}`,
    }
    const from = Math.max(0, Math.min(diagnostic.from, end))
    let to = Math.max(from, Math.min(diagnostic.to, doc.content.size))
    if (from === to) {
      if (from >= end) {
        decorations.push(
          Decoration.widget(
            end,
            () => {
              const mark = document.createElement('span')
              mark.className = `expression-end-mark ${attrs.class}`
              mark.setAttribute('aria-hidden', 'true')
              return mark
            },
            { side: -1, key: `end-${diagnostic.severity}` },
          ),
        )
        continue
      }
      to = from + 1
    }
    doc.nodesBetween(from, to, (node, pos) => {
      if (node.isText) {
        const start = Math.max(pos, from)
        const stop = Math.min(pos + node.nodeSize, to)
        if (start < stop)
          decorations.push(Decoration.inline(start, stop, attrs))
        return false
      }
      const whole = from <= pos && pos + node.nodeSize <= to
      if (whole && (node.isInline || node.type.name === 'template')) {
        decorations.push(Decoration.node(pos, pos + node.nodeSize, attrs))
        return false
      }
      return true
    })
  }
  return DecorationSet.create(doc, decorations)
}

function rootAttributes(state: EditorState): Record<string, string> {
  const classes = ['expression-text']
  if (state.doc.firstChild?.childCount === 0) classes.push('is-empty')
  const findings = checkKey.getState(state)?.findings
  if (
    findings?.diagnostics.some(
      (entry) => isWholeField(entry) && entry.severity === 'error',
    )
  )
    classes.push('expression-whole-error')
  return { class: classes.join(' ') }
}

const COMPLETES = /[A-Za-z0-9_)]$/

const CHANGE_CALL = /(?:^|[^A-Za-z0-9_.])(?:old|added|removed|edited)\($/

function importedContent(
  state: EditorState,
  rhai: string,
  item: string,
): Fragment | null {
  const imported = importExpressionText(rhai, item, false)
  if (!('doc' in imported)) return null
  return state.schema.nodeFromJSON(imported.doc).firstChild?.content ?? null
}

function holdsNode(fragment: Fragment): boolean {
  let found = false
  fragment.forEach((node) => {
    if (!node.isText) found = true
  })
  return found
}

export function liftedInput(
  state: EditorState,
  from: number,
  to: number,
  text: string,
  item: string,
): Transaction | null {
  const $from = state.doc.resolve(from)
  if ($from.parent.type.name !== 'paragraph' || !COMPLETES.test(text))
    return null
  const tr = state.tr.insertText(text, from, to)
  const caret = from + text.length
  const $caret = tr.doc.resolve(caret)
  const run = $caret.parent.childBefore($caret.parentOffset)
  if (!run.node?.isText) return null
  const runFrom = $caret.start() + run.offset
  const rhai = (run.node.text ?? '').slice(0, caret - runFrom)
  const next = tr.doc.textBetween(caret, Math.min(caret + 1, $caret.end()))
  if (/[A-Za-z0-9_]$/.test(text) && /^[A-Za-z0-9_]/.test(next)) return null
  let windowFrom = runFrom
  let lifted: Fragment | null = null
  const before = state.doc.resolve(from).nodeBefore
  if (
    text.endsWith(')') &&
    caret - text.length === runFrom &&
    before?.type.name === 'value' &&
    !before.attrs.of
  ) {
    const $value = tr.doc.resolve(runFrom - before.nodeSize)
    const call = $value.nodeBefore
    if (call?.isText && CHANGE_CALL.test(call.text ?? '')) {
      const valueRhai = expressionRhaiOf(
        {
          type: 'doc',
          content: [{ type: 'paragraph', content: [before.toJSON()] }],
        },
        item,
      )
      if (valueRhai === null) return null
      windowFrom = $value.pos - call.nodeSize
      lifted = importedContent(state, `${call.text}${valueRhai}${rhai}`, item)
      let changed = false
      lifted?.forEach((node) => {
        if (node.type.name === 'value' && node.attrs.of) changed = true
      })
      if (!changed) return null
    }
  }
  if (!lifted) {
    if (!rhai.includes('v_') && !rhai.includes('user(')) return null
    lifted = importedContent(state, rhai, item)
    if (!lifted || !holdsNode(lifted)) return null
  }
  tr.replaceWith(windowFrom, caret, lifted)
  tr.setSelection(TextSelection.create(tr.doc, windowFrom + lifted.size))
  return tr
}

function droppedText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function sliceDocument(
  slice: Slice,
  blockType: string,
): ExpressionPmNode {
  const first = slice.content.firstChild
  if (first?.isBlock)
    return { type: 'doc', content: [first.toJSON() as ExpressionPmNode] }
  const content = slice.content.toJSON() as ExpressionPmNode[] | null
  return {
    type: 'doc',
    content: [content ? { type: blockType, content } : { type: blockType }],
  }
}

function isExpressionFragment(html: string): boolean {
  return html.includes('data-pm-slice') && html.includes('data-expression=')
}

export function pastedText(
  state: EditorState,
  text: string,
  item: string,
): { slice: Slice } | { refused: string } {
  const inTemplate = kindAt(state) === 'template'
  const imported = importExpressionText(text, item, inTemplate)
  if ('error' in imported) return { refused: refusalOf(imported) }
  if (inTemplate)
    return {
      slice: new Slice(
        Fragment.from(text ? state.schema.text(text) : []),
        0,
        0,
      ),
    }
  const content =
    'doc' in imported
      ? state.schema.nodeFromJSON(imported.doc).firstChild?.content
      : null
  return { slice: new Slice(content ?? Fragment.empty, 0, 0) }
}

function refusalOf(
  imported: Extract<ExpressionImport, { error: string }>,
): string {
  return imported.error === 'forbidden'
    ? imported.message
    : imported.error === 'tooLarge'
      ? 'The text is too long to paste into an expression: nothing was pasted.'
      : 'This For each’s item name cannot be read: nothing was pasted.'
}

function kindAt(state: EditorState): 'paragraph' | 'template' {
  const { $from } = state.selection
  const parent = $from.parent.inlineContent
    ? $from.parent
    : state.doc.firstChild
  return parent?.type.name === 'template' ? 'template' : 'paragraph'
}

function fragmentKind(html: string): 'paragraph' | 'template' | null {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  const outer = body.querySelector('[data-pm-slice]')
  if (outer?.tagName === 'P') return 'paragraph'
  if (outer?.getAttribute('data-expression') === 'template') return 'template'
  if (body.querySelector('[data-expression="code"]')) return 'template'
  if (
    body.querySelector(
      '[data-expression="column"], [data-expression="user"], [data-expression="plugin"]',
    )
  ) {
    return 'paragraph'
  }
  return null
}

export function pastedFragment(
  state: EditorState,
  slice: Slice,
  clipboard: { html: string; text: string },
  item: string,
): { slice: Slice } | { refused: string } {
  for (const held of [
    slice.content.textBetween(0, slice.content.size, '\n', ''),
    clipboard.text,
  ]) {
    const checked = importExpressionText(held, item, true)
    if ('error' in checked) return { refused: refusalOf(checked) }
  }
  const target = kindAt(state)
  const source = fragmentKind(clipboard.html)
  if (source === null || source === target) return { slice }
  if (target === 'paragraph') return pastedText(state, clipboard.text, item)
  const imported = importExpressionText(clipboard.text, item, false)
  if ('error' in imported) return { refused: refusalOf(imported) }
  const content =
    'doc' in imported
      ? state.schema.nodeFromJSON(imported.doc).firstChild?.content
      : null
  if (!content || content.size === 0) return { slice: Slice.empty }
  const code = state.schema.nodes.code.createChecked(null, content)
  return { slice: new Slice(Fragment.from(code), 0, 0) }
}

export function copiedRhai(
  schema: Schema,
  slice: Slice,
  blockType: string,
  item: string,
): string {
  const doc = sliceDocument(slice, blockType)
  try {
    schema.nodeFromJSON(doc).check()
  } catch {
    return slice.content.textBetween(0, slice.content.size, '\n')
  }
  return (
    expressionRhaiOf(doc, item) ??
    slice.content.textBetween(0, slice.content.size, '\n')
  )
}

export function createExpressionDocumentEditor(
  options: ExpressionDocumentEditorOptions,
): ExpressionDocumentEditor {
  const drawn = new Set<() => void>()
  let composing = false

  let composeEnd: ReturnType<typeof setTimeout> | null = null

  const block = blockOf(options.doc)

  const findingsOf = (
    state: EditorState,
    findings: ExpressionFindings,
  ): CheckState => ({
    findings,
    decorations: diagnosticDecorations(state.doc, findings.diagnostics),
  })

  const ExpressionChecking = Extension.create({
    name: 'expressionChecking',
    priority: 1000,
    addKeyboardShortcuts() {
      const newline = (): boolean => {
        const { state, view } = this.editor
        view.dispatch(state.tr.insertText('\n').scrollIntoView())
        return true
      }
      return {
        Enter: newline,
        'Shift-Enter': newline,
        'Mod-z': () => undo(this.editor.state, this.editor.view.dispatch),
        'Mod-y': () => redo(this.editor.state, this.editor.view.dispatch),
        'Shift-Mod-z': () => redo(this.editor.state, this.editor.view.dispatch),
      }
    },
    addProseMirrorPlugins() {
      return [
        history(),
        new Plugin<CheckState>({
          key: checkKey,
          state: {
            init: (_config, state) =>
              findingsOf(state, runCheck(state.doc, options.context())),
            apply: (tr, previous, _old, next) => {
              if (tr.getMeta(canonicalKey)) {
                const findings = previous.findings.check
                  ? {
                      ...previous.findings,
                      check: { ...previous.findings.check, canonical: null },
                    }
                  : previous.findings
                return findingsOf(next, findings)
              }
              const recheck = tr.getMeta(recheckKey) as
                | 'check'
                | 'draw'
                | undefined
              if (!tr.docChanged && !recheck) {
                return {
                  findings: previous.findings,
                  decorations: previous.decorations.map(tr.mapping, tr.doc),
                }
              }
              const findings =
                recheck === 'draw'
                  ? previous.findings
                  : runCheck(next.doc, options.context())
              if (composing && recheck !== 'draw') {
                return {
                  findings,
                  decorations: previous.decorations.map(tr.mapping, tr.doc),
                }
              }
              if (findings.check?.canonical)
                return { findings, decorations: DecorationSet.empty }
              return findingsOf(next, findings)
            },
          },
          appendTransaction: (_transactions, _old, state) => {
            const canonical =
              checkKey.getState(state)?.findings.check?.canonical
            if (!canonical || composing) return null
            return replaceWithCanonical(state, canonical)
          },
          props: {
            decorations: (state) => checkKey.getState(state)?.decorations,
            attributes: rootAttributes,
          },
        }),
      ]
    },
  })

  function replaceWithCanonical(
    state: EditorState,
    canonical: ExpressionPmNode,
  ): Transaction {
    const doc = state.schema.nodeFromJSON(canonical)
    const tr = state.tr.setMeta(canonicalKey, true)
    const start = state.doc.content.findDiffStart(doc.content)
    const ends = state.doc.content.findDiffEnd(doc.content)
    if (start === null || !ends) return tr
    let { a: endA, b: endB } = ends
    const overlap = start - Math.min(endA, endB)
    if (overlap > 0) {
      endA += overlap
      endB += overlap
    }
    try {
      return tr.replace(start, endA, doc.slice(start, endB))
    } catch {
      const whole = state.tr.replaceWith(0, state.doc.content.size, doc.content)
      const at = Math.min(
        Math.max(state.selection.head, 1),
        whole.doc.content.size - 1,
      )
      return whole
        .setSelection(TextSelection.near(whole.doc.resolve(at)))
        .setMeta(canonicalKey, true)
    }
  }

  function completedAt(
    doc: ProseMirrorNode,
    position: number,
  ): ExpressionDocumentCompletions | null {
    try {
      const answer = completeExpressionDoc(
        doc.toJSON() as ExpressionPmNode,
        position,
        options.context(),
      )
      return 'error' in answer || answer.canonical !== null ? null : answer
    } catch {
      return null
    }
  }

  const editor: Editor = new Editor({
    element: options.element,
    extensions: [
      ...expressionExtensions({ names: options.names, drawn, block }),
      ExpressionChecking,
    ],
    content: options.doc,
    enableInputRules: false,
    enablePasteRules: false,
    editorProps: {
      handleTextInput: (view: EditorView, from, to, text) => {
        if (composing || view.composing) return false
        let tr: Transaction | null = null
        try {
          tr = liftedInput(view.state, from, to, text, options.context().item)
        } catch {
          tr = null
        }
        if (!tr) return false
        view.dispatch(tr.scrollIntoView())
        return true
      },
      clipboardTextSerializer: (slice, view) =>
        copiedRhai(
          view.state.schema,
          slice,
          view.state.doc.firstChild?.type.name ?? 'paragraph',
          options.context().item,
        ),
      handlePaste: (view, event, slice) => {
        const html = event.clipboardData?.getData('text/html') ?? ''
        const item = options.context().item
        let pasted: { slice: Slice } | { refused: string }
        const text = droppedText(
          event.clipboardData?.getData('text/plain') ?? '',
        )
        if (isExpressionFragment(html)) {
          pasted = pastedFragment(view.state, slice, { html, text }, item)
          if ('slice' in pasted && pasted.slice === slice) return false
        } else {
          if (text === '') return true
          pasted = pastedText(view.state, text, item)
        }
        if ('refused' in pasted) {
          options.onRefused(pasted.refused)
          return true
        }
        view.dispatch(
          view.state.tr.replaceSelection(pasted.slice).scrollIntoView(),
        )
        return true
      },
      handleDrop: (view, event, slice, moved) => {
        if (moved) return false
        const html = event.dataTransfer?.getData('text/html') ?? ''
        const fragment = isExpressionFragment(html)
        const text = droppedText(
          event.dataTransfer?.getData('text/plain') ?? '',
        )
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })
        if ((!fragment && text === '') || !at) return true
        const pos = Math.min(
          Math.max(at.pos, 1),
          view.state.doc.content.size - 1,
        )
        const placed = view.state.tr.setSelection(
          TextSelection.create(view.state.doc, pos),
        )
        const item = options.context().item
        const pasted = fragment
          ? pastedFragment(
              view.state.apply(placed),
              slice,
              { html, text },
              item,
            )
          : pastedText(view.state.apply(placed), text, item)
        if ('refused' in pasted) {
          options.onRefused(pasted.refused)
          return true
        }
        view.dispatch(placed.replaceSelection(pasted.slice).scrollIntoView())
        view.focus()
        return true
      },
      handleDOMEvents: {
        keydown: (_view, event) => {
          if (options.onKeyDown(event)) return true
          return event.key === 'Escape'
        },
        compositionstart: () => {
          composing = true
          if (composeEnd) clearTimeout(composeEnd)
          composeEnd = null
          return false
        },
        compositionend: (view) => {
          composing = false
          if (composeEnd) clearTimeout(composeEnd)
          composeEnd = setTimeout(() => {
            composeEnd = null
            if (editor.isDestroyed || composing || view.composing) return
            const { state } = view
            const canonical =
              checkKey.getState(state)?.findings.check?.canonical
            view.dispatch(
              canonical
                ? replaceWithCanonical(state, canonical)
                : state.tr
                    .setMeta(recheckKey, 'draw')
                    .setMeta('addToHistory', false),
            )
          }, COMPOSE_END_MS)
          return false
        },
      },
    },
    onUpdate: ({ transaction }) => {
      if (!transaction.docChanged || transaction.getMeta(EXTERNAL)) return
      options.onChange()
    },
    onSelectionUpdate: ({ transaction }) => {
      if (!transaction.docChanged) options.onSelect()
    },
    onBlur: () => options.onBlur(),
  })

  return {
    editor,
    doc: () => editor.state.doc.toJSON() as ExpressionPmNode,
    findings: () =>
      checkKey.getState(editor.state)?.findings ?? {
        xml: null,
        diagnostics: [],
        check: null,
      },
    setDoc(next) {
      if (blockOf(next) !== block) return false
      const { state, view } = editor
      const doc = state.schema.nodeFromJSON(next)
      if (doc.eq(state.doc)) return true
      view.dispatch(
        state.tr
          .replaceWith(0, state.doc.content.size, doc.content)
          .setMeta('addToHistory', false)
          .setMeta(EXTERNAL, true),
      )
      return true
    },
    recheck() {
      if (editor.isDestroyed) return
      const { state, view } = editor
      view.dispatch(
        state.tr.setMeta(recheckKey, 'check').setMeta('addToHistory', false),
      )
    },
    caret: () => editor.state.selection.head,
    completions() {
      const answer = completedAt(editor.state.doc, editor.state.selection.head)
      return answer
        ? { place: answer.place, completions: answer.completions }
        : null
    },
    mentionQuery() {
      const { state } = editor
      const { $head, empty } = state.selection
      if (!empty || $head.parent.type.name !== 'paragraph') return null
      const before = $head.parent.textBetween(
        0,
        $head.parentOffset,
        null,
        '\ufffc',
      )
      const found = /@([\p{L}\p{N}_.-]*)$/u.exec(before)
      if (!found) return null
      const from = $head.pos - found[0].length
      if (completedAt(state.doc, from)?.place !== 'code') return null
      return { from, to: $head.pos, query: found[1] ?? '' }
    },
    insertUser(from, to, id) {
      const { state, view } = editor
      const $from = state.doc.resolve(from)
      const before = $from.parent.textBetween(
        0,
        $from.parentOffset,
        null,
        '\ufffc',
      )
      const call = /(?:^|[^\p{L}\p{N}_.])user\($/u.test(before)
      const start = call ? from - 'user('.length : from
      const end =
        call &&
        state.doc.textBetween(to, Math.min(to + 1, state.doc.content.size)) ===
          ')'
          ? to + 1
          : to
      const node = state.schema.nodes.user.create({ id })
      const tr = state.tr.replaceWith(start, end, node)
      tr.setSelection(TextSelection.create(tr.doc, start + node.nodeSize))
      view.dispatch(tr.scrollIntoView())
    },
    valueQuery() {
      const { state } = editor
      const { $head, empty } = state.selection
      if (!empty || !$head.parent.isTextblock) return null
      const before = $head.parent.textBetween(0, $head.parentOffset, null, '￼')
      const found = /#((?:[\p{L}\p{N}_:-]+(?: [\p{L}\p{N}_:-]+)*)?)$/u.exec(
        before,
      )
      if (!found) return null
      const from = $head.pos - found[0].length
      const place = completedAt(state.doc, from)?.place
      if (place !== 'code' && place !== 'template') return null
      const column =
        place === 'code' &&
        before.slice(0, before.length - found[0].length).endsWith('.')
      const node = column ? state.doc.resolve(from - 1).nodeBefore : null
      return {
        from,
        to: $head.pos,
        query: found[1] ?? '',
        column,
        before: node?.type.name === 'value' ? node.attrs : null,
      }
    },
    insertValue(from, to, type, attrs) {
      const { state, view } = editor
      const $from = state.doc.resolve(from)
      const before = $from.parent.textBetween(0, $from.parentOffset, null, '￼')
      const old =
        type !== 'column' && /(?:^|[^\p{L}\p{N}_.])old\($/u.test(before)
      const start = old ? from - 'old('.length : from
      const end =
        old &&
        state.doc.textBetween(to, Math.min(to + 1, state.doc.content.size)) ===
          ')'
          ? to + 1
          : to
      const atom = state.schema.nodes[type].create(
        old ? { ...attrs, of: 'old' } : attrs,
      )
      const $start = state.doc.resolve(start)
      const node = $start.parent.canReplaceWith(
        $start.index(),
        $start.index(),
        atom.type,
      )
        ? atom
        : state.schema.nodes.code.create(null, atom)
      const tr = closeHistory(state.tr).replaceWith(start, end, node)
      tr.setSelection(TextSelection.create(tr.doc, start + node.nodeSize))
      view.dispatch(tr.scrollIntoView())
    },
    acceptCompletion(completion) {
      const { state, view } = editor
      const imported = importExpressionText(
        completion.insert,
        options.context().item,
        false,
      )
      const fragment =
        'doc' in imported
          ? state.schema.nodeFromJSON(imported.doc).firstChild?.content
          : undefined
      const tr = fragment
        ? state.tr.replaceWith(completion.from, completion.to, fragment)
        : state.tr.insertText(completion.insert, completion.from, completion.to)
      const size = fragment ? fragment.size : completion.insert.length
      tr.setSelection(TextSelection.create(tr.doc, completion.from + size))
      view.dispatch(tr.scrollIntoView())
    },
    redraw() {
      for (const draw of drawn) draw()
    },
    setAttributes(attributes) {
      if (editor.isDestroyed) return
      const defined: Record<string, string> = {}
      for (const [name, entry] of Object.entries(attributes))
        if (entry !== undefined) defined[name] = entry
      editor.view.setProps({ attributes: defined })
    },
    focus() {
      editor.view.focus()
    },
    destroy() {
      if (composeEnd) clearTimeout(composeEnd)
      drawn.clear()
      editor.destroy()
    },
  }
}
