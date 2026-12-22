import { baseKeymap, chainCommands, exitCode } from '@tiptap/pm/commands'
import { closeHistory, history, redo, undo } from '@tiptap/pm/history'
import { keymap } from '@tiptap/pm/keymap'
import type { Schema } from '@tiptap/pm/model'
import {
  liftListItem,
  sinkListItem,
  splitListItem,
} from '@tiptap/pm/schema-list'
import {
  type Command,
  Plugin,
  TextSelection,
} from '@tiptap/pm/state'
import { canSplit } from '@tiptap/pm/transform'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { OFFERED_HEADING_LEVELS } from './formatConstraints'
import {
  deleteAcrossInlineCodeBoundary,
  exitCodeBlockAfter,
  exitInlineCodeMark,
  firstBreakOffsetInNode,
  inHeadingSection,
  inlineCodeBoundary,
  isMarkActive,
  setHardBreakCommand,
  syncInlineCodeDomCaret,
  toggleBlockquoteCommand,
  toggleCodeBlockCommand,
  toggleHeadingCommand,
  toggleListCommand,
  toggleMarkCommand,
} from './pmCommands'
import { matchCodeBlockFence } from './pmInputRules'
import { getMarkRange } from './pmTypes'
import {
  BOLD_MARK,
  BULLET_LIST_NODE,
  CODE_BLOCK_NODE,
  CODE_LANG_ATTR,
  CODE_MARK,
  HEADING_NODE,
  ITALIC_MARK,
  LIST_ITEM_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  STRIKE_MARK,
  UNDERLINE_MARK,
} from './storedNames'
import { HISTORY_BOUNDARY_META } from './yrsEditorBinding'

function isListWrapper(name: string): boolean {
  return name === BULLET_LIST_NODE || name === ORDERED_LIST_NODE
}

function withHistoryBoundary(command: Command): Command {
  return (state, dispatch, view) => {
    if (!dispatch) return command(state, undefined, view)
    return command(
      state,
      (tr) => {
        dispatch(closeHistory(tr).setMeta(HISTORY_BOUNDARY_META, true))
        if (view && !view.isDestroyed) {
          view.dispatch(closeHistory(view.state.tr))
        }
      },
      view,
    )
  }
}

function handleEmptyListItemEnter(schema: Schema): Command {
  const itemType = schema.nodes[LIST_ITEM_NODE]
  if (!itemType) return () => false
  return withHistoryBoundary((state, dispatch, view) => {
    const { $from, empty } = state.selection
    if (!empty || $from.depth < 2) return false
    if (
      $from.node(-1).type !== itemType ||
      !$from.parent.isTextblock ||
      $from.parent.content.size !== 0 ||
      $from.node(-1).childCount !== 1
    ) {
      return false
    }
    return liftListItem(itemType)(state, dispatch, view)
  })
}

function handleListBackspace(schema: Schema): Command {
  const itemType = schema.nodes[LIST_ITEM_NODE]
  if (!itemType) return () => false
  return withHistoryBoundary((state, dispatch, view) => {
    const { $from, empty } = state.selection
    if (!empty || $from.parentOffset !== 0) return false
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      if ($from.node(depth).type === itemType) {
        if ($from.index(depth) === 0) {
          return liftListItem(itemType)(state, dispatch, view)
        }
        break
      }
    }
    const beforeIndex = $from.index($from.depth - 1)
    if (beforeIndex > 0) {
      const parent = $from.node($from.depth - 1)
      const prev = parent.child(beforeIndex - 1)
      if (isListWrapper(prev.type.name) && $from.parent.isTextblock) {
        const paraFrom = $from.before($from.depth)
        const paraTo = $from.after($from.depth)
        const listStart = paraFrom - prev.nodeSize
        const listEnd = paraFrom - 1
        const targetSelection = TextSelection.near(
          state.doc.resolve(listEnd),
          -1,
        )
        const targetPos = targetSelection.$from.pos
        const targetParent = targetSelection.$from.parent
        if (
          targetPos <= listStart ||
          targetPos >= paraFrom ||
          !targetParent.isTextblock
        ) {
          return false
        }
        if (dispatch) {
          const tr = state.tr
            .delete(paraFrom, paraTo)
            .setMeta('uiEvent', 'delete')
          if ($from.parent.content.size > 0) {
            const content = targetParent.type.spec.code
              ? $from.parent.textContent.length > 0
                ? schema.text($from.parent.textContent)
                : null
              : $from.parent.content
            if (content) tr.insert(targetPos, content)
          }
          tr.setSelection(TextSelection.create(tr.doc, targetPos))
          dispatch(tr.scrollIntoView())
        }
        return true
      }
    }
    return false
  })
}

