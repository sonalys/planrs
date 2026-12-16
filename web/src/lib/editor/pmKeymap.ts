import { baseKeymap, chainCommands, exitCode } from '@tiptap/pm/commands'
import { history, redo, undo } from '@tiptap/pm/history'
import { keymap } from '@tiptap/pm/keymap'
import type { Schema } from '@tiptap/pm/model'
import {
  liftListItem,
  sinkListItem,
  splitListItem,
} from '@tiptap/pm/schema-list'
import {
  type Command,
  type Plugin,
  TextSelection,
} from '@tiptap/pm/state'
import { OFFERED_HEADING_LEVELS } from './formatConstraints'
import {
  setHardBreakCommand,
  toggleBlockquoteCommand,
  toggleCodeBlockCommand,
  toggleHeadingCommand,
  toggleListCommand,
  toggleMarkCommand,
} from './pmCommands'
import {
  BOLD_MARK,
  BULLET_LIST_NODE,
  CODE_BLOCK_NODE,
  CODE_MARK,
  ITALIC_MARK,
  LIST_ITEM_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  STRIKE_MARK,
  UNDERLINE_MARK,
} from './storedNames'

function isListWrapper(name: string): boolean {
  return name === BULLET_LIST_NODE || name === ORDERED_LIST_NODE
}

function handleListBackspace(schema: Schema): Command {
  const itemType = schema.nodes[LIST_ITEM_NODE]
  if (!itemType) return () => false
  return (state, dispatch) => {
    const { $from, empty } = state.selection
    if (!empty || $from.parentOffset !== 0) return false
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      if ($from.node(depth).type === itemType) {
        if ($from.index(depth) === 0) {
          return liftListItem(itemType)(state, dispatch)
        }
        return false
      }
    }
    const beforeIndex = $from.index($from.depth - 1)
    if (beforeIndex > 0) {
      const parent = $from.node($from.depth - 1)
      const prev = parent.child(beforeIndex - 1)
      if (isListWrapper(prev.type.name) && $from.parent.content.size === 0) {
        if (dispatch) {
          const listEnd = $from.before($from.depth) - 1
          const tr = state.tr.delete($from.before($from.depth), $from.after($from.depth))
          tr.setSelection(TextSelection.near(tr.doc.resolve(listEnd), -1))
          dispatch(tr.scrollIntoView())
        }
        return true
      }
    }
    return false
  }
}

function handleCodeBlockEnter(schema: Schema): Command {
  const codeBlockType = schema.nodes[CODE_BLOCK_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!codeBlockType || !paraType) return () => false
  return (state, dispatch) => {
    const { $from, empty } = state.selection
    if (!empty || $from.parent.type !== codeBlockType) return false
    const atEnd = $from.parentOffset === $from.parent.content.size
    const endsWithDoubleNewline = $from.parent.textContent.endsWith('\n\n')
    if (atEnd && endsWithDoubleNewline) {
      if (dispatch) {
        const tr = state.tr
        const end = $from.after()
        tr.delete($from.pos - 2, $from.pos)
        const insertAt = tr.mapping.map(end)
        tr.insert(insertAt, paraType.create())
        tr.setSelection(TextSelection.near(tr.doc.resolve(insertAt + 1)))
        dispatch(tr.scrollIntoView())
      }
      return true
    }
    if (dispatch) {
      dispatch(state.tr.insertText('\n').scrollIntoView())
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

export function createEditorKeymapPlugins(
  schema: Schema,
  options: { undoRedo?: boolean; listKeymap?: boolean } = {},
): Plugin[] {
  const itemType = schema.nodes[LIST_ITEM_NODE]
  const bindings: Record<string, Command> = {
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
    'Shift-Enter': chainCommands(exitCode, setHardBreakCommand()),
    'Mod-Enter': chainCommands(exitCode, setHardBreakCommand()),
    Enter: chainCommands(
      handleCodeBlockEnter(schema),
      itemType ? splitListItem(itemType) : () => false,
    ),
    Backspace: chainCommands(
      handleCodeBlockBackspace(schema),
      options.listKeymap !== false ? handleListBackspace(schema) : () => false,
    ),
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
  return plugins
}
