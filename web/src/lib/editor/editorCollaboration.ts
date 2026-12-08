import { Extension, getSchema } from '@tiptap/core'
import { generateJSON } from '@tiptap/html'
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model'
import { type EditorState, Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import {
  absolutePositionToRelativePosition,
  createDecorations,
  isStructuralTransaction,
  prosemirrorJSONToYXmlFragment,
  setMeta,
  ySyncPluginKey,
} from '@tiptap/y-tiptap'
import type { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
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
import { mapRoot, richTextRoot } from '@/lib/collab/pageBody'
import { registerSelectionBlockSerializer } from '@/lib/collab/selectionReport'
import { isDocumentId, isUserId } from '@/lib/models/ids'
import { editorSchemaExtensions } from './editorSchema'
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

export interface CollaborationConfig {
  doc: Y.Doc
  section: string
  awareness: Awareness
  /** Published as the awareness `user`: shown name and picture (FR-PRESENCE-018). */
  user: AwarenessUser
  /**
   * FR-EDITOR-048: the shared text holds what this build cannot represent,
   * so whoever owns the document must stop writing to it as well.
   */
  onSchemaBlocked?: () => void
  /**
   * DR-0068 (d), 5d-1: the element to bind in place of the section's
   * root: an entry's label's `doc` in `text:labels` (Collaboration's
   * `fragment` option). Nothing is seeded into it, and `section` only
   * names it for the carets.
   */
  fragment?: Y.XmlElement | null
}

function collaborationSchemaExtensions(flow = false, heading = flow) {
  return editorSchemaExtensions({ flow, heading })
}

/**
 * Parse one section's stored HTML without wrapping it in a flowSection.
 * Page text can hold native headings even though the section itself is a
 * text block, so this parser must keep heading nodes.
 */
export function flowContentExtensions() {
  return collaborationSchemaExtensions(false, true)
}

function hardBreakFillDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, position) => {
    if (!node.isTextblock) return
    if (node.lastChild?.type.name !== BREAK_NODE) return false
    const end = position + 1 + node.content.size
    decorations.push(
      Decoration.widget(
        end,
        () => {
          const fill = document.createElement('span')
          fill.className = 'hard-break-fill'
          fill.setAttribute('aria-hidden', 'true')
          return fill
        },
        { key: `hard-break-fill-${end}`, side: 1 },
      ),
    )
    return false
  })
  return DecorationSet.create(doc, decorations)
}

export const HardBreakFill = Extension.create({
  name: 'hardBreakFill',
  addProseMirrorPlugins() {
    const key = new PluginKey<DecorationSet>('hardBreakFill')
    return [
      new Plugin<DecorationSet>({
        key,
        state: {
          init: (_config, state) => hardBreakFillDecorations(state.doc),
          apply: (transaction, current) =>
            transaction.docChanged
              ? hardBreakFillDecorations(transaction.doc)
              : current,
        },
        props: {
          decorations(state) {
            return key.getState(state) ?? null
          },
        },
      }),
    ]
  },
})

/**
 * Reference and mention atoms keep their own content and attributes.
 * Formatting a range that includes one only marks the text around it, so
 * strip any mark that a mark command attaches to the atom itself.
 */
export const OpaqueInlineMarks = Extension.create({
  name: 'opaqueInlineMarks',
  addProseMirrorPlugins() {
    return [
      new Plugin({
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
      }),
    ]
  },
})

/** Whether `unit`, or an element holding it, has been removed. */
export function unitRemoved(unit: Y.XmlElement): boolean {
  let item: Y.Item | null = unit._item
  while (item) {
    if (item.deleted) return true
    const parent: unknown = item.parent
    item = parent instanceof Y.AbstractType ? parent._item : null
  }
  return false
}

function fragmentHasText(fragment: { toString(): string }): boolean {
  return (
    fragment
      .toString()
      .replace(/<[^>]*>/g, '')
      .replace(/\u200b/g, '')
      .trim() !== ''
  )
}

