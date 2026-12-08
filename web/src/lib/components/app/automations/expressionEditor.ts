/**
 * The expression field's editor (DR-0069, FR-AUTO-049, FR-AUTO-109,
 * FR-AUTO-110): a small Tiptap editor of one paragraph of text and user
 * mentions, whose document is a view of the expression's text. Every Tiptap
 * import of the field is in this module, which the field imports when it
 * first mounts, so the page's first load does not carry it.
 */
import { Editor, Extension } from '@tiptap/core'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import { history, redo, undo } from '@tiptap/pm/history'
import { Fragment, type Node as ProseMirrorNode, type Schema, Slice } from '@tiptap/pm/model'
import { type EditorState, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { MENTION_NODE, MENTION_USER_ATTR } from '@/lib/editor/storedNames'
import { UserMentionNode } from '@/lib/editor/userMentionNode'
import type { Diagnostic } from '@/lib/models/automations/automations'
import {
  type ExpressionNodeJson,
  type OffsetPiece,
  expressionDocument,
  expressionSegments,
  isUserIdText,
  nodeSegments,
  offsetMap,
  segmentsText,
  textToDoc,
  docToText,
  userCall,
} from '@/lib/models/automations/expressionDocument'
import type { MentionUser } from '@/lib/models/workspace/users'

export interface ExpressionEditorOptions {
  element: HTMLElement
  value: string
  users: readonly MentionUser[]
  /** The expression's text after each change of the document. */
  onChange: (value: string) => void
  /** The caret moved with no change of the text. */
  onSelect: () => void
  /**
   * A key pressed in the field, before the editor's own handling; true when
   * the field took it (and prevented what it does by default).
   */
  onKeyDown: (event: KeyboardEvent) => boolean
  onBlur: () => void
}

/** The attributes the field sets on the editable element. */
export type ExpressionAttributes = Record<string, string | undefined>

export interface ExpressionEditor {
  /** The Tiptap editor, for tests. */
  readonly editor: Editor
  /** The expression the document writes. */
  value(): string
  /** Shows `value`, unless it is the text already shown; not undoable. */
  setValue(value: string): void
  /** The caret's place in the text. */
  caret(): number
  /** Replaces `from..to` of the text with `insert`, mentions read from it. */
  replace(from: number, to: number, insert: string): void
  /** Marks what the checker found, by the text's offsets. */
  setDiagnostics(diagnostics: readonly Diagnostic[]): void
  /** Draws each mention with the user's current name. */
  setUsers(users: readonly MentionUser[]): void
  setAttributes(attributes: ExpressionAttributes): void
  focus(): void
  destroy(): void
}

const diagnosticsKey = new PluginKey<DecorationSet>('expressionDiagnostics')

/** The text and mentions of the field's one paragraph. */
function documentNodes(doc: ProseMirrorNode): ExpressionNodeJson[] {
  const nodes: ExpressionNodeJson[] = []
  doc.firstChild?.forEach((node) => {
    nodes.push({ type: node.type.name, text: node.text, attrs: node.attrs })
  })
  return nodes
}

function documentMap(doc: ProseMirrorNode): OffsetPiece[] {
  return offsetMap(nodeSegments(documentNodes(doc)))
}

/** The nodes `text` is read as: its text and its users' mentions. */
function textFragment(schema: Schema, text: string): Fragment {
  return Fragment.from(
    expressionSegments(text).map((segment) =>
      segment.kind === 'text'
        ? schema.text(segment.text)
        : schema.nodes[MENTION_NODE].create({ [MENTION_USER_ATTR]: segment.id, label: '' }),
    ),
  )
}

/** Text from a clipboard or a drop, its line breaks as the field writes them. */
function droppedText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** Decorations for `diagnostics` (text offsets) on `doc`: inline over text, on the node of a mention. */
function diagnosticDecorations(doc: ProseMirrorNode, diagnostics: readonly Diagnostic[]): DecorationSet {
  const map = documentMap(doc)
  const length = map.at(-1)?.textTo ?? 0
  const decorations: Decoration[] = []
  // Warnings first, so an error over the same text is the class read last.
  // The classes are the field's own: a bare `error` or `warning` would also
  // take the page's utility rules (a padded box) and cover the lines around.
  const ordered = [...diagnostics].sort((left, right) =>
    left.severity === right.severity ? 0 : left.severity === 'warning' ? -1 : 1,
  )
  for (const { from, to, severity } of ordered) {
    let start = Math.max(0, Math.min(from, length))
    let end = Math.max(start, Math.min(to, length))
    // A problem with no width (nothing written where something is needed)
    // marks the character after it, or before it at the end.
    if (start === end) {
      if (end < length) end += 1
      else if (start > 0) start -= 1
      else continue
    }
    const docFrom = textToDoc(map, start, 'before')
    const docTo = textToDoc(map, end, 'after')
    const attrs = { class: `expression-mark expression-mark-${severity}` }
    for (const piece of map) {
      const pieceFrom = Math.max(piece.docFrom, docFrom)
      const pieceTo = Math.min(piece.docTo, docTo)
      if (pieceFrom >= pieceTo) continue
      // The paragraph's content starts at position 1.
      decorations.push(
        piece.user
          ? Decoration.node(pieceFrom + 1, pieceTo + 1, attrs)
          : Decoration.inline(pieceFrom + 1, pieceTo + 1, attrs),
      )
    }
  }
  return DecorationSet.create(doc, decorations)
}

export function createExpressionEditor(options: ExpressionEditorOptions): ExpressionEditor {
  let users = options.users
  /** The drawers of the mentions shown, redrawn when the users change. */
  const mentions = new Set<() => void>()
  let pendingDiagnostics: readonly Diagnostic[] | null = null
  let compositionTimer: ReturnType<typeof setTimeout> | null = null

  const ExpressionDocument = Document.extend({ content: 'paragraph' })
  const ExpressionParagraph = Paragraph.extend({ whitespace: 'pre', marks: '' })

  // FR-AUTO-110: the page's mention, drawn with the user's current name;
  // its text, copied, is `user("<id>")`.
  const ExpressionUserMention = UserMentionNode.extend({
    renderText({ node }) {
      return userCall(String(node.attrs[MENTION_USER_ATTR] ?? ''))
    },
    // A mention pasted or dropped as HTML whose id is no user's id (a
    // UUID in lower case) is read as its text, never as a mention.
    parseHTML() {
      return [
        {
          tag: '[data-user-id]',
          getAttrs: (element: HTMLElement) =>
            isUserIdText(element.getAttribute('data-user-id') ?? '') ? null : false,
        },
      ]
    },
    addNodeView() {
      return ({ node }) => {
        const dom = document.createElement('span')
        dom.className = 'user-mention'
        dom.contentEditable = 'false'
        let current = node
        const draw = (): void => {
          const user = current.attrs[MENTION_USER_ATTR]
          const id = typeof user === 'string' ? user : ''
          const username = users.find((user) => user.id === id)?.username
          dom.textContent = username ? `@${username}` : '@unknown user'
          dom.dataset.userId = id
        }
        draw()
        mentions.add(draw)
        return {
          dom,
          update: (next) => {
            if (next.type !== current.type) return false
            current = next
            draw()
            return true
          },
          destroy: () => {
            mentions.delete(draw)
          },
          ignoreMutation: () => true,
        }
      }
    },
  })

  const ExpressionBehaviour = Extension.create({
    name: 'expressionBehaviour',
    priority: 1000,
    addKeyboardShortcuts() {
      const newline = (): boolean => {
        const { state, view } = this.editor
        view.dispatch(state.tr.insertText('\n').scrollIntoView())
        return true
      }
      return {
        // An expression may run over lines: Enter writes a line break.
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
        new Plugin<DecorationSet>({
          key: diagnosticsKey,
          state: {
            init: () => DecorationSet.empty,
            apply: (tr, set) => (tr.getMeta(diagnosticsKey) as DecorationSet | undefined) ?? set.map(tr.mapping, tr.doc),
          },
          props: {
            decorations: (state: EditorState) => diagnosticsKey.getState(state),
            attributes: (state: EditorState): Record<string, string> =>
              state.doc.textContent === '' && state.doc.firstChild?.childCount === 0
                ? { class: 'expression-text is-empty' }
                : { class: 'expression-text' },
          },
        }),
      ]
    },
  })

  const applyDiagnostics = (diagnostics: readonly Diagnostic[]): void => {
    const { state, view } = editor
    view.dispatch(
      state.tr
        .setMeta(diagnosticsKey, diagnosticDecorations(state.doc, diagnostics))
        .setMeta('addToHistory', false),
    )
  }

  const editor: Editor = new Editor({
    element: options.element,
    extensions: [ExpressionDocument, ExpressionParagraph, Text, ExpressionUserMention, ExpressionBehaviour],
    content: expressionDocument(options.value),
    enableInputRules: false,
    enablePasteRules: false,
    editorProps: {
      handleDOMEvents: {
        keydown: (_view, event) => {
          if (options.onKeyDown(event)) return true
          // Escape is no key of the field's: leave it, not prevented, to
          // the page or the dialog around it.
          return event.key === 'Escape'
        },
        compositionend: () => {
          // Problems found while an input method composed are marked once
          // it is done, so the text being composed is not redrawn.
          if (compositionTimer) clearTimeout(compositionTimer)
          compositionTimer = setTimeout(() => {
            compositionTimer = null
            if (pendingDiagnostics && !editor.isDestroyed && !editor.view.composing) {
              const diagnostics = pendingDiagnostics
              pendingDiagnostics = null
              applyDiagnostics(diagnostics)
            }
          }, 0)
          return false
        },
      },
      // FR-AUTO-110: pasted text is read like a stored expression, so a
      // pasted `user("<id>")` becomes a mention.
      handlePaste: (view, event) => {
        const text = droppedText(event.clipboardData?.getData('text/plain') ?? '')
        if (text === '') return false
        const slice = new Slice(textFragment(view.state.schema, text), 0, 0)
        view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
        return true
      },
      // Text dropped from elsewhere is read as pasted text is, its line
      // breaks kept; a mention moved inside the field stays one.
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false
        const text = droppedText(event.dataTransfer?.getData('text/plain') ?? '')
        if (text === '') return false
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })
        if (!at) return false
        // Inside the one paragraph.
        const pos = Math.min(Math.max(at.pos, 1), view.state.doc.content.size - 1)
        const fragment = textFragment(view.state.schema, text)
        const tr = view.state.tr.insert(pos, fragment)
        tr.setSelection(TextSelection.create(tr.doc, pos + fragment.size))
        view.dispatch(tr.scrollIntoView())
        view.focus()
        return true
      },
    },
    onUpdate: ({ transaction }) => {
      if (transaction.getMeta('expressionExternal')) return
      options.onChange(value())
    },
    onSelectionUpdate: ({ transaction }) => {
      if (!transaction.docChanged) options.onSelect()
    },
    onBlur: () => options.onBlur(),
  })

  function value(): string {
    return segmentsText(nodeSegments(documentNodes(editor.state.doc)))
  }

  return {
    editor,
    value,
    setValue(next) {
      if (next === value()) return
      const { state, view } = editor
      const end = state.doc.content.size - 1
      const tr = state.tr
        .replaceWith(1, end, textFragment(state.schema, next))
        .setMeta('addToHistory', false)
        .setMeta('expressionExternal', true)
      view.dispatch(tr)
    },
    caret() {
      const { head } = editor.state.selection
      return docToText(documentMap(editor.state.doc), head - 1)
    },
    replace(from, to, insert) {
      const { state, view } = editor
      const map = documentMap(state.doc)
      const docFrom = textToDoc(map, from, 'before') + 1
      const docTo = Math.max(docFrom, textToDoc(map, to, 'after') + 1)
      const fragment = textFragment(state.schema, insert)
      const tr = state.tr.replaceWith(docFrom, docTo, fragment)
      tr.setSelection(TextSelection.create(tr.doc, docFrom + fragment.size))
      view.dispatch(tr.scrollIntoView())
    },
    setDiagnostics(diagnostics) {
      if (editor.isDestroyed) return
      if (editor.view.composing) {
        pendingDiagnostics = diagnostics
        return
      }
      pendingDiagnostics = null
      applyDiagnostics(diagnostics)
    },
    setUsers(next) {
      users = next
      for (const draw of mentions) draw()
    },
    setAttributes(attributes) {
      if (editor.isDestroyed) return
      const defined: Record<string, string> = {}
      for (const [name, entry] of Object.entries(attributes)) if (entry !== undefined) defined[name] = entry
      editor.view.setProps({ attributes: defined })
    },
    focus() {
      editor.view.focus()
    },
    destroy() {
      if (compositionTimer) clearTimeout(compositionTimer)
      mentions.clear()
      editor.destroy()
    },
  }
}
