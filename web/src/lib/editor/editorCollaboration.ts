import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model'
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import { ReplaceAroundStep, ReplaceStep } from '@tiptap/pm/transform'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import type { WasmCrdtDocument, WasmEditorBridge } from '@/lib/api/wasm'
import type {
  Awareness,
  AwarenessChanges,
} from '@/lib/collab/collabAwareness'
import {
  type AwarenessOpaqueReference,
  type AwarenessOpaqueSelectionPart,
  type AwarenessSelectionPart,
  type AwarenessTextSelectionPart,
  type AwarenessUser,
  awarenessMemberKey,
  MAX_SELECTION_PARTS,
  normalizeSelectionReport,
  SELECTION_FIELD,
} from '@/lib/collab/awareness'
import {
  emitCrdtLocalUpdate,
  registerCrdtDisposer,
} from '@/lib/collab/crdtBus'
import { richTextRoot } from '@/lib/collab/pageBody'
import { registerSelectionBlockSerializer } from '@/lib/collab/selectionReport'
import { isDocumentId, isUserId } from '@/lib/models/ids'
import {
  cachedEditorSchema,
  parseHtmlWithSchema,
} from './editorSchema'
import { isRichTextEmpty, normalizeRichText } from './richText'
import {
  BREAK_NODE,
  MENTION_NODE,
  MENTION_USER_ATTR,
  REF_DOC_ATTR,
  REF_NODE,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
  SECTION_NODE,
} from './storedNames'
import {
  base64ToBytes,
  bytesToBase64,
  decodePmPositionRelative,
  encodePmPositionRelative,
  yrsEditorSyncPluginKey,
} from './yrsEditorBinding'

export interface CollaborationConfig {
  doc: WasmCrdtDocument
  section: string
  awareness: Awareness
  user: AwarenessUser
  onSchemaBlocked?: () => void
  labelId?: string | null
  disableAwareness?: boolean
}

export function flowContentSchema(): Schema {
  return cachedEditorSchema(false, false, true)
}

function syncCaretAfterBreak(view: EditorView): void {
  if (view.isDestroyed || !view.hasFocus() || view.composing) return
  const { selection } = view.state
  if (!(selection instanceof TextSelection) || !selection.empty) return
  const { $head } = selection
  if (
    !$head.parent.isTextblock ||
    $head.nodeBefore?.type.name !== BREAK_NODE
  ) {
    return
  }
  const domSelection = view.dom.ownerDocument.defaultView?.getSelection()
  if (!domSelection?.isCollapsed) return
  const anchorNode = domSelection.anchorNode
  const anchorOffset = domSelection.anchorOffset
  if (!(anchorNode instanceof Element) || !view.dom.contains(anchorNode)) {
    return
  }
  if (
    anchorOffset <= 0 ||
    anchorNode.childNodes[anchorOffset - 1]?.nodeName !== 'BR'
  ) {
    return
  }
  const range = view.dom.ownerDocument.createRange()
  range.setStart(anchorNode, anchorOffset)
  range.collapse(true)
  domSelection.removeAllRanges()
  domSelection.addRange(range)
}

export function createTrailingBreakCaretPlugin(): Plugin {
  return new Plugin({
    key: new PluginKey('trailingBreakCaret'),
    view: () => ({
      update(view, prevState) {
        if (
          view.state.doc.eq(prevState.doc) &&
          view.state.selection.eq(prevState.selection)
        ) {
          return
        }
        syncCaretAfterBreak(view)
      },
    }),
  })
}

export function createOpaqueInlineMarksPlugin(): Plugin {
  return new Plugin({
    appendTransaction: (transactions, _oldState, newState) => {
      if (!transactions.some((transaction) => transaction.docChanged)) {
        return null
      }
      const positions: number[] = []
      newState.doc.descendants((node, position) => {
        if (
          node.marks.length > 0 &&
          (node.type.name === REF_NODE || node.type.name === MENTION_NODE)
        ) {
          positions.push(position)
        }
      })
      if (positions.length === 0) return null
      const transaction = newState.tr
      for (const position of positions) {
        const node = newState.doc.nodeAt(position)
        if (!node) continue
        transaction.setNodeMarkup(position, null, node.attrs, [])
      }
      return transaction
    },
  })
}