const COLLABORATION_SEED_ORIGIN = 'planrs-collaboration-seed'

export async function seedCollaborationFragment(
  config: CollaborationConfig,
  content: string | Record<string, unknown>,
  flow = false,
  editorSchema?: Schema | null,
): Promise<void> {
  const meta = config.doc.getMap(mapRoot('collab'))
  const flag = `seeded:${config.section}`
  const fragment = config.doc.getXmlFragment(richTextRoot(config.section))
  const hasContent = () =>
    flow ? fragment.length > 0 : fragmentHasText(fragment)
  if (meta.get(flag) === true) return
  if (hasContent()) {
    meta.set(flag, true)
    return
  }
  if (
    !flow &&
    typeof content === 'string' &&
    isRichTextEmpty(content) &&
    !/<(?:h[1-6]|ul|ol|blockquote|pre|hr|img)[\s>]/i.test(content)
  ) {
    meta.set(flag, true)
    return
  }

  // Claim the seed so two clients opening an uncollaborative page at the
  // same time cannot both insert the legacy content.
  const token = `${config.doc.clientID}:${Math.random().toString(36).slice(2)}`
  meta.set(flag, token)
  if (meta.get(flag) !== token) return
  const extensions = collaborationSchemaExtensions(flow)
  const seedSchema = editorSchema ?? getSchema(extensions)
  await new Promise((resolve) => setTimeout(resolve, 350))
  if (meta.get(flag) !== token) return
  if (hasContent()) {
    meta.set(flag, true)
    return
  }

  try {
    const json =
      typeof content === 'string'
        ? generateJSON(normalizeRichText(content), extensions)
        : content
    // FR-EDITOR-042: the fill is not an edit. Written under the editor
    // binding's own origin it would be the first undo step, and one Ctrl+Z
    // on a page opened for the first time would empty it. A transaction
    // with another origin stays out of every editor's history.
    config.doc.transact(() => {
      prosemirrorJSONToYXmlFragment(seedSchema, json, fragment)
      meta.set(flag, true)
    }, COLLABORATION_SEED_ORIGIN)
  } catch (error) {
    console.warn('Could not seed collaborative text', error)
  }
}

type CaretUser = { name: string; color: string; showLabel?: boolean }
type EditorSelectionPayload = {
  scope: string
  anchor: Y.RelativePosition
  head: Y.RelativePosition
}

function editorPartPayload(
  part: AwarenessSelectionPart,
): EditorSelectionPayload | null {
  const payload = part.payload
  if (!payload) return null
  const scope = payload.scope
  const anchor = payload.anchor
  const head = payload.head
  if (typeof scope !== 'string' || !anchor || !head) return null
  return {
    scope,
    anchor: anchor as Y.RelativePosition,
    head: head as Y.RelativePosition,
  }
}

