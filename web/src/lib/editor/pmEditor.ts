import { splitBlock } from '@tiptap/pm/commands'
import { redo as pmRedo, undo as pmUndo } from '@tiptap/pm/history'
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model'
import {
  type Command,
  EditorState,
  NodeSelection,
  type Plugin,
  type PluginKey,
  Selection,
  type Transaction,
} from '@tiptap/pm/state'
import {
  type DirectEditorProps,
  type EditorProps,
  EditorView,
  type NodeViewConstructor,
} from '@tiptap/pm/view'
import {
  applyLiftListItem,
  applySelectAll,
  applySetSelection,
  applySinkListItem,
  exitCodeBlockCommand,
  getActiveAttributes,
  isMarkActive,
  isNodeActive,
  MARK_TOGGLE_COMMANDS,
  parseContentToDoc,
  parseContentToSlice,
  setCodeBlockCommand,
  setColorCommand,
  setHardBreakCommand,
  setHeadingCommand,
  setHorizontalRuleCommand,
  setLinkCommand,
  setMarkCommand,
  setParagraphCommand,
  setTextAlignCommand,
  toggleBlockquoteCommand,
  toggleCodeBlockCommand,
  toggleHeadingCommand,
  toggleListCommand,
  unsetColorCommand,
  unsetLinkCommand,
  unsetMarkCommand,
} from './pmCommands'
import { serializeDocHtml } from './pmSchema'
import type { JSONContent } from './pmTypes'
import {
  BULLET_LIST_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
} from './storedNames'
import type { TextAlignChoice } from './textAlign'
import {
  stepBridgeHistory,
  yrsEditorSyncPluginKey,
} from './yrsEditorBinding'

export type PmEditorMountTarget = HTMLElement | { mount: HTMLElement }

export interface PmEditorOptions {
  element?: PmEditorMountTarget | null
  schema: Schema
  content?: string | JSONContent | ProseMirrorNode | null
  plugins?: readonly Plugin[]
  nodeViews?: Record<string, NodeViewConstructor>
  editable?: boolean
  editorProps?: EditorProps
  onCreate?: (props: { editor: PmEditor }) => void
  onUpdate?: (props: { editor: PmEditor; transaction: Transaction }) => void
  onSelectionUpdate?: (props: {
    editor: PmEditor
    transaction: Transaction
  }) => void
  onTransaction?: (props: {
    editor: PmEditor
    transaction: Transaction
  }) => void
  onFocus?: (props: { editor: PmEditor; event: FocusEvent }) => void
  onBlur?: (props: { editor: PmEditor; event: FocusEvent }) => void
  onDestroy?: () => void
}

type FocusPosition = 'start' | 'end' | 'all' | number | boolean | null

interface EventPayloads {
  focus: { editor: PmEditor; event: FocusEvent }
  blur: { editor: PmEditor; event: FocusEvent }
  transaction: { editor: PmEditor; transaction: Transaction }
  update: { editor: PmEditor; transaction: Transaction }
  selectionUpdate: { editor: PmEditor; transaction: Transaction }
}

type EventName = keyof EventPayloads