export async function seedCollaborationFragment(
  config: CollaborationConfig,
  content:
    | string
    | Record<string, unknown>
    | (() => string | Record<string, unknown>),
  flow = false,
  editorSchema?: Schema | null,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return
  const root = richTextRoot(config.section)
  const doc = config.doc
  const hasContent = () =>
    flow ? doc.rootHasContent(root) : doc.rootHasText(root)
  if (doc.isSectionSeeded(config.section)) return
  if (hasContent()) {
    const flagUpdate = doc.setSectionSeeded(config.section, true)
    if (flagUpdate.byteLength > 0) {
      emitCrdtLocalUpdate(doc, flagUpdate, {
        origin: 'seed',
        fromBridge: false,
      })
    }
    return
  }
  if (!flow) {
    const initial = typeof content === 'function' ? content() : content
    if (
      typeof initial === 'string' &&
      isRichTextEmpty(initial) &&
      !/<(?:h[1-6]|ul|ol|blockquote|pre|hr|img)[\s>]/i.test(initial)
    ) {
      const flagUpdate = doc.setSectionSeeded(config.section, true)
      if (flagUpdate.byteLength > 0) {
        emitCrdtLocalUpdate(doc, flagUpdate, {
          origin: 'seed',
          fromBridge: false,
        })
      }
      return
    }
  }
  const token = `${doc.clientID}:${Math.random().toString(36).slice(2)}`
  const claimUpdate = doc.claimSeedToken(config.section, token)
  if (claimUpdate.byteLength === 0) return
  emitCrdtLocalUpdate(doc, claimUpdate, { origin: 'seed', fromBridge: false })
  const seedSchema = editorSchema ?? cachedEditorSchema(flow)
  let disposed = false
  let releaseDisposer: (() => void) | null = null
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      disposed = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      releaseDisposer?.()
      releaseDisposer = null
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      releaseDisposer?.()
      releaseDisposer = null
      resolve()
    }, 350)
    releaseDisposer = registerCrdtDisposer(doc, onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  if (disposed || signal?.aborted) return
  try {
    if (!doc.seedTokenMatches(config.section, token)) return
    if (hasContent()) {
      const flagUpdate = doc.setSectionSeeded(config.section, true)
      if (flagUpdate.byteLength > 0) {
        emitCrdtLocalUpdate(doc, flagUpdate, {
          origin: 'seed',
          fromBridge: false,
        })
      }
      return
    }
    const resolved = typeof content === 'function' ? content() : content
    const json =
      typeof resolved === 'string'
        ? (parseHtmlWithSchema(
            normalizeRichText(resolved),
            seedSchema,
          ).toJSON() as Record<string, unknown>)
        : resolved
    const update = doc.seedRootIfEmpty(
      root,
      config.section,
      JSON.stringify(json),
      flow,
    )
    if (update.byteLength > 0) {
      emitCrdtLocalUpdate(doc, update, { origin: 'seed', fromBridge: false })
    }
  } catch (error) {
    console.warn('Could not seed collaborative text', error)
  }
}

type CaretUser = {
  name: string
  color: string
  showLabel?: boolean
  showCaret?: boolean
}

type EditorSelectionPayload = {
  scope: string
  anchor: string
  head: string
}

function editorPartPayload(
  part: AwarenessSelectionPart,
): EditorSelectionPayload | null {
  const payload = part.payload
  if (!payload) return null
  const scope = payload.scope
  const anchor = payload.anchor
  const head = payload.head
  if (
    typeof scope !== 'string' ||
    typeof anchor !== 'string' ||
    typeof head !== 'string'
  ) {
    return null
  }
  return { scope, anchor, head }
}