function handleCodeBlockFenceEnter(schema: Schema): Command {
  const codeBlockType = schema.nodes[CODE_BLOCK_NODE]
  if (!codeBlockType) return () => false
  return (state, dispatch) => {
    const match = matchCodeBlockFence(state)
    if (!match) return false
    if (dispatch) {
      const { $from } = state.selection
      const start = $from.start()
      const tr = state.tr
        .delete(start, $from.end())
        .setBlockType(start, start, codeBlockType, {
          [CODE_LANG_ATTR]: match.lang,
        })
      dispatch(tr.scrollIntoView())
    }
    return true
  }
}

const CLOSING_CODE_FENCE_REGEX = /^(?:```|~~~)$/

function handleCodeBlockEnter(schema: Schema): Command {
  const codeBlockType = schema.nodes[CODE_BLOCK_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!codeBlockType || !paraType) return () => false
  return (state, dispatch) => {
    const { $from, empty } = state.selection
    if (!empty || $from.parent.type !== codeBlockType) return false
    const atEnd = $from.parentOffset === $from.parent.content.size
    const text = $from.parent.textContent
    if (atEnd && text.endsWith('\n\n')) {
      const tr = state.tr
      const end = $from.after()
      tr.delete($from.pos - 2, $from.pos)
      if (!exitCodeBlockAfter(tr, end, paraType)) return false
      if (dispatch) dispatch(tr.scrollIntoView())
      return true
    }
    if (atEnd) {
      const lastNewline = text.lastIndexOf('\n')
      const lastLine = text.slice(lastNewline + 1)
      if (CLOSING_CODE_FENCE_REGEX.test(lastLine)) {
        const tr = state.tr
        const end = $from.after()
        const deleteFrom =
          lastNewline >= 0 ? $from.start() + lastNewline : $from.start()
        tr.delete(deleteFrom, $from.pos)
        if (!exitCodeBlockAfter(tr, end, paraType)) return false
        if (dispatch) dispatch(tr.scrollIntoView())
        return true
      }
    }
    if (dispatch) {
      dispatch(state.tr.insertText('\n').scrollIntoView())
    }
    return true
  }
}

function handleCodeBlockSelectAll(schema: Schema): Command {
  const codeBlockType = schema.nodes[CODE_BLOCK_NODE]
  if (!codeBlockType) return () => false
  return (state, dispatch) => {
    const { $from, $to, from, to } = state.selection
    if (
      $from.parent.type !== codeBlockType ||
      $to.parent.type !== codeBlockType ||
      !$from.sameParent($to)
    ) {
      return false
    }
    const start = $from.start()
    const end = $from.end()
    if (start >= end || (from === start && to === end)) return false
    if (dispatch) {
      dispatch(
        state.tr
          .setSelection(TextSelection.create(state.doc, start, end))
          .scrollIntoView(),
      )
    }
    return true
  }
}

function handleCodeBlockBackspace(schema: Schema): Command {
  const codeBlockType = schema.nodes[CODE_BLOCK_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!codeBlockType || !paraType) return () => false
  return (state, dispatch) => {
    const { $from, empty } = state.selection
    if (
      !empty ||
      $from.parent.type !== codeBlockType ||
      $from.parentOffset !== 0
    ) {
      return false
    }
    if (dispatch) {
      dispatch(
        state.tr.setBlockType($from.before(), $from.after(), paraType),
      )
    }
    return true
  }
}

function handleHeadingBackspace(schema: Schema): Command {
  const headingType = schema.nodes[HEADING_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!headingType || !paraType) return () => false
  return (state, dispatch) => {
    const { $from, empty } = state.selection
    if (
      !empty ||
      $from.parent.type !== headingType ||
      $from.parentOffset !== 0 ||
      inHeadingSection($from)
    ) {
      return false
    }
    if (dispatch) {
      dispatch(state.tr.setBlockType($from.before(), $from.after(), paraType))
    }
    return true
  }
}

export function handleHeadingShiftEnter(schema: Schema): Command {
  const headingType = schema.nodes[HEADING_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!headingType || !paraType) return () => false
  return withHistoryBoundary((state, dispatch) => {
    const { $from, $to } = state.selection
    if ($from.parent.type !== headingType) return false
    if (inHeadingSection($from)) return true
    if (!$from.sameParent($to)) return false
    const tr = state.tr
    if (!state.selection.empty) tr.deleteSelection()
    const splitPos = tr.selection.from
    if (!canSplit(tr.doc, splitPos, 1, [{ type: paraType }])) return true
    tr.split(splitPos, 1, [{ type: paraType }])
    const nextPos = tr.mapping.map(splitPos, 1)
    tr.setSelection(TextSelection.near(tr.doc.resolve(nextPos)))
    if (dispatch) dispatch(tr.scrollIntoView())
    return true
  })
}

function handleHeadingStartEnter(schema: Schema): Command {
  const headingType = schema.nodes[HEADING_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!headingType || !paraType) return () => false
  return withHistoryBoundary((state, dispatch) => {
    const { $from, empty } = state.selection
    if (
      !empty ||
      $from.parent.type !== headingType ||
      $from.parentOffset !== 0 ||
      inHeadingSection($from)
    ) {
      return false
    }
    const tr = state.tr
    if (!canSplit(tr.doc, $from.pos, 1, [{ type: paraType }])) return true
    tr.split($from.pos, 1, [{ type: paraType }])
    const nextPos = tr.mapping.map($from.pos, 1)
    tr.setSelection(TextSelection.near(tr.doc.resolve(nextPos)))
    if (dispatch) dispatch(tr.scrollIntoView())
    return true
  })
}

function handleParagraphAfterHeadingBackspace(schema: Schema): Command {
  const headingType = schema.nodes[HEADING_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!headingType || !paraType) return () => false
  return withHistoryBoundary((state, dispatch) => {
    const { $from, empty } = state.selection
    if (
      !empty ||
      $from.parent.type !== paraType ||
      $from.parentOffset !== 0 ||
      $from.depth < 1
    ) {
      return false
    }
    const beforeIndex = $from.index($from.depth - 1)
    if (beforeIndex <= 0) return false
    const prev = $from.node($from.depth - 1).child(beforeIndex - 1)
    if (prev.type !== headingType) return false
    const brk = firstBreakOffsetInNode($from.parent)
    if (brk === null) return false
    if (dispatch) {
      const paraStart = $from.start()
      const headingEnd = $from.before() - 1
      const firstLine = $from.parent.content.cut(0, brk.before)
      const tr = state.tr
        .delete(paraStart, paraStart + brk.after)
        .setMeta('uiEvent', 'delete')
      if (firstLine.size > 0) tr.insert(headingEnd, firstLine)
      tr.setSelection(TextSelection.create(tr.doc, headingEnd))
      dispatch(tr.scrollIntoView())
    }
    return true
  })
}

export function createEditorKeymapPlugins(
  schema: Schema,
  options: { undoRedo?: boolean; listKeymap?: boolean } = {},
): Plugin[] {
  const itemType = schema.nodes[LIST_ITEM_NODE]
  const bindings: Record<string, Command> = {
    ArrowLeft: exitInlineCodeMark('left'),
    ArrowRight: exitInlineCodeMark('right'),
    'Mod-a': handleCodeBlockSelectAll(schema),
    'Mod-A': handleCodeBlockSelectAll(schema),
    'Mod-b': toggleMarkCommand(BOLD_MARK),
    'Mod-B': toggleMarkCommand(BOLD_MARK),
    'Mod-i': toggleMarkCommand(ITALIC_MARK),
    'Mod-I': toggleMarkCommand(ITALIC_MARK),
    'Mod-u': toggleMarkCommand(UNDERLINE_MARK),
    'Mod-U': toggleMarkCommand(UNDERLINE_MARK),
    'Mod-Shift-s': toggleMarkCommand(STRIKE_MARK),
    'Mod-Shift-S': toggleMarkCommand(STRIKE_MARK),
    'Mod-e': toggleMarkCommand(CODE_MARK),
    'Mod-Shift-8': toggleListCommand(BULLET_LIST_NODE),
    'Mod-Shift-7': toggleListCommand(ORDERED_LIST_NODE),
    'Mod-Shift-b': toggleBlockquoteCommand(),
    'Mod-Alt-c': toggleCodeBlockCommand(),
    'Shift-Enter': chainCommands(
      handleHeadingShiftEnter(schema),
      exitCode,
      setHardBreakCommand(),
    ),
    'Mod-Enter': chainCommands(
      handleHeadingShiftEnter(schema),
      exitCode,
      setHardBreakCommand(),
    ),
    Enter: chainCommands(
      handleCodeBlockFenceEnter(schema),
      handleCodeBlockEnter(schema),
      handleHeadingStartEnter(schema),
      itemType ? withHistoryBoundary(splitListItem(itemType)) : () => false,
      handleEmptyListItemEnter(schema),
    ),
    Backspace: chainCommands(
      deleteAcrossInlineCodeBoundary('backward'),
      handleCodeBlockBackspace(schema),
      handleHeadingBackspace(schema),
      handleParagraphAfterHeadingBackspace(schema),
      options.listKeymap !== false ? handleListBackspace(schema) : () => false,
    ),
    Delete: deleteAcrossInlineCodeBoundary('forward'),
  }

  if (itemType) {
    bindings.Tab = sinkListItem(itemType)
    bindings['Shift-Tab'] = liftListItem(itemType)
  }

  for (const level of OFFERED_HEADING_LEVELS) {
    bindings[`Mod-Alt-${level}`] = toggleHeadingCommand(level)
  }

  const plugins: Plugin[] = []
  if (options.undoRedo) {
    plugins.push(history())
    plugins.push(
      keymap({
        'Mod-z': undo,
        'Mod-y': redo,
        'Shift-Mod-z': redo,
      }),
    )
  }
  plugins.push(keymap(bindings))
  plugins.push(keymap(baseKeymap))
  const codeMarkType = schema.marks[CODE_MARK]
  if (codeMarkType) {
    const separator = (side: string) => () => {
      const img = document.createElement('img')
      img.className = 'ProseMirror-separator'
      img.alt = ''
      img.setAttribute('data-inline-code-boundary', side)
      return img
    }
    plugins.push(
      new Plugin({
        props: {
          decorations(state) {
            const { selection } = state
            if (!(selection instanceof TextSelection) || !selection.empty) {
              return null
            }
            const { $from } = selection
            if (!$from.parent.isTextblock || $from.parent.type.spec.code) {
              return null
            }
            const boundary = inlineCodeBoundary(state)
            if (boundary === 'outside-right') {
              return DecorationSet.create(state.doc, [
                Decoration.widget(selection.from, separator('right'), {
                  side: -1,
                  marks: [],
                  raw: true,
                  key: 'inline-code-outside-right',
                }),
              ])
            }
            if (boundary === 'outside-left') {
              return DecorationSet.create(state.doc, [
                Decoration.widget(selection.from, separator('left'), {
                  side: 1,
                  marks: [],
                  raw: true,
                  key: 'inline-code-outside-left',
                }),
              ])
            }
            if (isMarkActive(state, codeMarkType)) {
              const decos: Decoration[] = []
              if (boundary === 'inside-left' && $from.parentOffset > 0) {
                decos.push(
                  Decoration.widget(selection.from, separator('inside-left'), {
                    side: -1,
                    marks: [codeMarkType.create()],
                    raw: true,
                    key: 'inline-code-inside-left',
                  }),
                )
              } else if (
                boundary === 'inside-right' &&
                $from.nodeAfter !== null
              ) {
                decos.push(
                  Decoration.widget(selection.from, separator('inside-right'), {
                    side: 1,
                    marks: [codeMarkType.create()],
                    raw: true,
                    key: 'inline-code-inside-right',
                  }),
                )
              }
              const range = getMarkRange($from, codeMarkType)
              if (range && range.from < range.to) {
                decos.push(
                  Decoration.inline(range.from, range.to, {
                    class: 'code-mark-active',
                  }),
                )
              }
              if (decos.length > 0) {
                return DecorationSet.create(state.doc, decos)
              }
            }
            return null
          },
        },
        view(view) {
          const sync = () => {
            const { selection } = view.state
            const active =
              selection instanceof TextSelection &&
              selection.empty &&
              isMarkActive(view.state, codeMarkType)
            view.dom.toggleAttribute('data-inline-code-active', active)
            syncInlineCodeDomCaret(view)
          }
          sync()
          return {
            update: sync,
            destroy() {
              view.dom.removeAttribute('data-inline-code-active')
            },
          }
        },
      }),
    )
  }
  return plugins
}