interface ChainBuilder {
  focus(position?: FocusPosition): ChainBuilder
  blur(): ChainBuilder
  setMeta(key: string | PluginKey, value: unknown): ChainBuilder
  setTextSelection(position: number | { from: number; to: number }): ChainBuilder
  setNodeSelection(pos: number): ChainBuilder
  selectAll(): ChainBuilder
  deleteRange(range: { from: number; to: number }): ChainBuilder
  insertContent(
    content: string | JSONContent | readonly JSONContent[],
  ): ChainBuilder
  setContent(
    content: string | JSONContent | ProseMirrorNode,
    options?: { emitUpdate?: boolean },
  ): ChainBuilder
  clearContent(emitUpdate?: boolean): ChainBuilder
  toggleBold(): ChainBuilder
  setBold(): ChainBuilder
  toggleItalic(): ChainBuilder
  toggleUnderline(): ChainBuilder
  toggleStrike(): ChainBuilder
  toggleCode(): ChainBuilder
  setMark(name: string, attrs?: Record<string, unknown>): ChainBuilder
  unsetMark(name: string): ChainBuilder
  setColor(color: string): ChainBuilder
  unsetColor(): ChainBuilder
  setTextAlign(align: TextAlignChoice): ChainBuilder
  setLink(attrs: { href: string; title?: string | null }): ChainBuilder
  unsetLink(): ChainBuilder
  setParagraph(): ChainBuilder
  setHeading(attrs: { level: number }): ChainBuilder
  toggleHeading(attrs: { level: number }): ChainBuilder
  toggleBulletList(): ChainBuilder
  toggleOrderedList(): ChainBuilder
  toggleBlockquote(): ChainBuilder
  setCodeBlock(attrs?: { language?: string | null }): ChainBuilder
  toggleCodeBlock(attrs?: { language?: string | null }): ChainBuilder
  exitCodeBlock(): ChainBuilder
  setHorizontalRule(): ChainBuilder
  setHardBreak(): ChainBuilder
  splitBlock(): ChainBuilder
  sinkListItem(): ChainBuilder
  liftListItem(): ChainBuilder
  undo(): ChainBuilder
  redo(): ChainBuilder
  keyboardShortcut(shortcut: string): ChainBuilder
  command(
    fn: (props: {
      state: EditorState
      tr: Transaction
      dispatch: ((tr: Transaction) => void) | undefined
    }) => boolean,
  ): ChainBuilder
  run(): boolean
}

export interface PmEditorCommands {
  focus(position?: FocusPosition): boolean
  blur(): boolean
  setTextSelection(position: number | { from: number; to: number }): boolean
  setNodeSelection(pos: number): boolean
  selectAll(): boolean
  deleteRange(range: { from: number; to: number }): boolean
  insertContent(
    content: string | JSONContent | readonly JSONContent[],
  ): boolean
  setContent(
    content: string | JSONContent | ProseMirrorNode,
    options?: { emitUpdate?: boolean },
  ): boolean
  clearContent(emitUpdate?: boolean): boolean
  toggleBold(): boolean
  setBold(): boolean
  toggleItalic(): boolean
  toggleUnderline(): boolean
  toggleStrike(): boolean
  toggleCode(): boolean
  setMark(name: string, attrs?: Record<string, unknown>): boolean
  unsetMark(name: string): boolean
  setColor(color: string): boolean
  unsetColor(): boolean
  setTextAlign(align: TextAlignChoice): boolean
  setLink(attrs: { href: string; title?: string | null }): boolean
  unsetLink(): boolean
  setParagraph(): boolean
  setHeading(attrs: { level: number }): boolean
  toggleHeading(attrs: { level: number }): boolean
  toggleBulletList(): boolean
  toggleOrderedList(): boolean
  toggleBlockquote(): boolean
  setCodeBlock(attrs?: { language?: string | null }): boolean
  toggleCodeBlock(attrs?: { language?: string | null }): boolean
  exitCodeBlock(): boolean
  setHorizontalRule(): boolean
  setHardBreak(): boolean
  splitBlock(): boolean
  sinkListItem(): boolean
  liftListItem(): boolean
  undo(): boolean
  redo(): boolean
  keyboardShortcut(shortcut: string): boolean
}

function syntheticKeyEvent(shortcut: string): KeyboardEvent {
  const parts = shortcut.split('-')
  const rawKey = parts.pop() ?? ''
  const mods = new Set(parts.map((part) => part.toLowerCase()))
  const key = rawKey === 'Space' ? ' ' : rawKey
  return new KeyboardEvent('keydown', {
    key,
    ctrlKey: mods.has('ctrl') || mods.has('mod'),
    metaKey: mods.has('meta') || mods.has('cmd'),
    shiftKey: mods.has('shift'),
    altKey: mods.has('alt'),
    bubbles: true,
    cancelable: true,
  })
}