function selectionAwareness(awareness: Awareness, scope: string): Awareness {
  const stateFor = (
    state: Record<string, unknown>,
  ): Record<string, unknown> => {
    const report = normalizeSelectionReport(state[SELECTION_FIELD])
    const parts = report
      ? report.parts
          .map((part) => ({ part, payload: editorPartPayload(part) }))
          .filter(
            (
              entry,
            ): entry is {
              part: AwarenessSelectionPart
              payload: EditorSelectionPayload
            } => entry.payload !== null && entry.payload.scope === scope,
          )
      : []
    const first = parts[0]
    const last = parts[parts.length - 1]
    const cursor =
      first && last
        ? { anchor: last.payload.head, head: first.payload.anchor }
        : null
    const topBlock = report?.parts[0]?.block ?? ''
    const topmost =
      report !== null &&
      topBlock !== '' &&
      report.parts.some(
        (part) =>
          part.block === topBlock && editorPartPayload(part)?.scope === scope,
      )
    const isRange = parts.some(
      (entry) =>
        entry.part.kind === 'opaque' || entry.part.anchor !== entry.part.head,
    )
    const user =
      state.user && typeof state.user === 'object'
        ? {
            ...(state.user as Record<string, unknown>),
            showLabel: topmost,
            showCaret: topmost || !isRange,
          }
        : state.user
    return { ...state, user, cursor }
  }
  return new Proxy(awareness, {
    get(target, property, receiver) {
      if (property === 'getStates') {
        return () => {
          const entries = [...target.getStates()]
          const owners = new Map<string, { client: number; updated: number }>()
          for (const [client, state] of entries) {
            if (client === target.clientID) continue
            const value = state as Record<string, unknown>
            const member = awarenessMemberKey(value.user)
            if (member === '') continue
            const report = normalizeSelectionReport(value[SELECTION_FIELD])
            const scoped =
              report?.parts.some(
                (part) => editorPartPayload(part)?.scope === scope,
              ) ?? false
            if (!scoped) continue
            const updated = target.meta.get(client)?.lastUpdated ?? 0
            const current = owners.get(member)
            if (!current || updated > current.updated) {
              owners.set(member, { client, updated })
            }
          }
          const states = new Map<number, Record<string, unknown>>()
          for (const [client, state] of entries) {
            const value = state as Record<string, unknown>
            const member = awarenessMemberKey(value.user)
            const owner = member ? owners.get(member) : undefined
            if (owner && owner.client !== client) {
              states.set(client, {
                ...value,
                cursor: null,
                user:
                  value.user && typeof value.user === 'object'
                    ? {
                        ...(value.user as Record<string, unknown>),
                        showLabel: false,
                      }
                    : value.user,
              })
              continue
            }
            states.set(client, stateFor(value))
          }
          return states
        }
      }
      if (property === 'getLocalState') {
        return () => {
          const state = target.getLocalState() as Record<string, unknown> | null
          return state ? stateFor(state) : null
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as Awareness
}

function referencePartFor(
  node: ProseMirrorNode,
  index: number,
): AwarenessOpaqueReference | null {
  if (node.type.name === REF_NODE) {
    const docId = node.attrs[REF_DOC_ATTR]
    if (!isDocumentId(docId)) return null
    const section =
      typeof node.attrs[REF_SECTION_ATTR] === 'string'
        ? node.attrs[REF_SECTION_ATTR].trim()
        : ''
    const property =
      typeof node.attrs[REF_PROPERTY_ATTR] === 'string'
        ? node.attrs[REF_PROPERTY_ATTR].trim()
        : ''
    return {
      kind: 'document',
      index,
      docId,
      ...(section ? { section } : {}),
      ...(property ? { property } : {}),
    }
  }
  if (node.type.name === MENTION_NODE) {
    const userId = node.attrs[MENTION_USER_ATTR]
    if (!isUserId(userId)) return null
    return { kind: 'user', index, userId }
  }
  return null
}

function editorTextPart(
  doc: ProseMirrorNode,
  bridge: WasmEditorBridge,
  block: string,
  offsetBase: number,
  from: number,
  to: number,
  scope: string,
): AwarenessTextSelectionPart | null {
  const anchorBytes = encodePmPositionRelative(doc, bridge, from)
  const headBytes = encodePmPositionRelative(doc, bridge, to)
  if (!anchorBytes || !headBytes) return null
  return {
    block,
    kind: 'text',
    anchor: from - offsetBase,
    head: to - offsetBase,
    text: '',
    prefix: '',
    suffix: '',
    payload: {
      scope,
      anchor: bytesToBase64(anchorBytes),
      head: bytesToBase64(headBytes),
    },
  }
}

function editorOpaquePart(
  doc: ProseMirrorNode,
  bridge: WasmEditorBridge,
  block: string,
  scope: string,
  reference: AwarenessOpaqueReference,
  from: number,
  to: number,
): AwarenessOpaqueSelectionPart | null {
  const anchorBytes = encodePmPositionRelative(doc, bridge, from)
  const headBytes = encodePmPositionRelative(doc, bridge, to)
  if (!anchorBytes || !headBytes) return null
  return {
    block,
    kind: 'opaque',
    reference,
    payload: {
      scope,
      anchor: bytesToBase64(anchorBytes),
      head: bytesToBase64(headBytes),
    },
  }
}

function serializeEditorBlock(
  view: EditorView,
  bridge: WasmEditorBridge,
  block: string,
  offsetBase: number,
  blockFrom: number,
  blockTo: number,
  from: number,
  to: number,
  scope: string,
): AwarenessSelectionPart[] {
  const references: Array<{
    start: number
    end: number
    node: ProseMirrorNode
    index: number
  }> = []
  let index = 0
  view.state.doc.nodesBetween(blockFrom, blockTo, (node, position) => {
    if (node.type.name !== REF_NODE && node.type.name !== MENTION_NODE) {
      return true
    }
    references.push({
      start: position,
      end: position + node.nodeSize,
      node,
      index: index++,
    })
    return false
  })

  const parts: AwarenessSelectionPart[] = []
  let cursor = from
  for (const reference of references) {
    if (reference.end <= from || reference.start >= to) continue
    const textEnd = Math.min(reference.start, to)
    if (cursor < textEnd) {
      const part = editorTextPart(
        view.state.doc,
        bridge,
        block,
        offsetBase,
        cursor,
        textEnd,
        scope,
      )
      if (part) parts.push(part)
    }
    const opaque = referencePartFor(reference.node, reference.index)
    if (opaque) {
      const part = editorOpaquePart(
        view.state.doc,
        bridge,
        block,
        scope,
        opaque,
        reference.start,
        reference.end,
      )
      if (part) parts.push(part)
    }
    cursor = Math.max(cursor, reference.end)
  }
  if (cursor < to || parts.length === 0) {
    const part = editorTextPart(
      view.state.doc,
      bridge,
      block,
      offsetBase,
      cursor,
      to,
      scope,
    )
    if (part) parts.push(part)
  }
  return parts
}

function widgetFrameAt(
  view: EditorView,
  node: globalThis.Node | null,
): HTMLElement | null {
  const element = node instanceof Element ? node : (node?.parentElement ?? null)
  const frame = element?.closest<HTMLElement>('[data-section-widget-frame]')
  return frame && view.dom.contains(frame) ? frame : null
}

function editorPosition(
  view: EditorView,
  node: globalThis.Node,
  offset: number,
  edge: 'start' | 'end',
): number | null {
  const frame = widgetFrameAt(view, node)
  try {
    if (frame) {
      const position = view.posAtDOM(frame, 0)
      return edge === 'start' ? position + 1 : position
    }
    return view.posAtDOM(node, offset)
  } catch {
    return null
  }
}

function snapToInline(
  doc: ProseMirrorNode,
  pos: number,
  bias: -1 | 1,
  min: number,
  max: number,
): number {
  const clamped = Math.max(min, Math.min(max, pos))
  if (doc.resolve(clamped).parent.inlineContent) return clamped
  const selection = TextSelection.near(doc.resolve(clamped), bias)
  const candidate = bias >= 0 ? selection.from : selection.to
  if (
    candidate >= min &&
    candidate <= max &&
    doc.resolve(candidate).parent.inlineContent
  ) {
    return candidate
  }
  return clamped
}

function serializeEditorSelection(
  view: EditorView,
  selection: globalThis.Selection,
  scope: string,
  flow: boolean,
): AwarenessSelectionPart[] {
  const syncState = yrsEditorSyncPluginKey.getState(view.state)
  if (!syncState || selection.rangeCount === 0) return []
  const range = selection.getRangeAt(0)
  const bounds = document.createRange()
  bounds.selectNodeContents(view.dom)
  let from = 0
  let to = view.state.doc.content.size
  try {
    const startPoint = bounds.comparePoint(
      range.startContainer,
      range.startOffset,
    )
    const endPoint = bounds.comparePoint(range.endContainer, range.endOffset)
    if (endPoint < 0 || startPoint > 0) return []
    const startFrame = widgetFrameAt(view, range.startContainer)
    const endFrame = widgetFrameAt(view, range.endContainer)
    if (startFrame && startFrame === endFrame) return []
    if (startPoint >= 0) {
      const position = editorPosition(
        view,
        range.startContainer,
        range.startOffset,
        'start',
      )
      if (position === null) return []
      from = position
    }
    if (endPoint <= 0) {
      const position = editorPosition(
        view,
        range.endContainer,
        range.endOffset,
        'end',
      )
      if (position === null) return []
      to = position
    }
  } catch {
    return []
  }
  const size = view.state.doc.content.size
  from = Math.max(0, Math.min(size, from))
  to = Math.max(0, Math.min(size, to))
  if (to < from) [from, to] = [to, from]

  const parts: AwarenessSelectionPart[] = []
  if (!flow) {
    const snappedFrom = snapToInline(view.state.doc, from, 1, 0, size)
    const snappedTo = snapToInline(view.state.doc, to, -1, snappedFrom, size)
    return serializeEditorBlock(
      view,
      syncState.bridge,
      scope,
      0,
      0,
      size,
      snappedFrom,
      snappedTo,
      scope,
    ).slice(0, MAX_SELECTION_PARTS)
  }
  view.state.doc.forEach((section, offset) => {
    if (parts.length >= MAX_SELECTION_PARTS) return
    if (section.type.name !== SECTION_NODE) return
    const block = String(section.attrs.id ?? '')
    if (block === '') return
    const contentFrom = offset + 1
    const contentTo = offset + section.nodeSize - 1
    const rawFrom = Math.max(from, contentFrom)
    const rawTo = Math.min(to, contentTo)
    if (rawTo < rawFrom) return
    const localFrom = snapToInline(
      view.state.doc,
      rawFrom,
      1,
      contentFrom,
      contentTo,
    )
    const localTo = snapToInline(
      view.state.doc,
      rawTo,
      -1,
      localFrom,
      contentTo,
    )
    parts.push(
      ...serializeEditorBlock(
        view,
        syncState.bridge,
        block,
        contentFrom,
        contentFrom,
        contentTo,
        localFrom,
        localTo,
        scope,
      ),
    )
  })
  return parts.slice(0, MAX_SELECTION_PARTS)
}

function isStructuralTransaction(
  tr: Transaction,
  oldDoc: ProseMirrorNode,
): boolean {
  for (let i = 0; i < tr.steps.length; i += 1) {
    const step = tr.steps[i]
    const docBefore = tr.docs[i] ?? oldDoc
    if (step instanceof ReplaceAroundStep) return true
    if (step instanceof ReplaceStep) {
      if (step.slice.openStart > 0 || step.slice.openEnd > 0) return true
      const $from = docBefore.resolve(step.from)
      const $to = docBefore.resolve(step.to)
      if (!$from.sameParent($to) || !$from.parent.isTextblock) return true
    }
  }
  return false
}

function createWasmDecorations(
  state: EditorState,
  awareness: Awareness,
  awarenessFilter: (currentClientId: number, clientId: number) => boolean,
  cursorBuilder: (user: CaretUser) => HTMLElement,
  selectionBuilder: (user: CaretUser) => { style: string; class: string },
): DecorationSet {
  const syncState = yrsEditorSyncPluginKey.getState(state)
  if (!syncState) return DecorationSet.empty
  const { bridge } = syncState
  const decorations: Decoration[] = []
  const maxPos = state.doc.content.size
  for (const [clientId, aw] of awareness.getStates()) {
    if (!awarenessFilter(awareness.clientID, clientId)) continue
    const cursor = aw.cursor as
      | { anchor?: unknown; head?: unknown }
      | null
      | undefined
    if (
      !cursor ||
      typeof cursor.anchor !== 'string' ||
      typeof cursor.head !== 'string'
    ) {
      continue
    }
    const anchorBytes = base64ToBytes(cursor.anchor)
    const headBytes = base64ToBytes(cursor.head)
    if (!anchorBytes || !headBytes) continue
    const rawAnchor = decodePmPositionRelative(state.doc, bridge, anchorBytes)
    const rawHead = decodePmPositionRelative(state.doc, bridge, headBytes)
    if (rawAnchor === null || rawHead === null) continue
    const anchor = Math.max(0, Math.min(maxPos, rawAnchor))
    const head = Math.max(0, Math.min(maxPos, rawHead))
    const rawUser =
      aw.user && typeof aw.user === 'object'
        ? (aw.user as Partial<CaretUser>)
        : {}
    const user: CaretUser = {
      name: typeof rawUser.name === 'string' ? rawUser.name : `User: ${clientId}`,
      color: typeof rawUser.color === 'string' ? rawUser.color : '#888888',
      ...(rawUser.showLabel !== undefined
        ? { showLabel: rawUser.showLabel }
        : {}),
      ...(rawUser.showCaret !== undefined
        ? { showCaret: rawUser.showCaret }
        : {}),
    }
    decorations.push(
      Decoration.widget(head, () => cursorBuilder(user), {
        key: `${clientId}`,
        side: 10,
      }),
    )
    const from = Math.min(anchor, head)
    const to = Math.max(anchor, head)
    if (from < to) {
      decorations.push(Decoration.inline(from, to, selectionBuilder(user)))
    }
  }
  return DecorationSet.create(state.doc, decorations)
}

function collaborationCursorPlugin(
  awareness: Awareness,
  cursorSection: string,
  scope: string,
  cursorBuilder: (user: CaretUser) => HTMLElement,
  selectionBuilder: (user: CaretUser) => { style: string; class: string },
  flow: boolean,
): Plugin<DecorationSet> {
  const pluginKey = new PluginKey<DecorationSet>(
    `collaboration-cursor-${cursorSection}`,
  )
  const awarenessFilter = (currentClientId: number, clientId: number) =>
    currentClientId !== clientId
  const decorationsFor = (state: EditorState): DecorationSet =>
    createWasmDecorations(
      state,
      awareness,
      awarenessFilter,
      cursorBuilder,
      selectionBuilder,
    )
  return new Plugin<DecorationSet>({
    key: pluginKey,
    state: {
      init: (_config, state) => decorationsFor(state),
      apply: (tr, previous, oldState, newState) => {
        const syncState = yrsEditorSyncPluginKey.getState(newState)
        const awarenessUpdated = (
          tr.getMeta(pluginKey) as { awarenessUpdated?: boolean } | undefined
        )?.awarenessUpdated
        if (syncState?.isChangeOrigin || awarenessUpdated) {
          return decorationsFor(newState)
        }
        if (tr.docChanged && isStructuralTransaction(tr, oldState.doc)) {
          return DecorationSet.empty
        }
        return tr.docChanged ? previous.map(tr.mapping, tr.doc) : previous
      },
    },
    props: {
      decorations: (state) => pluginKey.getState(state) ?? DecorationSet.empty,
    },
    view: (editorView) => {
      const unregister = registerSelectionBlockSerializer({
        handles: (holder) => {
          if (!flow) {
            return holder === editorView.dom.closest('[data-selection-key]')
          }
          return (
            holder.closest('.flow-section') !== null &&
            holder.closest('[data-section-widget-frame]') === null &&
            editorView.dom.contains(holder)
          )
        },
        serialize: (selection) =>
          serializeEditorSelection(editorView, selection, scope, flow),
      })
      const dispatchAwarenessUpdate = () => {
        if (!editorView.isDestroyed) {
          editorView.dispatch(
            editorView.state.tr.setMeta(pluginKey, { awarenessUpdated: true }),
          )
        }
      }
      const onAwarenessChange = (
        changes: AwarenessChanges,
        origin: unknown,
      ) => {
        if (origin === 'local') return
        const hasRemoteChange =
          changes.added.some((id) => awarenessFilter(awareness.clientID, id)) ||
          changes.updated.some((id) =>
            awarenessFilter(awareness.clientID, id),
          ) ||
          changes.removed.some((id) => awarenessFilter(awareness.clientID, id))
        if (!hasRemoteChange) return
        dispatchAwarenessUpdate()
      }
      awareness.on('change', onAwarenessChange)
      queueMicrotask(() => {
        if (editorView.isDestroyed) return
        let hasRemote = false
        for (const clientId of awareness.getStates().keys()) {
          if (awarenessFilter(awareness.clientID, clientId)) {
            hasRemote = true
            break
          }
        }
        if (hasRemote) dispatchAwarenessUpdate()
      })
      return {
        destroy: () => {
          unregister()
          awareness.off('change', onAwarenessChange)
        },
      }
    },
  })
}

export function createCollaborationCaretPlugins(
  config: CollaborationConfig,
  flow: boolean,
): Plugin[] {
  if (config.disableAwareness) return []
  const cursorSection = `cursor:${config.section}`
  const caretAwareness = selectionAwareness(config.awareness, config.section)
  return [
    new Plugin({
      key: new PluginKey(`collaboration-caret-${config.section}`),
      view: () => {
        config.awareness.setLocalStateField('user', config.user)
        return {}
      },
    }),
    collaborationCursorPlugin(
      caretAwareness,
      cursorSection,
      config.section,
      (user: CaretUser) => {
        if (user.showCaret === false) {
          const anchor = document.createElement('span')
          anchor.className = 'collaboration-caret-anchor'
          anchor.setAttribute('aria-hidden', 'true')
          return anchor
        }
        const color = user.color ?? '#888888'
        const cursor = document.createElement('span')
        cursor.classList.add('collaboration-caret')
        cursor.style.setProperty('--collab-caret-color', color)
        cursor.appendChild(document.createTextNode('\u2060'))
        if (user.showLabel !== false) {
          const label = document.createElement('span')
          label.className = 'collaboration-caret-label'
          label.style.backgroundColor = color
          label.textContent = user.name ?? 'Guest'
          cursor.appendChild(label)
        }
        cursor.appendChild(document.createTextNode('\u2060'))
        return cursor
      },
      (user: CaretUser) => ({
        style: `background-color: ${user.color ?? '#888888'}70`,
        class: 'collaboration-selection',
      }),
      flow,
    ),
  ]
}

export interface PreservedLabelUndo {
  readonly doc: WasmCrdtDocument
  readonly labelId: string
  readonly owner: object
  readonly step: (direction: 'undo' | 'redo') => void
  bridge: WasmEditorBridge | null
  stepMounted: ((direction: 'undo' | 'redo') => void) | null
}

const preservedLabelUndos = new WeakMap<
  WasmCrdtDocument,
  Map<string, PreservedLabelUndo>
>()

function labelUndoMap(doc: WasmCrdtDocument): Map<string, PreservedLabelUndo> {
  const existing = preservedLabelUndos.get(doc)
  if (existing) return existing
  const map = new Map<string, PreservedLabelUndo>()
  preservedLabelUndos.set(doc, map)
  registerCrdtDisposer(doc, () => {
    for (const entry of map.values()) {
      entry.bridge?.free()
      entry.bridge = null
    }
    map.clear()
    preservedLabelUndos.delete(doc)
  })
  return map
}

export function acquireLabelUndo(
  doc: WasmCrdtDocument,
  labelId: string,
): PreservedLabelUndo {
  const map = labelUndoMap(doc)
  const existing = map.get(labelId)
  if (existing) return existing
  const entry: PreservedLabelUndo = {
    doc,
    labelId,
    owner: {},
    bridge: null,
    stepMounted: null,
    step: (direction) => {
      if (entry.stepMounted) {
        entry.stepMounted(direction)
        return
      }
      const bridge = entry.bridge
      if (!bridge || bridge.isRemoved()) return
      const result = direction === 'undo' ? bridge.undo() : bridge.redo()
      try {
        if (result.changed && result.update.byteLength > 0) {
          emitCrdtLocalUpdate(doc, result.update, {
            origin: 'undo',
            fromBridge: true,
          })
        }
      } finally {
        result.free()
      }
    },
  }
  map.set(labelId, entry)
  return entry
}

export function takePreservedLabelBridge(
  entry: PreservedLabelUndo,
): WasmEditorBridge | null {
  const bridge = entry.bridge
  if (!bridge) return null
  if (bridge.isRemoved()) {
    bridge.free()
    entry.bridge = null
    return null
  }
  entry.bridge = null
  return bridge
}

export function suspendLabelUndoAfterDestroy(
  entry: PreservedLabelUndo,
  bridge: WasmEditorBridge | null,
  keep: boolean,
): boolean {
  entry.stepMounted = null
  if (
    keep &&
    bridge &&
    !bridge.isRemoved() &&
    (bridge.undoDepth() > 0 || bridge.redoDepth() > 0)
  ) {
    entry.bridge = bridge
    return true
  }
  bridge?.free()
  entry.bridge = null
  preservedLabelUndos.get(entry.doc)?.delete(entry.labelId)
  return false
}