/**
 * The stock collaboration cursor reads one `cursor` field. The app now
 * publishes one ordered report, so merge the parts scoped to this editor into
 * the cursor pair the decoration builder expects.
 */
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
    // Put the remote caret at the start of this editor's slice. The name tag
    // rides on the caret, so a multi-block selection labels its topmost part
    // instead of the boundary with the next block.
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
    const user =
      state.user && typeof state.user === 'object'
        ? { ...(state.user as Record<string, unknown>), showLabel: topmost }
        : state.user
    return { ...state, user, cursor }
  }
  return new Proxy(awareness, {
    get(target, property, receiver) {
      if (property === 'getStates') {
        return () => {
          const entries = [...target.getStates()]
          // One person can have several tabs. Keep the newest report for a
          // member (by user id, or by name for a guest) so the editor does
          // not draw a second caret or name tag (FR-PRESENCE-002).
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
          const state = target.getLocalState() as Record<
            string,
            unknown
          > | null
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
  ystate: NonNullable<ReturnType<typeof ySyncPluginKey.getState>>,
  block: string,
  offsetBase: number,
  from: number,
  to: number,
  scope: string,
): AwarenessTextSelectionPart | null {
  try {
    const anchor = absolutePositionToRelativePosition(
      from,
      ystate.type,
      ystate.binding.mapping,
    )
    const head = absolutePositionToRelativePosition(
      to,
      ystate.type,
      ystate.binding.mapping,
    )
    return {
      block,
      kind: 'text',
      anchor: from - offsetBase,
      head: to - offsetBase,
      text: '',
      prefix: '',
      suffix: '',
      payload: { scope, anchor, head },
    }
  } catch {
    return null
  }
}

function editorOpaquePart(
  ystate: NonNullable<ReturnType<typeof ySyncPluginKey.getState>>,
  block: string,
  scope: string,
  reference: AwarenessOpaqueReference,
  from: number,
  to: number,
): AwarenessOpaqueSelectionPart | null {
  try {
    const anchor = absolutePositionToRelativePosition(
      from,
      ystate.type,
      ystate.binding.mapping,
    )
    const head = absolutePositionToRelativePosition(
      to,
      ystate.type,
      ystate.binding.mapping,
    )
    return {
      block,
      kind: 'opaque',
      reference,
      payload: { scope, anchor, head },
    }
  } catch {
    return null
  }
}

function serializeEditorBlock(
  view: EditorView,
  ystate: NonNullable<ReturnType<typeof ySyncPluginKey.getState>>,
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
        ystate,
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
        ystate,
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
    const part = editorTextPart(ystate, block, offsetBase, cursor, to, scope)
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

/**
 * A cross-block selection can start or end inside an opaque widget frame,
 * which is not part of the ProseMirror document. Map such a boundary to the
 * widget atom edge: after it for a start, before it for an end.
 */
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

function serializeEditorSelection(
  view: EditorView,
  selection: globalThis.Selection,
  scope: string,
  flow: boolean,
): AwarenessSelectionPart[] {
  const ystate = ySyncPluginKey.getState(view.state)
  if (!ystate || selection.rangeCount === 0) return []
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
    return serializeEditorBlock(
      view,
      ystate,
      scope,
      0,
      0,
      size,
      from,
      to,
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
    const localFrom = Math.max(from, contentFrom)
    const localTo = Math.min(to, contentTo)
    if (localTo < localFrom) return
    parts.push(
      ...serializeEditorBlock(
        view,
        ystate,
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

/**
 * A rich-text editor owns only its own block parts; the app publisher calls
 * this serializer and remains the single writer of the selection report.
 */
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
    createDecorations(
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
        const ystate = ySyncPluginKey.getState(newState)
        const awarenessUpdated = (
          tr.getMeta(pluginKey) as { awarenessUpdated?: boolean } | undefined
        )?.awarenessUpdated
        if (ystate?.isChangeOrigin || awarenessUpdated) {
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
      const onAwarenessChange = () => {
        if (!editorView.isDestroyed) {
          setMeta(editorView, pluginKey, { awarenessUpdated: true })
        }
      }
      awareness.on('change', onAwarenessChange)
      return {
        destroy: () => {
          unregister()
          awareness.off('change', onAwarenessChange)
        },
      }
    },
  })
}

export function collaborationCaret(config: CollaborationConfig, flow: boolean) {
  const cursorSection = `cursor:${config.section}`
  const caretAwareness = selectionAwareness(config.awareness, config.section)
  return Extension.create({
    name: 'collaborationCaret',
    priority: 999,
    addProseMirrorPlugins() {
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
            const color = user.color ?? '#888888'
            const cursor = document.createElement('span')
            cursor.classList.add('collaboration-caret')
            cursor.style.setProperty('--collab-caret-color', color)
            cursor.appendChild(document.createTextNode('\u2060'))
            // Only the topmost block of a continuous report shows the name
            // tag; later blocks draw the selection without a duplicate label.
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
    },
  })
}