const PM_STYLE_ATTR = 'data-pm-style'
const PM_BASE_CSS = [
  '.ProseMirror { position: relative; word-wrap: break-word; white-space: pre-wrap; white-space: break-spaces; -webkit-font-variant-ligatures: none; font-variant-ligatures: none; font-feature-settings: "liga" 0; }',
  '.ProseMirror pre { white-space: pre-wrap; }',
  '.ProseMirror li { position: relative; }',
  '.ProseMirror [contenteditable="false"] { white-space: normal; }',
  '.ProseMirror [contenteditable="false"] [contenteditable="true"] { white-space: pre-wrap; }',
  '.ProseMirror-hideselection *::selection { background: transparent; }',
  '.ProseMirror-hideselection *::-moz-selection { background: transparent; }',
  '.ProseMirror-hideselection { caret-color: transparent; }',
  '.ProseMirror [draggable][contenteditable="false"] { user-select: text; }',
  '.ProseMirror-selectednode { outline: 2px solid #8cf; }',
  'li.ProseMirror-selectednode { outline: none; }',
  'li.ProseMirror-selectednode:after { content: ""; position: absolute; left: -32px; right: -2px; top: -2px; bottom: -2px; border: 2px solid #8cf; pointer-events: none; }',
  'img.ProseMirror-separator { display: inline !important; border: none !important; margin: 0 !important; }',
].join('\n')

function ensureProseMirrorStyle(ownerDocument: Document | null | undefined): void {
  const doc = ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (!doc?.head) return
  if (doc.head.querySelector(`style[${PM_STYLE_ATTR}]`)) return
  const style = doc.createElement('style')
  style.setAttribute(PM_STYLE_ATTR, '')
  style.textContent = PM_BASE_CSS
  doc.head.appendChild(style)
}

export class PmEditor {
  private viewRef!: EditorView
  readonly schema: Schema
  private editableFlag: boolean
  private destroyed = false
  private focused = false
  private suppressUpdate = false
  private readonly mountElement: HTMLElement | null
  private hideSelectionCleanup: (() => void) | null = null
  private readonly listeners = new Map<
    EventName,
    Set<(payload: never) => void>
  >()
  private readonly options: PmEditorOptions
  readonly commands: PmEditorCommands

  constructor(options: PmEditorOptions) {
    this.options = options
    this.schema = options.schema
    this.editableFlag = options.editable ?? true

    const doc =
      options.content !== undefined && options.content !== null
        ? parseContentToDoc(options.schema, options.content)
        : (options.schema.topNodeType.createAndFill() as ProseMirrorNode)

    const state = EditorState.create({
      doc,
      schema: options.schema,
      plugins: [...(options.plugins ?? [])],
    })

    const baseProps = options.editorProps ?? {}
    const existingDomEvents = baseProps.handleDOMEvents ?? {}
    const userFocus = existingDomEvents.focus
    const userBlur = existingDomEvents.blur

    const mountTarget: PmEditorMountTarget =
      options.element ?? document.createElement('div')
    this.mountElement =
      mountTarget instanceof HTMLElement ? mountTarget : null
    ensureProseMirrorStyle(
      this.mountElement?.ownerDocument ??
        ('mount' in mountTarget ? mountTarget.mount.ownerDocument : undefined),
    )
    this.commands = this.buildCommands()

    const self = this
    const viewProps: DirectEditorProps = {
      ...baseProps,
      state,
      nodeViews: options.nodeViews,
      editable: () => this.editableFlag,
      dispatchTransaction(this: EditorView, transaction: Transaction) {
        if (!self.viewRef) self.viewRef = this
        if (self.destroyed) return
        const prevSelection = self.viewRef.state.selection
        const nextState = self.viewRef.state.apply(transaction)
        self.viewRef.updateState(nextState)
        self.syncHideSelectionClass()
        self.options.onTransaction?.({ editor: self, transaction })
        self.emit('transaction', { editor: self, transaction })
        if (!prevSelection.eq(nextState.selection)) {
          self.options.onSelectionUpdate?.({ editor: self, transaction })
          self.emit('selectionUpdate', { editor: self, transaction })
        }
        if (transaction.docChanged && !self.suppressUpdate) {
          self.options.onUpdate?.({ editor: self, transaction })
          self.emit('update', { editor: self, transaction })
        }
      },
      handleDOMEvents: {
        ...existingDomEvents,
        focus: (view, event) => {
          this.focused = true
          this.syncHideSelectionClass()
          const handled = userFocus?.(view, event) ?? false
          this.options.onFocus?.({ editor: this, event })
          this.emit('focus', { editor: this, event })
          return handled
        },
        blur: (view, event) => {
          this.focused = false
          view.dom.classList.remove('ProseMirror-hideselection')
          const handled = userBlur?.(view, event) ?? false
          this.options.onBlur?.({ editor: this, event })
          this.emit('blur', { editor: this, event })
          return handled
        },
      },
    }

    this.viewRef = new EditorView(mountTarget, viewProps)
    const ownerDoc = this.viewRef.dom.ownerDocument
    const onSelectionChange = (): void => {
      this.syncHideSelectionClass()
    }
    ownerDoc.addEventListener('selectionchange', onSelectionChange)
    this.hideSelectionCleanup = () => {
      ownerDoc.removeEventListener('selectionchange', onSelectionChange)
    }
    ;(this.viewRef.dom as HTMLElement & { editor?: PmEditor }).editor = this
    if (this.mountElement) {
      ;(this.mountElement as HTMLElement & { editor?: PmEditor }).editor = this
    }
    this.options.onCreate?.({ editor: this })
  }

  get view(): EditorView {
    return this.viewRef
  }

  get state(): EditorState {
    return this.view.state
  }

  get isDestroyed(): boolean {
    return this.destroyed
  }

  get isEditable(): boolean {
    return this.editableFlag
  }

  get isFocused(): boolean {
    if (this.destroyed) return false
    return (
      this.focused ||
      this.view.hasFocus() ||
      document.activeElement === this.view.dom
    )
  }

  on<K extends EventName>(
    event: K,
    listener: (payload: EventPayloads[K]) => void,
  ): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener as (payload: never) => void)
    return () => {
      set?.delete(listener as (payload: never) => void)
    }
  }

  private emit<K extends EventName>(event: K, payload: EventPayloads[K]): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const listener of [...set]) {
      ;(listener as (p: EventPayloads[K]) => void)(payload)
    }
  }

  setEditable(editable: boolean, emitUpdate = true): void {
    if (this.destroyed) return
    this.editableFlag = editable
    this.view.setProps({ editable: () => this.editableFlag })
    if (emitUpdate) {
      this.view.dispatch(this.view.state.tr)
    }
  }

  registerPlugin(plugin: Plugin): void {
    if (this.destroyed) return
    const next = this.view.state.reconfigure({
      plugins: [...this.view.state.plugins, plugin],
    })
    this.view.updateState(next)
  }

  unregisterPlugin(key: string | PluginKey): void {
    if (this.destroyed) return
    const targetKey =
      typeof key === 'string'
        ? null
        : (key as unknown as { key?: string }).key
    const prefix = typeof key === 'string' ? `${key}$` : null
    const plugins = this.view.state.plugins.filter((plugin) => {
      const pluginKey = (plugin as unknown as { key?: string }).key
      if (prefix !== null) {
        return (
          pluginKey !== key &&
          !(typeof pluginKey === 'string' && pluginKey.startsWith(prefix))
        )
      }
      return pluginKey !== targetKey
    })
    const next = this.view.state.reconfigure({ plugins })
    this.view.updateState(next)
  }

  getHTML(): string {
    return serializeDocHtml(this.view.state.doc)
  }

  getJSON(): JSONContent {
    return this.view.state.doc.toJSON() as JSONContent
  }

  getText(options?: { blockSeparator?: string }): string {
    const sep = options?.blockSeparator ?? '\n\n'
    return this.view.state.doc.textBetween(
      0,
      this.view.state.doc.content.size,
      sep,
    )
  }

  isActive(
    nameOrAttrs: string | Record<string, unknown>,
    attrs?: Record<string, unknown>,
  ): boolean {
    if (typeof nameOrAttrs !== 'string') return false
    const markType = this.schema.marks[nameOrAttrs]
    if (markType) return isMarkActive(this.view.state, markType, attrs)
    const nodeType = this.schema.nodes[nameOrAttrs]
    if (nodeType) return isNodeActive(this.view.state, nodeType, attrs)
    return false
  }

  getAttributes(name: string): Record<string, unknown> {
    return getActiveAttributes(this.view.state, name)
  }

  can(): { undo(): boolean; redo(): boolean } {
    const syncState = yrsEditorSyncPluginKey.getState(this.view.state)
    if (syncState) {
      return {
        undo: () => syncState.bridge.canUndo(),
        redo: () => syncState.bridge.canRedo(),
      }
    }
    return {
      undo: () => pmUndo(this.view.state),
      redo: () => pmRedo(this.view.state),
    }
  }

  private runPmCommand(command: Command): boolean {
    if (this.destroyed) return false
    return command(
      this.view.state,
      (tr) => this.view.dispatch(tr),
      this.view,
    )
  }

  private runHistoryStep(direction: 'undo' | 'redo'): boolean {
    if (this.destroyed) return false
    if (yrsEditorSyncPluginKey.getState(this.view.state)) {
      return stepBridgeHistory(
        this.view.state,
        this.view.state.tr,
        (tr) => this.view.dispatch(tr),
        direction,
      )
    }
    const cmd = direction === 'undo' ? pmUndo : pmRedo
    return cmd(this.view.state, (tr) => this.view.dispatch(tr))
  }

  private applyFocus(position?: FocusPosition): boolean {
    if (this.destroyed || position === false) return false
    this.view.focus()
    if (position === 'start') {
      this.view.dispatch(
        this.view.state.tr.setSelection(Selection.atStart(this.view.state.doc)),
      )
    } else if (position === 'end') {
      this.view.dispatch(
        this.view.state.tr.setSelection(Selection.atEnd(this.view.state.doc)),
      )
    } else if (position === 'all') {
      const tr = this.view.state.tr
      applySelectAll(tr)
      this.view.dispatch(tr)
    } else if (typeof position === 'number') {
      const tr = this.view.state.tr
      applySetSelection(tr, position)
      this.view.dispatch(tr)
    }
    return true
  }

  private triggerShortcut(shortcut: string): boolean {
    if (this.destroyed) return false
    const event = syntheticKeyEvent(shortcut)
    return Boolean(
      this.view.someProp('handleKeyDown', (handler) =>
        handler(this.view, event),
      ),
    )
  }

  chain(): ChainBuilder {
    const steps: Array<(meta: Array<[string | PluginKey, unknown]>) => boolean> =
      []
    const metas: Array<[string | PluginKey, unknown]> = []

    const applyMetas = (tr: Transaction): Transaction => {
      for (const [k, v] of metas) tr.setMeta(k, v)
      return tr
    }

    const pushCommand = (command: Command): ChainBuilder => {
      steps.push(() => {
        if (this.destroyed) return false
        return command(
          this.view.state,
          (tr) => this.view.dispatch(applyMetas(tr)),
          this.view,
        )
      })
      return builder
    }

    const builder: ChainBuilder = {
      focus: (position) => {
        steps.push(() => this.applyFocus(position))
        return builder
      },
      blur: () => {
        steps.push(() => {
          if (this.destroyed) return false
          ;(this.view.dom as HTMLElement).blur()
          return true
        })
        return builder
      },
      setMeta: (key, value) => {
        metas.push([key, value])
        return builder
      },
      setTextSelection: (position) => {
        steps.push(() => {
          if (this.destroyed) return false
          const tr = applyMetas(this.view.state.tr)
          applySetSelection(tr, position)
          this.view.dispatch(tr)
          return true
        })
        return builder
      },
      setNodeSelection: (pos) => {
        steps.push(() => {
          if (this.destroyed) return false
          const tr = applyMetas(this.view.state.tr)
          tr.setSelection(NodeSelection.create(tr.doc, pos))
          this.view.dispatch(tr)
          return true
        })
        return builder
      },
      selectAll: () => {
        steps.push(() => {
          if (this.destroyed) return false
          const tr = applyMetas(this.view.state.tr)
          applySelectAll(tr)
          this.view.dispatch(tr)
          return true
        })
        return builder
      },
      deleteRange: (range) => {
        steps.push(() => {
          if (this.destroyed) return false
          const tr = applyMetas(this.view.state.tr)
          tr.delete(range.from, range.to)
          this.view.dispatch(tr)
          return true
        })
        return builder
      },
      insertContent: (content) => {
        steps.push(() => {
          if (this.destroyed) return false
          const slice = parseContentToSlice(this.schema, content)
          const tr = applyMetas(this.view.state.tr)
          tr.replaceSelection(slice)
          this.view.dispatch(tr.scrollIntoView())
          return true
        })
        return builder
      },
      setContent: (content, options) => {
        steps.push(() => {
          if (this.destroyed) return false
          const nextDoc = parseContentToDoc(this.schema, content)
          const prevSuppress = this.suppressUpdate
          if (options?.emitUpdate === false) this.suppressUpdate = true
          try {
            const tr = applyMetas(this.view.state.tr)
            tr.replaceWith(0, tr.doc.content.size, nextDoc.content)
            this.view.dispatch(tr)
          } finally {
            this.suppressUpdate = prevSuppress
          }
          return true
        })
        return builder
      },
      clearContent: (emitUpdate = false) => {
        steps.push(() => {
          if (this.destroyed) return false
          const pType = this.schema.nodes[PARAGRAPH_NODE]
          const empty = this.schema.topNodeType.createAndFill(
            null,
            pType ? pType.create() : undefined,
          ) as ProseMirrorNode
          const prevSuppress = this.suppressUpdate
          if (!emitUpdate) this.suppressUpdate = true
          try {
            const tr = applyMetas(this.view.state.tr)
            tr.replaceWith(0, tr.doc.content.size, empty.content)
            this.view.dispatch(tr)
          } finally {
            this.suppressUpdate = prevSuppress
          }
          return true
        })
        return builder
      },
      toggleBold: () => pushCommand(MARK_TOGGLE_COMMANDS.toggleBold()),
      setBold: () => pushCommand(MARK_TOGGLE_COMMANDS.setBold()),
      toggleItalic: () => pushCommand(MARK_TOGGLE_COMMANDS.toggleItalic()),
      toggleUnderline: () => pushCommand(MARK_TOGGLE_COMMANDS.toggleUnderline()),
      toggleStrike: () => pushCommand(MARK_TOGGLE_COMMANDS.toggleStrike()),
      toggleCode: () => pushCommand(MARK_TOGGLE_COMMANDS.toggleCode()),
      setMark: (name, attrs) => pushCommand(setMarkCommand(name, attrs)),
      unsetMark: (name) => pushCommand(unsetMarkCommand(name)),
      setColor: (color) => pushCommand(setColorCommand(color)),
      unsetColor: () => pushCommand(unsetColorCommand()),
      setTextAlign: (align) => pushCommand(setTextAlignCommand(align)),
      setLink: (attrs) => pushCommand(setLinkCommand(attrs)),
      unsetLink: () => pushCommand(unsetLinkCommand()),
      setParagraph: () => pushCommand(setParagraphCommand()),
      setHeading: (attrs) => pushCommand(setHeadingCommand(attrs.level)),
      toggleHeading: (attrs) => pushCommand(toggleHeadingCommand(attrs.level)),
      toggleBulletList: () => pushCommand(toggleListCommand(BULLET_LIST_NODE)),
      toggleOrderedList: () =>
        pushCommand(toggleListCommand(ORDERED_LIST_NODE)),
      toggleBlockquote: () => pushCommand(toggleBlockquoteCommand()),
      setCodeBlock: (attrs) => pushCommand(setCodeBlockCommand(attrs?.language)),
      toggleCodeBlock: (attrs) =>
        pushCommand(toggleCodeBlockCommand(attrs?.language)),
      exitCodeBlock: () => pushCommand(exitCodeBlockCommand()),
      setHorizontalRule: () => pushCommand(setHorizontalRuleCommand()),
      setHardBreak: () => pushCommand(setHardBreakCommand()),
      splitBlock: () => pushCommand(splitBlock),
      sinkListItem: () => pushCommand(applySinkListItem()),
      liftListItem: () => pushCommand(applyLiftListItem()),
      undo: () => {
        steps.push(() => this.runHistoryStep('undo'))
        return builder
      },
      redo: () => {
        steps.push(() => this.runHistoryStep('redo'))
        return builder
      },
      keyboardShortcut: (shortcut) => {
        steps.push(() => this.triggerShortcut(shortcut))
        return builder
      },
      command: (fn) => {
        steps.push(() => {
          if (this.destroyed) return false
          const tr = applyMetas(this.view.state.tr)
          let dispatched = false
          const ok = fn({
            state: this.view.state,
            tr,
            dispatch: (next) => {
              dispatched = true
              this.view.dispatch(next)
            },
          })
          if (ok && !dispatched && tr.docChanged) {
            this.view.dispatch(tr)
          }
          return ok
        })
        return builder
      },
      run: () => {
        let ok = true
        for (const step of steps) {
          if (!step(metas)) ok = false
        }
        return ok
      },
    }

    return builder
  }

  private buildCommands(): PmEditorCommands {
    return {
      focus: (position) => this.applyFocus(position),
      blur: () => {
        if (this.destroyed) return false
        ;(this.view.dom as HTMLElement).blur()
        return true
      },
      setTextSelection: (position) =>
        this.chain().setTextSelection(position).run(),
      setNodeSelection: (pos) => this.chain().setNodeSelection(pos).run(),
      selectAll: () => this.chain().selectAll().run(),
      deleteRange: (range) => this.chain().deleteRange(range).run(),
      insertContent: (content) => this.chain().insertContent(content).run(),
      setContent: (content, options) =>
        this.chain().setContent(content, options).run(),
      clearContent: (emitUpdate) => this.chain().clearContent(emitUpdate).run(),
      toggleBold: () => this.runPmCommand(MARK_TOGGLE_COMMANDS.toggleBold()),
      setBold: () => this.runPmCommand(MARK_TOGGLE_COMMANDS.setBold()),
      toggleItalic: () =>
        this.runPmCommand(MARK_TOGGLE_COMMANDS.toggleItalic()),
      toggleUnderline: () =>
        this.runPmCommand(MARK_TOGGLE_COMMANDS.toggleUnderline()),
      toggleStrike: () =>
        this.runPmCommand(MARK_TOGGLE_COMMANDS.toggleStrike()),
      toggleCode: () => this.runPmCommand(MARK_TOGGLE_COMMANDS.toggleCode()),
      setMark: (name, attrs) =>
        this.runPmCommand(setMarkCommand(name, attrs)),
      unsetMark: (name) => this.runPmCommand(unsetMarkCommand(name)),
      setColor: (color) => this.runPmCommand(setColorCommand(color)),
      unsetColor: () => this.runPmCommand(unsetColorCommand()),
      setTextAlign: (align) => this.runPmCommand(setTextAlignCommand(align)),
      setLink: (attrs) => this.runPmCommand(setLinkCommand(attrs)),
      unsetLink: () => this.runPmCommand(unsetLinkCommand()),
      setParagraph: () => this.runPmCommand(setParagraphCommand()),
      setHeading: (attrs) => this.runPmCommand(setHeadingCommand(attrs.level)),
      toggleHeading: (attrs) =>
        this.runPmCommand(toggleHeadingCommand(attrs.level)),
      toggleBulletList: () =>
        this.runPmCommand(toggleListCommand(BULLET_LIST_NODE)),
      toggleOrderedList: () =>
        this.runPmCommand(toggleListCommand(ORDERED_LIST_NODE)),
      toggleBlockquote: () => this.runPmCommand(toggleBlockquoteCommand()),
      setCodeBlock: (attrs) =>
        this.runPmCommand(setCodeBlockCommand(attrs?.language)),
      toggleCodeBlock: (attrs) =>
        this.runPmCommand(toggleCodeBlockCommand(attrs?.language)),
      exitCodeBlock: () => this.runPmCommand(exitCodeBlockCommand()),
      setHorizontalRule: () => this.runPmCommand(setHorizontalRuleCommand()),
      setHardBreak: () => this.runPmCommand(setHardBreakCommand()),
      splitBlock: () => this.runPmCommand(splitBlock),
      sinkListItem: () => this.runPmCommand(applySinkListItem()),
      liftListItem: () => this.runPmCommand(applyLiftListItem()),
      undo: () => this.runHistoryStep('undo'),
      redo: () => this.runHistoryStep('redo'),
      keyboardShortcut: (shortcut) => this.triggerShortcut(shortcut),
    }
  }

  private syncHideSelectionClass(): void {
    if (this.destroyed || !this.viewRef) return
    const dom = this.viewRef.dom
    if (!dom.classList.contains('ProseMirror-hideselection')) return
    if (!this.viewRef.hasFocus() || this.viewRef.state.selection.visible) {
      dom.classList.remove('ProseMirror-hideselection')
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.hideSelectionCleanup?.()
    this.hideSelectionCleanup = null
    const dom = this.viewRef.dom as HTMLElement & { editor?: PmEditor }
    if (dom.editor === this) delete dom.editor
    if (this.mountElement) {
      const mount = this.mountElement as HTMLElement & { editor?: PmEditor }
      if (mount.editor === this) delete mount.editor
    }
    this.viewRef.destroy()
    this.listeners.clear()
    this.options.onDestroy?.()
  }
}
