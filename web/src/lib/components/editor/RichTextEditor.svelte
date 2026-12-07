<script lang="ts">
  
  import {
    Editor,
    Extension,
    getMarkRange,
    getSchema,
    type JSONContent,
    Node,
  } from '@tiptap/core'
  import { BubbleMenuPlugin } from '@tiptap/extension-bubble-menu'
  import Collaboration from '@tiptap/extension-collaboration'
  import Placeholder from '@tiptap/extension-placeholder'
  import { generateJSON } from '@tiptap/html'
  import { GapCursor } from '@tiptap/pm/gapcursor'
  import {
    DOMSerializer,
    Fragment,
    type Node as ProseMirrorNode,
    type ResolvedPos,
    type Schema,
    type Slice,
  } from '@tiptap/pm/model'
  import {
    type EditorState,
    NodeSelection,
    Plugin,
    PluginKey,
    Selection,
    TextSelection,
    type Transaction,
  } from '@tiptap/pm/state'
  import {
    Decoration,
    DecorationSet,
    type EditorView,
  } from '@tiptap/pm/view'
  import {
    absolutePositionToRelativePosition,
    createDecorations,
    isStructuralTransaction,
    prosemirrorJSONToYXmlFragment,
    relativePositionToAbsolutePosition,
    setMeta,
    ySyncPluginKey,
    yUndoPluginKey,
  } from '@tiptap/y-tiptap'
  import { redoDepth, undoDepth } from '@tiptap/pm/history'
  import { pageUndoTimeline } from '@/lib/editor/undoTimeline'
  import { flushSync, untrack } from 'svelte'
  import type { Awareness } from 'y-protocols/awareness'
  import * as Y from 'yjs'
  import {
    addPageBlocks,
    insertPageBlock,
    insertPageBlocks,
    type NewPageBlock,
    pageBlockIndex,
    pageBlockRoots,
    pageBlockTypes,
    removePageBlock,
    repairPageBlocks,
    setPageBlock,
  } from '@/lib/collab/pageBlocks'
  import { labelsInRoot } from '@/lib/api/wasm'
  import { holdLabelsInPageHistory } from '@/lib/collab/entryLabels.svelte'
  import { mapRoot, richTextRoot } from '@/lib/collab/pageBody'
  import {
    MAX_SELECTION_PARTS,
    SELECTION_FIELD,
    awarenessMemberKey,
    normalizeSelectionReport,
    type AwarenessOpaqueReference,
    type AwarenessOpaqueSelectionPart,
    type AwarenessSelectionPart,
    type AwarenessTextSelectionPart,
    type AwarenessUser,
  } from '@/lib/collab/awareness'
  import { registerSelectionBlockSerializer } from '@/lib/collab/selectionReport'

  import {
    isInternalDrag,
    suppressInternalDrag,
  } from '@/lib/drag/internalDrag'
  import {
    isPlainEnter,
    isRichTextEmpty,
    normalizeRichText,
  } from '@/lib/editor/richText'
  import {
    htmlIsLoneLink,
    sanitizeChecklistEntries,
    sanitizePageBlocks,
  } from '@/lib/editor/clipboardHtml'
  import { carriesFiles, transferImageFiles } from '@/lib/editor/imageFiles'
  import {
    caretInsertPlace,
    type ImageDropPreview,
    ImageDropPreviewExtension,
    imageDropPreviewKey,
    sameImageDropPreview,
  } from '@/lib/editor/imageDropPreview'
  import {
    PAGE_CLIPBOARD_MIME,
    pageClipboardHasStructure,
    parsePageClipboard,
    serializePageClipboard,
    type PageClipboardBlock,
  } from '@/lib/editor/pageClipboard'
  import {
    CHECKLIST_CLIPBOARD_MIME,
    type ChecklistClipboardEntry,
    parseChecklistClipboard,
  } from '@/lib/editor/checklistClipboard'
  import {
    type ClipboardData,
    ClipboardContent,
    type PasteRequest,
    registerClipboardOwner,
  } from '@/lib/editor/clipboardCommands'
  import {
    clipboardTextFromSlice,
    mentionifySlice,
    PLANRS_CLIPBOARD_MIME,
    parsePlanrsClipboard,
    sliceAt,
    serializePlanrsClipboard,
  } from '@/lib/editor/richTextClipboard'
  import {
    type RichTextBubbleMenuController,
    registerRichTextBubbleMenu,
    showExclusiveRichTextBubbleMenu,
  } from '@/lib/editor/richTextBubbleMenus'
  import type {
    FileDragPoint,
    PlaceCaretDetail,
    RichTextSelectionHandle,
  } from '@/lib/editor/richTextSelection'
  import {
    PLACE_CARET_EVENT,
    selectionLineBounds,
  } from '@/lib/editor/richTextSelection'
  import {
    type FlowSectionInput,
    FlowSectionNode,
    flowDocumentJSON,
    flowStructureUpdate,
    SectionWidgetNode,
    type SerializedFlowSection,
    sectionAt,
    sectionIdAt,
    deleteTextAcrossSections,
    pageRangeSections,
    sliceWithinSection,
    replaceAcrossSections,
    sectionRange,
    serializeFlowSections,
  } from '@/lib/editor/virtualSections'
  import {
    TEXT_ALIGN_CHOICES,
    type TextAlignChoice,
    selectionTextAlign,
  } from '@/lib/editor/textAlign'
  import {
    DocumentReferenceNode,
    editorSchemaExtensions,
    UserMentionNode,
  } from '@/lib/editor/editorSchema'
  import {
    richTextContentMisfit,
    richTextMisfit,
  } from '@/lib/editor/schemaFit'
  import {
    HEADING_NODE,
    MENTION_NODE,
    MENTION_USER_ATTR,
    PARAGRAPH_NODE,
    REF_DOC_ATTR,
    REF_NODE,
    REF_PROPERTY_ATTR,
    REF_SECTION_ATTR,
    SECTION_NODE,
    WIDGET_NODE,
  } from '@/lib/editor/storedNames'
  import { showError } from '@/lib/app/notices.svelte'
  import type { PageSectionHostContext } from '@/lib/components/page/pageSectionHostContext'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import {
    hasFullName,
    type MentionUser,
    memberDisplayName,
    userMentionOptions,
  } from '@/lib/models/users'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
import { isDocumentId, isUserId, newSectionId } from '@/lib/models/ids'
  import {
    type LinkCardLayout,
    type LinkShownAs,
    linkHost,
    linkHref,
    loneLink,
  } from '@/lib/models/link'
  import {
    type ReferenceDocumentOption,
    type ReferencePickerRow,
    type ReferenceTargetDetails,
    referencePickerRows,
  } from '@/lib/models/referencePicker'
  import { OFFLINE_PLACEHOLDER_ATTRIBUTE } from '@/lib/editor/offlinePlaceholder'
  import {
    CIRCULAR_REFERENCE,
    OFFLINE_REASON,
    OFFLINE_REFERENCE,
    REDACTED_REASON,
    REDACTED_REFERENCE,
  } from '@/lib/models/references'
  import {
    filterSectionCommands,
    SECTION_COMMANDS,
    type SectionCommand,
    type SectionCommandId,
  } from '@/lib/models/sectionCommands'
  import { isBlockCaret } from '@/lib/navigation/blockCaret'
  import { caretRangeAtPoint } from '@/lib/navigation/caretColumn'
  import { iconMarkup } from '@/lib/components/common/icons'
  import Icon from '@/lib/components/common/Icon.svelte'
  import CopyLinkButton from '@/lib/components/page/CopyLinkButton.svelte'
  import LinkActionSheet from '@/lib/components/page/LinkActionSheet.svelte'
  import { watchLongPress } from '@/lib/components/page/longPress'
  import LinkLayoutChoice from '@/lib/components/page/LinkLayoutChoice.svelte'
  import ReferencePicker from '@/lib/components/page/ReferencePicker.svelte'

  const BUBBLE_MENU_KEY = 'richTextBubbleMenu'

  const PENCIL_ICON = iconMarkup('pencil', { size: 12 })

  const DocumentReference = DocumentReferenceNode.extend({
    addNodeView() {
      return ({ node, getPos }) => {
        const dom = document.createElement('span')
        dom.className = 'document-reference'
        const label = document.createElement('span')
        label.className = 'document-reference-label'
        dom.appendChild(label)
        let currentNode = node
        let tooltip: HTMLDivElement | null = null
        let updateTooltip: ((current: typeof node) => void) | null = null
        let showTooltipForTouch: (() => void) | null = null
        let removeOutsideListener: (() => void) | null = null
        let lastPointerType = ''
        let pointerDown: { x: number; y: number } | null = null
        let hideTimer: ReturnType<typeof setTimeout> | null = null
        const referenceTitle = (current: typeof node): string => {
          const id =
            typeof current.attrs[REF_DOC_ATTR] === 'string' ? current.attrs[REF_DOC_ATTR] : ''
          const option = referenceOptions.find((entry) => entry.id === id)
          return (
            option?.title ||
            (typeof current.attrs.label === 'string'
              ? current.attrs.label
              : '') ||
            'Document'
          )
        }
        const referenceMeta = (current: typeof node): string => {
          const property =
            typeof current.attrs[REF_PROPERTY_ATTR] === 'string'
              ? current.attrs[REF_PROPERTY_ATTR]
              : ''
          if (property !== '' && property !== 'title') {
            return `Property · ${property}`
          }
          const section =
            typeof current.attrs[REF_SECTION_ATTR] === 'string'
              ? current.attrs[REF_SECTION_ATTR]
              : ''
          return section === '' ? 'Page' : `Section · ${section}`
        }
        if (!readOnly) {
          tooltip = document.createElement('div')
          tooltip.className = 'document-reference-tooltip'
          tooltip.contentEditable = 'false'
          const tooltipOpen = document.createElement('button')
          tooltipOpen.type = 'button'
          tooltipOpen.className = 'document-reference-tooltip-open'
          const tooltipDoc = document.createElement('span')
          tooltipDoc.className = 'document-reference-tooltip-doc'
          const tooltipMeta = document.createElement('span')
          tooltipMeta.className = 'document-reference-tooltip-meta'
          tooltipOpen.appendChild(tooltipDoc)
          tooltipOpen.appendChild(tooltipMeta)
          const tooltipEdit = document.createElement('button')
          tooltipEdit.type = 'button'
          tooltipEdit.className = 'document-reference-edit'
          tooltipEdit.innerHTML = PENCIL_ICON
          tooltip.appendChild(tooltipOpen)
          tooltip.appendChild(tooltipEdit)
          document.body.appendChild(tooltip)
          updateTooltip = (current: typeof node) => {
            const title = referenceTitle(current)
            const meta = referenceMeta(current)
            tooltipDoc.textContent = title
            tooltipMeta.textContent = meta
            tooltipOpen.setAttribute(
              'aria-label',
              `Open reference to ${title} (${meta})`,
            )
            tooltipEdit.setAttribute(
              'aria-label',
              `Edit reference to ${title} (${meta})`,
            )
          }
          const positionTooltip = () => {
            if (!tooltip) return
            const rect = dom.getBoundingClientRect()
            tooltip.classList.add('visible')
            tooltip.style.visibility = 'hidden'
            const width = tooltip.offsetWidth
            const height = tooltip.offsetHeight
            let left = rect.left
            if (left + width > window.innerWidth - 8) {
              left = window.innerWidth - width - 8
            }
            left = Math.max(8, left)
            let top = rect.bottom + 6
            if (top + height > window.innerHeight - 8) {
              top = rect.top - height - 6
            }
            top = Math.max(8, top)
            tooltip.style.left = `${left}px`
            tooltip.style.top = `${top}px`
            tooltip.style.visibility = ''
          }
          const showTooltip = () => {
            if (!tooltip) return
            if (referenceOpen || dom.classList.contains('reference-redacted')) return
            if (hideTimer) {
              clearTimeout(hideTimer)
              hideTimer = null
            }
            updateTooltip?.(currentNode)
            positionTooltip()
          }
          showTooltipForTouch = showTooltip
          const scheduleHide = () => {
            if (hideTimer) clearTimeout(hideTimer)
            hideTimer = setTimeout(() => {
              hideTimer = null
              tooltip?.classList.remove('visible')
            }, 180)
          }
          const editReference = (event: MouseEvent) => {
            event.preventDefault()
            event.stopPropagation()
            const position = getPos?.()
            if (typeof position !== 'number') return
            hideReferenceTooltips()
            dom.dispatchEvent(
              new CustomEvent('planrs-edit-reference', {
                bubbles: true,
                detail: {
                  position,
                  clientX: event.clientX,
                  clientY: event.clientY,
                },
              }),
            )
          }
          const openReference = (event: MouseEvent) => {
            event.preventDefault()
            event.stopPropagation()
            const target = referenceTarget(currentNode)
            if (!target.docId || !onOpenReference) {
              editReference(event)
              return
            }
            hideReferenceTooltips()
            onOpenReference(target.docId, target.section, target.property)
          }
          const hideIfOutside = (event: PointerEvent) => {
            if (!tooltip?.classList.contains('visible')) return
            const target = event.target as HTMLElement | null
            if (target && (dom.contains(target) || tooltip.contains(target))) {
              return
            }
            tooltip.classList.remove('visible')
          }
          tooltipOpen.addEventListener('mousedown', (event) =>
            event.preventDefault(),
          )
          tooltipEdit.addEventListener('mousedown', (event) =>
            event.preventDefault(),
          )
          tooltipOpen.addEventListener('click', openReference)
          tooltipEdit.addEventListener('click', editReference)
          dom.addEventListener('mouseenter', showTooltip)
          dom.addEventListener('mouseleave', scheduleHide)
          tooltip.addEventListener('mouseenter', showTooltip)
          tooltip.addEventListener('mouseleave', scheduleHide)
          document.addEventListener('pointerdown', hideIfOutside)
          removeOutsideListener = () =>
            document.removeEventListener('pointerdown', hideIfOutside)
        }
        function referenceTarget(current: typeof node) {
          return {
            docId: isDocumentId(current.attrs[REF_DOC_ATTR]) ? current.attrs[REF_DOC_ATTR] : null,
            section: typeof current.attrs[REF_SECTION_ATTR] === 'string' ? current.attrs[REF_SECTION_ATTR] : null,
            property: typeof current.attrs[REF_PROPERTY_ATTR] === 'string' ? current.attrs[REF_PROPERTY_ATTR] : null,
          }
        }
        const render = (current: typeof node) => {
          currentNode = current
          storedReferenceLabels.set(
            label,
            typeof current.attrs.label === 'string' ? current.attrs.label : '',
          )
          const refKey = `${current.attrs[REF_DOC_ATTR] ?? ''}|${current.attrs[REF_SECTION_ATTR] ?? ''}|${current.attrs[REF_PROPERTY_ATTR] ?? ''}`
          const resolved = referenceValues[refKey]
          const isOffline = resolved === OFFLINE_REFERENCE
          const isRedacted = resolved === REDACTED_REFERENCE
          dom.classList.toggle('reference-redacted', isRedacted)
          dom.classList.toggle('reference-offline', isOffline)
          if (isRedacted) dom.setAttribute('title', REDACTED_REASON)
          else if (isOffline) dom.setAttribute('title', OFFLINE_REASON)
          showReferenceLabel(
            label,
            isOffline ? 'offline' : isRedacted ? 'redacted' : 'normal',
          )
          updateTooltip?.(current)
          for (const [name, value] of [
            ['data-doc-ref', current.attrs[REF_DOC_ATTR]],
            ['data-doc-section', current.attrs[REF_SECTION_ATTR]],
            ['data-doc-property', current.attrs[REF_PROPERTY_ATTR]],
          ] as const) {
            if (typeof value === 'string' && value !== '') {
              dom.setAttribute(name, value)
            } else {
              dom.removeAttribute(name)
            }
          }
        }
        render(node)
        dom.addEventListener('pointerdown', (event) => {
          lastPointerType = event.pointerType
          pointerDown = { x: event.clientX, y: event.clientY }
        })
        dom.addEventListener('click', (event) => {
          // FR-EDITOR-060: References are selectable text. A drag across text
          // must keep the selection instead of navigating, while a single click
          // on an atom (whose ProseMirror NodeSelection is non-collapsed)
          // navigates cleanly.
          const hadPointerDown = pointerDown !== null
          const dragged =
            pointerDown !== null &&
            Math.hypot(
              event.clientX - pointerDown.x,
              event.clientY - pointerDown.y,
            ) > 5
          pointerDown = null
          const selection = window.getSelection()
          if (
            dragged ||
            !selectionCoversOnlyAtom(selection, dom, hadPointerDown && !dragged)
          ) {
            event.preventDefault()
            event.stopPropagation()
            return
          }
          event.preventDefault()
          event.stopPropagation()
          const coarsePointer =
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(hover: none), (pointer: coarse)').matches
          const touch =
            lastPointerType !== '' ? lastPointerType === 'touch' : coarsePointer
          lastPointerType = ''
          if (touch && showTooltipForTouch) {
            showTooltipForTouch()
            return
          }
          const { docId, section: docSection, property: docProperty } =
            referenceTarget(currentNode)
          if (!docId) return
          if (onOpenReference) {
            onOpenReference(docId, docSection, docProperty)
            return
          }
          if (readOnly) return
          const position = getPos?.()
          if (typeof position !== 'number') return
          hideReferenceTooltips()
          dom.dispatchEvent(
            new CustomEvent('planrs-edit-reference', {
              bubbles: true,
              detail: {
                position,
                clientX: event.clientX,
                clientY: event.clientY,
              },
            }),
          )
        })
        return {
          dom,
          update: (next) => {
            if (next.type !== node.type) return false
            render(next)
            return true
          },
          destroy: () => {
            if (hideTimer) clearTimeout(hideTimer)
            removeOutsideListener?.()
            tooltip?.remove()
          },
        }
      }
    },
  })

  const UserMention = UserMentionNode.extend({
    addNodeView() {
      return ({ node }) => {
        const dom = document.createElement('span')
        dom.className = 'user-mention'
        dom.contentEditable = 'false'
        const render = (current: typeof node) => {
          const id =
            typeof current.attrs[MENTION_USER_ATTR] === 'string' ? current.attrs[MENTION_USER_ATTR] : ''
          const label =
            typeof current.attrs.label === 'string' ? current.attrs.label : ''
          const username = users.find((user) => user.id === id)?.username
          dom.textContent = `@${username || label || 'user'}`
          if (id === '') dom.removeAttribute('data-user-id')
          else dom.setAttribute('data-user-id', id)
        }
        render(node)
        return {
          dom,
          update: (next) => {
            if (next.type !== node.type) return false
            render(next)
            return true
          },
        }
      }
    },
  })

  function collaborationSchemaExtensions(flow = false, heading = flow) {
    return editorSchemaExtensions({ flow, heading })
  }

  /**
   * Parse one section's stored HTML without wrapping it in a flowSection.
   * Page text can hold native headings even though the section itself is a
   * text block, so this parser must keep heading nodes.
   */
  function flowContentExtensions() {
    return collaborationSchemaExtensions(false, true)
  }

  function hardBreakFillDecorations(doc: ProseMirrorNode): DecorationSet {
    const decorations: Decoration[] = []
    doc.descendants((node, position) => {
      if (!node.isTextblock) return
      if (node.lastChild?.type.name !== 'hardBreak') return false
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

  const HardBreakFill = Extension.create({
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
  const OpaqueInlineMarks = Extension.create({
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
                (node.type.name === REF_NODE ||
                  node.type.name === MENTION_NODE)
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

  async function seedCollaborationFragment(
    config: CollaborationConfig,
    content: string | Record<string, unknown>,
    flow = false,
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
    const seedSchema = editor?.state.schema ?? getSchema(extensions)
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
  function selectionAwareness(
    awareness: Awareness,
    scope: string,
  ): Awareness {
    const stateFor = (
      state: Record<string, unknown>,
    ): Record<string, unknown> => {
      const report = normalizeSelectionReport(state[SELECTION_FIELD])
      const parts = report
        ? report.parts
            .map((part) => ({ part, payload: editorPartPayload(part) }))
            .filter(
              (entry): entry is {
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
            part.block === topBlock &&
            editorPartPayload(part)?.scope === scope,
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
            const owners = new Map<
              string,
              { client: number; updated: number }
            >()
            for (const [client, state] of entries) {
              if (client === target.clientID) continue
              const value = state as Record<string, unknown>
              const member = awarenessMemberKey(value.user)
              if (member === '') continue
              const report = normalizeSelectionReport(
                value[SELECTION_FIELD],
              )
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
      if (
        node.type.name !== REF_NODE &&
        node.type.name !== MENTION_NODE
      ) {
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
      const part = editorTextPart(
        ystate,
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
      const endPoint = bounds.comparePoint(
        range.endContainer,
        range.endOffset,
      )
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
            tr.getMeta(pluginKey) as
              | { awarenessUpdated?: boolean }
              | undefined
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
        decorations: (state) =>
          pluginKey.getState(state) ?? DecorationSet.empty,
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

  function collaborationCaret(config: CollaborationConfig, flow: boolean) {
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

  interface ReferenceSelection {
    id: DocumentId
    section: string | null
    property: string | null
  }

  interface CollaborationConfig {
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

  /** A writer's edit of the editor's content, as `onedit` reports it. */
  interface RichTextEdit {
    json: JSONContent
    text: string
    anchor: number
    head: number
    focused: boolean
  }

  interface Props {
    value: string
    /**
     * Content given as an editor document instead of `value`, for a
     * read-only view of another page's text (FR-SECTION-079). It replaces
     * the content whenever it changes. Ignored with `collaboration` or flow
     * sections.
     */
    doc?: JSONContent | null
    placeholder?: string
    ariaLabel?: string
    compact?: boolean
    inlineOnly?: boolean
    singleLine?: boolean
    readOnly?: boolean
    nativeSelection?: boolean
    collaboration?: CollaborationConfig | null
    referenceOptions?: ReferenceDocumentOption[]
    users?: MentionUser[]
    currentUser?: MentionUser | null
    onDocumentReferencePick?: (option: ReferenceDocumentOption) => void
    onOpenReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void
    onOpenUser?: (id: UserId) => void
    referenceValueResolver?: (
      id: DocumentId,
      section: string,
    ) => Promise<string>
    referencePropertyValueResolver?: (
      id: DocumentId,
      property: string,
    ) => Promise<string>
    loadReferenceTarget?: (
      id: DocumentId,
    ) => Promise<ReferenceTargetDetails>
    referenceValues?: Record<string, string>
    /**
     * Render one editor for several text/heading sections. Section boundaries
     * become virtual top-level nodes instead of separate contenteditables.
     */
    flowSections?: FlowSectionInput[] | null
    /** Bumped by the app when an undo made the section list authoritative. */
    flowRevision?: number
    /**
     * Page chrome for opaque sections. The page root mounts the page's own
     * Svelte block, drop slot, and new-section draft inside the NodeViews, so
     * one editable root keeps the existing controls without mirroring their
     * content into the document.
     */
    sectionContext?: PageSectionHostContext | null
    onreferenceschange?: (
      references: ReferenceSelection[],
      sectionId?: string,
    ) => void
    onEnterAtEnd?: (sectionId?: string) => void
    /**
     * Enter in a single-line editor. Return `'keep'` to leave focus and
     * content as they are, `'clear'` to empty the editor and keep focus for
     * the next value, or nothing to blur as before.
     */
    onEnter?: (html: string) => 'keep' | 'clear' | undefined
    onNavigateSection?: (
      direction: 'previous' | 'next',
      sectionId?: string,
    ) => void
    sectionCommands?: readonly SectionCommand[]
    onSectionCommand?: (
      commandId: SectionCommandId,
      html: string,
      sectionId?: string,
      /**
       * Page editor only: add the command's block at the caret as one step
       * of this editor's history, as a paste adds blocks (FR-SECTION-075).
       * Null when this editor is not bound to a page document.
       */
      insert?: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
        inside?: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => (() => void) | undefined
    onFlowSectionsChange?: (sections: SerializedFlowSection[]) => void
    /** The caret left an empty trailing flow section; the app may drop it. */
    onDiscardEmptySection?: (sectionId: string) => void
    /**
     * Backspace at the start of an empty text section. Return true when the
     * section was above another one and the app removed it.
     */
    onBackspaceEmptySection?: (sectionId: string) => boolean
    /**
     * Backspace was pressed in this editor while it holds nothing. Return true
     * when the owner handled it, for example by removing the empty entry.
     */
    onBackspaceEmpty?: () => boolean
    /**
     * A deletion or type-over spanned sections and wholly covered these. The
     * app removes them and returns a callback that puts them back.
     */
    onRemoveCoveredSections?: (
      sections: SerializedFlowSection[],
      /**
       * `placeholder`: the sections were the whole page, and the editor put
       * one empty text section with this id in their place.
       * `recorded`: the editor removes the sections itself, as one step of
       * its history; the answer is only whether it may.
       */
      options?: { placeholder?: string; recorded?: boolean },
    ) => (() => void) | boolean | undefined
    onFlowBlur?: (sections: SerializedFlowSection[]) => void
    onchange?: (html: string) => void
    /**
     * A writer's edit of the content, never a remote change or `value`
     * shown again, reported once an IME composition has ended, with the
     * content, its plain text, the selection, and whether the editor held
     * focus (FR-CHECK-081: the first edit of a label still in its field).
     */
    onedit?: (edit: RichTextEdit) => void
    /**
     * Focus the editor at this selection once its shared text is first
     * shown: an editor that takes over from another, at its caret.
     */
    initialSelection?: { anchor: number; head: number } | null
    onfocus?: () => void
    onblur?: (html: string) => void
    /** A copied checklist payload should recreate entries instead of text. */
    /**
     * Page editor only: a paste carried a run of page blocks. `sectionId` is
     * the block holding the caret and `empty` says it has no content.
     */
    onpastepage?: (
      blocks: PageClipboardBlock[],
      target: { sectionId: string; empty: boolean },
      /**
       * Add sections after the target as one step of this editor's history,
       * together with their entries (`blocks`) in the page's block list
       * (DR-0026) and the blocks inside them (`inside`: a pasted checklist's
       * entries, DR-0060). `replaceEmpty` removes the target if it is still
       * an empty text section. Null when this editor is not bound to a page
       * document.
       */
      insert: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
        inside?: readonly NewPageBlock[],
      ) => { replaced: boolean } | null,
    ) => void
    onpastechecklist?: (
      entries: ChecklistClipboardEntry[],
      sectionId?: string,
    ) => void
    /**
     * Page editor only (FR-IMAGE-002, FR-IMAGE-003): a paste without plain
     * text, or a drop onto the text, carried image files. `target` and
     * `insert` are as for `onpastepage`; a drop first puts the caret at the
     * drop point.
     */
    onpastefiles?: (
      files: File[],
      target: { sectionId: string; empty: boolean },
      insert: (
        sections: FlowSectionInput[],
        blocks: readonly object[],
        replaceEmpty: boolean,
      ) => { replaced: boolean } | null,
    ) => void
    /**
     * Page editor only (FR-LINK-001, FR-LINK-021): the editor put link block
     * `id` in the page, as one step of its history, in place of the text
     * section `replaced` when it took one away. Without it, links stay links.
     */
    onlinkblockadded?: (id: string, replaced: string | null) => void
    /** Exposes range serialization for a parent that owns several editors. */
    onselectionhandle?: (handle: RichTextSelectionHandle | null) => void
  }

  let {
    value,
    doc = null,
    placeholder = '',
    ariaLabel = 'Rich text',
    compact = false,
    inlineOnly = false,
    singleLine = false,
    readOnly = false,
    nativeSelection = false,
    collaboration = null,
    referenceOptions = [],
    users = [],
    currentUser = null,
    onDocumentReferencePick,
    onOpenReference,
    onOpenUser,
    referenceValueResolver,
    referencePropertyValueResolver,
    loadReferenceTarget,
    referenceValues = {},
    flowSections = null,
    flowRevision = 0,
    sectionContext = null,
    onreferenceschange,
    onEnterAtEnd,
    onEnter,
    onNavigateSection,
    sectionCommands = SECTION_COMMANDS,
    onSectionCommand,
    onFlowSectionsChange,
    onDiscardEmptySection,
    onBackspaceEmptySection,
    onBackspaceEmpty,
    onRemoveCoveredSections,
    onFlowBlur,
    onchange,
    onedit,
    initialSelection = null,
    onfocus,
    onblur,
    onpastepage,
    onpastechecklist,
    onpastefiles,
    onlinkblockadded,
    onselectionhandle,
  }: Props = $props()

  const flowMode = $derived(flowSections !== null)
  let pendingFlowValue: FlowSectionInput[] | null = null
  // Set while a slash-command undo is removing a section this editor inserted.
  // A normal external update may not prune section nodes (a remote insertion
  // can arrive in the document before its page_blocks entry), but undoing
  // our own command is authoritative.
  let allowFlowPrune = false
  let lastFlowRevision = 0
  let lastSelectionSection: string | null = null
  // Set while a Backspace deletion has already asked the app to remove the
  // section, so leaving it does not also trigger the empty-last-section discard.
  let suppressEmptySectionDiscard = false
  let lastFlowSignature = ''
  let lastSectionReferenceKeys = new Map<string, string>()

  const TEXT_COLORS = [
    { name: 'Gray', value: '#787774' },
    { name: 'Brown', value: '#9f6b53' },
    { name: 'Orange', value: '#d9730d' },
    { name: 'Yellow', value: '#cb912f' },
    { name: 'Green', value: '#448361' },
    { name: 'Blue', value: '#337ea9' },
    { name: 'Purple', value: '#9065b0' },
    { name: 'Pink', value: '#c14c8a' },
    { name: 'Red', value: '#d44c47' },
  ]

  let editorElement = $state<HTMLDivElement | null>(null)
  let rootElement = $state<HTMLDivElement | null>(null)
  let toolbarElement = $state<HTMLDivElement | null>(null)
  let editor: Editor | null = null
  let bubbleMenuVisible = false
  let bubblePluginAttached = false
  let pendingBubbleShow: { flip: boolean } | null = null
  let revisionBumpQueued = false
  // Floating UI flips the toolbar below the selection when there is no room
  // above. A selection that grows upward out of an opaque widget must keep the
  // toolbar above its top edge, so flipping is disabled for that range only.
  let bubbleFlipAllowed = true
  const bubbleMenuController: RichTextBubbleMenuController = {
    hide: () => {
      if (!editor || !bubbleMenuVisible || !bubblePluginAttached) return
      editor.view.dispatch(editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'hide'))
    },
  }
  let ready = $state(false)
  let revision = $state(0)
  let colorOpen = $state(false)
  let colorBelow = $state(false)
  /** FR-EDITOR-045: the text alignment menu of the toolbar is open. */
  let alignOpen = $state(false)
  let alignBelow = $state(false)
  let linkBelow = $state(false)
  let alignToggle = $state<HTMLButtonElement | null>(null)
  /** Per editor: a page has several toolbars, each with its own menu. */
  const alignUid = $props.id()
  const alignMenuId = `${alignUid}-align`
  /**
   * FR-EDITOR-048: the shared text holds what this build's schema cannot
   * represent. The editor then writes nothing and accepts no edit, for good.
   */
  let schemaBlocked = $state(false)
  const isLocked = (): boolean => readOnly || schemaBlocked
  const locked = $derived(readOnly || schemaBlocked)
  // FR-EDITOR-067: mount read-only editors without editing-only extensions;
  // upgrade once in place if `readOnly` dynamically transitions to false.
  let writableSession = $state(untrack(() => !readOnly))
  // FR-EDITOR-068: compact / inline-only editors (such as checklist rows)
  // defer mounting `.rich-text-toolbar` and `BubbleMenuPlugin` until focused
  // or hosting an active selection gesture.
  let toolbarRequested = $state(false)
  const mountToolbar = $derived(
    ready &&
      !locked &&
      writableSession &&
      (!(compact || inlineOnly) || toolbarRequested),
  )
  const schemaNoteId = `${alignUid}-schema-note`
  /**
   * Whether the text holds something this build does not know (a newer
   * build wrote it), or only an arrangement of known content the schema
   * refuses, as two people's edits can leave: a body with no block at all.
   */
  let schemaBlockUnknown = $state(true)
  const SCHEMA_BLOCKED_NOTICE =
    'This page was edited with a newer version of the app. Reload to update.'
  const ARRANGEMENT_BLOCKED_NOTICE =
    'This text cannot be edited as it is now. Reload the page to continue.'

  function blockUnknownSchema(unknown = true): void {
    if (schemaBlocked) return
    schemaBlocked = true
    schemaBlockUnknown = unknown
    editor?.setEditable(false, false)
    collaboration?.onSchemaBlocked?.()
    showError(unknown ? SCHEMA_BLOCKED_NOTICE : ARRANGEMENT_BLOCKED_NOTICE)
  }

  /**
   * FR-EDITOR-048: once blocked, only the Yjs binding's own renders change
   * the document. Anything else (a command, an appended transaction) would
   * be written back over the content this build cannot represent.
   */
  const SchemaBlockGuard = Extension.create({
    name: 'schemaBlockGuard',
    addProseMirrorPlugins() {
      return [
        new Plugin({
          filterTransaction: (transaction) =>
            !schemaBlocked ||
            !transaction.docChanged ||
            transaction.getMeta(ySyncPluginKey) !== undefined,
        }),
      ]
    },
  })
  // FR-CHECK-082 (DR-0068 5d-1): once the element this editor binds is
  // removed (another person removed its label), the editor takes no
  // transaction at all, not even a blur's: the binding would write what it
  // shows into the removed element. Its owner unmounts it next.
  let boundUnitRemoved = false
  const BoundUnitGuard = Extension.create({
    name: 'boundUnitGuard',
    addProseMirrorPlugins() {
      return [new Plugin({ filterTransaction: () => !boundUnitRemoved })]
    },
  })

  /** Whether `unit`, or an element holding it, has been removed. */
  function unitRemoved(unit: Y.XmlElement): boolean {
    let item: Y.Item | null = unit._item
    while (item) {
      if (item.deleted) return true
      const parent: unknown = item.parent
      item = parent instanceof Y.AbstractType ? parent._item : null
    }
    return false
  }
  let linkOpen = $state(false)
  let linkLabel = $state('')
  let linkUrl = $state('')
  let referenceOpen = $state(false)
  let referenceStage = $state<'document' | 'section'>('document')
  let referenceQuery = $state('')
  let referenceStart = $state<number | null>(null)
  let referenceEnd = $state<number | null>(null)
  let referenceAnchor = $state<{
    left: number
    right: number
    top: number
    bottom: number
  } | null>(null)
  let referenceIndex = $state(0)
  let referenceDoc = $state<ReferenceDocumentOption | null>(null)
  let referenceSectionIndex = $state(0)
  let referenceFallbackSection = $state<string | null>(null)
  let referenceFallbackProperty = $state<string | null>(null)
  let referenceLoading = $state(false)
  let referenceEditing = $state(false)
  let referenceLoadError = $state('')
  let referenceLoadToken = 0
  let referenceDetails = $state<ReferenceTargetDetails | null>(null)
  let mentionOpen = $state(false)
  let mentionQuery = $state('')
  let mentionStart = $state<number | null>(null)
  let mentionIndex = $state(0)
  let mentionPosition = $state({ x: 0, y: 0 })
  let mentionAnchor = $state<{
    left: number
    right: number
    top: number
    bottom: number
  } | null>(null)
  let mentionPickerElement = $state<HTMLDivElement | null>(null)
  let slashOpen = $state(false)
  let slashQuery = $state('')
  let slashStart = $state<number | null>(null)
  let slashIndex = $state(0)
  let slashPosition = $state({ x: 0, y: 0 })
  let slashAnchor = $state<{
    left: number
    right: number
    top: number
    bottom: number
  } | null>(null)
  let slashPickerElement = $state<HTMLDivElement | null>(null)
  // A slash command is the last action, so Ctrl+Z takes it back: restore the
  // typed text and let the app remove the block it inserted. Cleared by the
  // next edit so later undo gestures keep their normal meaning.
  let commandUndo: {
    sectionId: string | null
    from: number
    text: string
    cancel: () => void
  } | null = null
  // A cross-section deletion also removed whole sections through the app.
  // Those are not in the editor's history, so the next Ctrl+Z restores them
  // along with the text. Cleared by the next edit.
  let coveredSectionsUndo: (() => void) | null = null
  // True while a mousedown on this editor's own text is being handled.
  let pointerPlacingSelection = false
  let lastReferenceIds = ''
  let syncing = false
  let pendingExternalValue: string | null = null
  // The `doc` the editor shows; content is only replaced when it changes.
  let appliedDoc: JSONContent | null = null
  // Whether the writer changed the content since the editor took focus.
  let editedSinceFocus = false
  let bubblePointerDown = false
  // True while Shift is held, so a selection that is still being extended
  // with Shift+Arrow or Shift+click does not raise the toolbar.
  let bubbleShiftDown = false

  function isActive(name: string): boolean {
    revision
    return editor?.isActive(name) ?? false
  }

  function isHeading(level: number): boolean {
    revision
    return editor?.isActive(HEADING_NODE, { level }) ?? false
  }

  function currentColor(): string {
    revision
    return editor?.getAttributes('textStyle').color ?? ''
  }

  // FR-SECTION-051: this editor's history is one of several on the page. The
  // shared timeline is told whenever it gains or loses a step, so undo walks
  // every editor and the page history in the order the changes were made.
  const historyOwner = {}
  let historyUndoDepth = 0
  let historyRedoDepth = 0

  function historyDepths(current: Editor): [number, number] {
    const manager = yUndoPluginKey.getState(current.state)?.undoManager
    if (manager) return [manager.undoStack.length, manager.redoStack.length]
    return [undoDepth(current.state), redoDepth(current.state)]
  }

  // `onedit`: an edit made while an IME composition is open is reported
  // once the composition has ended, never with half-composed text.
  let editPending = false

  function reportEdit(current: Editor): void {
    editPending = false
    if (!onedit || schemaBlocked || current.isDestroyed) return
    const { anchor, head } = current.state.selection
    onedit({
      json: current.getJSON(),
      text: current.getText(),
      anchor,
      head,
      focused: current.isFocused,
    })
  }

  function focusInitialSelection(): void {
    const current = editor
    if (!current || current.isDestroyed || !initialSelection) return
    // Tiptap's `setTextSelection` clamps both ends into the content.
    current
      .chain()
      .focus()
      .setTextSelection({ from: initialSelection.anchor, to: initialSelection.head })
      .run()
  }

  function stepOwnHistory(direction: 'undo' | 'redo'): void {
    // FR-EDITOR-048: the history writes to the shared text past the editor.
    if (!editor || schemaBlocked) return
    if (direction === 'undo') editor.commands.undo()
    else editor.commands.redo()
    trackHistory(editor)
  }

  function trackHistory(current: Editor): void {
    const [undoNow, redoNow] = historyDepths(current)
    if (!pageUndoTimeline.replaying) {
      if (
        undoNow === historyUndoDepth + 1 &&
        redoNow === historyRedoDepth - 1
      ) {
        pageUndoTimeline.moved(historyOwner, 'redo')
      } else if (undoNow > historyUndoDepth) {
        for (let step = historyUndoDepth; step < undoNow; step += 1) {
          pageUndoTimeline.record(historyOwner, stepOwnHistory)
        }
      } else {
        for (let step = undoNow; step < historyUndoDepth; step += 1) {
          pageUndoTimeline.moved(historyOwner, 'undo')
        }
      }
    }
    historyUndoDepth = undoNow
    historyRedoDepth = redoNow
  }

  function canUndo(): boolean {
    revision
    const can = editor?.can() as { undo?: () => boolean } | undefined
    return typeof can?.undo === 'function' ? can.undo() : false
  }

  function canRedo(): boolean {
    revision
    const can = editor?.can() as { redo?: () => boolean } | undefined
    return typeof can?.redo === 'function' ? can.redo() : false
  }

  function scheduleRevisionBump(): void {
    if (
      !editor ||
      editor.isDestroyed ||
      !bubblePluginAttached ||
      (!bubbleMenuVisible && !linkOpen && !colorOpen && !alignOpen)
    ) {
      return
    }
    if (revisionBumpQueued) return
    revisionBumpQueued = true
    queueMicrotask(() => {
      revisionBumpQueued = false
      if (!editor || editor.isDestroyed || !bubblePluginAttached) return
      revision += 1
    })
  }

  function activateToolbarSync(): void {
    if (!ready || readOnly || schemaBlocked || !writableSession) return
    if (!(compact || inlineOnly) || toolbarRequested) return
    try {
      flushSync(() => {
        toolbarRequested = true
      })
    } catch {
      toolbarRequested = true
    }
  }

  function scheduleToolbarRelease(): void {
    if (
      !editor ||
      editor.isDestroyed ||
      !(compact || inlineOnly) ||
      !toolbarRequested
    ) {
      return
    }
    queueMicrotask(() => {
      if (
        !editor ||
        editor.isDestroyed ||
        !(compact || inlineOnly) ||
        !toolbarRequested ||
        bubbleMenuVisible ||
        bubblePointerDown ||
        bubbleShiftDown ||
        linkOpen ||
        colorOpen ||
        alignOpen ||
        editor.isFocused ||
        (toolbarElement?.contains(document.activeElement) ?? false) ||
        crossEditorSelectionRange() !== null
      ) {
        return
      }
      toolbarRequested = false
    })
  }

  function setBubbleFlip(allowed: boolean): void {
    if (!editor || !bubblePluginAttached || bubbleFlipAllowed === allowed) return
    bubbleFlipAllowed = allowed
    editor.view.dispatch(
      editor.state.tr.setMeta(BUBBLE_MENU_KEY, {
        type: 'updateOptions',
        options: { options: { flip: allowed ? {} : false } },
      }),
    )
  }

  function requestBubbleShow(flipAllowed: boolean): void {
    if (!editor || isLocked()) return
    activateToolbarSync()
    if (!bubblePluginAttached) {
      pendingBubbleShow = { flip: flipAllowed }
      return
    }
    setBubbleFlip(flipAllowed)
    editor.view.dispatch(
      editor.state.tr.setMeta(
        BUBBLE_MENU_KEY,
        bubbleMenuVisible ? 'updatePosition' : 'show',
      ),
    )
  }

  function run(action: (current: Editor) => void): void {
    if (!editor) return
    action(editor)
    if (bubblePluginAttached) revision += 1
  }

  /**
   * Caret positions at the start of the first and end of the last text block.
   * In flow mode `doc.content.size - 1` points at the virtual section's end,
   * not the last line, which made arrow navigation miss the boundary and let
   * ProseMirror place a gap cursor below the section.
   */
  function documentTextBounds(doc: ProseMirrorNode): {
    first: number
    last: number
  } {
    let first: number | null = null
    let last = doc.content.size
    doc.descendants((node, position) => {
      if (!node.isTextblock) return true
      if (first === null) first = position + 1
      last = position + node.nodeSize - 1
      return false
    })
    return { first: first ?? 1, last: Math.max(1, last) }
  }

  /**
   * Build a text selection only when both endpoints sit inside a text block.
   * A DOM range or a section-boundary position can resolve to a section node,
   * and `TextSelection.create` warns (and misplaces the caret) in that case.
   */
  function inlineTextSelection(
    doc: ProseMirrorNode,
    from: number,
    to = from,
  ): TextSelection | null {
    if (from < 0 || to < from || to > doc.content.size) return null
    const start = doc.resolve(from)
    const end = doc.resolve(to)
    if (!start.parent.inlineContent || !end.parent.inlineContent) return null
    return TextSelection.create(doc, from, to)
  }

  function focusInput(node: HTMLInputElement): void {
    node.focus()
    node.select()
  }

  function setTextColor(value: string): void {
    run((current) => current.chain().focus().setColor(value).run())
    colorOpen = false
  }

  function resetTextColor(): void {
    run((current) => current.chain().focus().unsetColor().run())
    colorOpen = false
  }

  /** FR-EDITOR-045: the alignment of the selection's first paragraph. */
  function currentTextAlign(): TextAlignChoice {
    revision
    return editor ? selectionTextAlign(editor.state) : 'left'
  }

  /** FR-EDITOR-045: open toolbar sub-popovers above unless near top edge. */
  function shouldOpenToolbarPopoverBelow(minSpaceAbove: number): boolean {
    const rect = toolbarElement?.getBoundingClientRect()
    return rect !== undefined && rect.top < minSpaceAbove
  }

  /** FR-EDITOR-045: align what the selection touches and close the menu. */
  function applyTextAlign(value: TextAlignChoice): void {
    run((current) => current.chain().focus().setTextAlign(value).run())
    alignOpen = false
  }

  function alignChoiceLabel(choice: (typeof TEXT_ALIGN_CHOICES)[number]): string {
    return choice.value === 'center' ? 'Align center' : choice.label
  }

  function isValidLinkInput(value: string): boolean {
    const trimmed = value.trim()
    if (trimmed === '' || /\s/.test(trimmed)) return false
    if (trimmed.startsWith('#') || trimmed.startsWith('/')) return true
    if (/^(javascript|data|vbscript):/i.test(trimmed)) return false
    const normalized = normalizeLinkHref(trimmed)
    if (normalized === '' || !safeLinkHref(normalized)) return false
    if (
      !/^(https?:\/\/|mailto:|tel:|sms:|ftp:\/\/|ftps:\/\/)/i.test(trimmed) &&
      !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed) &&
      !/^\+?[\d\s().-]{6,}$/.test(trimmed)
    ) {
      // Bare hostnames must look like a domain or localhost.
      const host = trimmed.split(/[/?#]/, 1)[0] ?? ''
      if (host !== 'localhost' && !host.includes('.')) return false
    }
    return true
  }

  function normalizeLinkHref(value: string): string {
    const text = value.trim()
    if (text === '') return ''
    if (/^(https?:\/\/|mailto:|tel:|sms:|ftp:\/\/|ftps:\/\/)/i.test(text)) {
      return text
    }
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) return `mailto:${text}`
    if (/^\+?[\d\s().-]{6,}$/.test(text)) {
      return `tel:${text.replace(/[^\d+]/g, '')}`
    }
    return `https://${text}`
  }

  /**
   * Links parsed from pasted HTML or a custom clipboard payload must not be
   * able to run a script when the user opens them. This mirrors the protocols
   * the Link extension allows by default.
   */
  function safeLinkHref(href: string): boolean {
    const value = href.trim()
    if (value === '' || value.startsWith('#') || value.startsWith('/')) {
      return true
    }
    try {
      const url = new URL(value, window.location.href)
      return [
        'http:',
        'https:',
        'mailto:',
        'tel:',
        'sms:',
        'ftp:',
        'ftps:',
      ].includes(url.protocol)
    } catch {
      return false
    }
  }

  function pastedLinkHref(value: string): string | null {
    const text = value.trim()
    if (text === '') return null
    if (/^(https?:\/\/|mailto:|tel:|sms:|ftp:\/\/|ftps:\/\/)/i.test(text)) {
      return text
    }
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) return `mailto:${text}`
    if (/^\+?[\d\s().-]{6,}$/.test(text)) {
      return `tel:${text.replace(/[^\d+]/g, '')}`
    }
    if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+([/?#][^\s]*)?$/i.test(text)) {
      return `https://${text}`
    }
    return null
  }

  /** The ProseMirror positions covered by the part of a DOM range in this view. */
  function ownsDOMPosition(node: globalThis.Node, viewDOM: HTMLElement): boolean {
    const element = node instanceof Element ? node : node.parentElement
    // FR-SECTION-097: the caret beside a block is drawn in an editing host of
    // its own inside the page editor; it is no position in this editor's text.
    if (isBlockCaret(element)) return false
    return element?.closest('.rich-text-content') === viewDOM
  }

  function rangePositions(
    view: EditorView,
    range: Range,
  ): { from: number; to: number } | null {
    const bounds = document.createRange()
    bounds.selectNodeContents(view.dom)
    let from = 0
    let to = view.state.doc.content.size
    if (range.compareBoundaryPoints(Range.START_TO_START, bounds) > 0) {
      if (!view.dom.contains(range.startContainer)) return null
      try {
        const atom = referenceAt(range.startContainer)
        from = atom ? view.posAtDOM(atom, 0) : view.posAtDOM(range.startContainer, range.startOffset)
      } catch {
        return null
      }
    }
    if (range.compareBoundaryPoints(Range.END_TO_END, bounds) < 0) {
      if (!view.dom.contains(range.endContainer)) return null
      try {
        const atom = referenceAt(range.endContainer)
        to = atom ? view.posAtDOM(atom, 0) + 1 : view.posAtDOM(range.endContainer, range.endOffset)
      } catch {
        return null
      }
    }
    const size = view.state.doc.content.size
    from = Math.max(0, Math.min(size, from))
    to = Math.max(0, Math.min(size, to))
    return from < to ? { from, to } : null
  }

  function referenceAt(node: globalThis.Node): Element | null {
    const element = node instanceof Element ? node : node.parentElement
    return element?.closest('[data-doc-ref], [data-user-id]') ?? null
  }

  /**
   * With a native-selection bridge the browser can keep focus on an editable
   * ancestor while the caret sits inside this nested editor. ProseMirror then
   * ignores selection changes, so sync its state for keyboard navigation.
   */
  function syncNativeSelectionToView(): void {
    if (!editor) return
    const view = editor.view
    // The page selection bridge owns a range that crosses widget frames. If an
    // editor syncs that range to its own ProseMirror selection, it snaps the
    // DOM anchor to the widget boundary and the visible selection collapses
    // until the next pointer move. Let the bridge keep the native range.
    if (view.hasFocus() || !view.dom.isConnected) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (
      !ownsDOMPosition(range.startContainer, view.dom) ||
      !ownsDOMPosition(range.endContainer, view.dom)
    ) {
      return
    }
    try {
      const from = view.posAtDOM(range.startContainer, range.startOffset)
      const to = view.posAtDOM(range.endContainer, range.endOffset)
      if (
        view.state.selection.from === from &&
        view.state.selection.to === to
      ) {
        return
      }
      const selection = inlineTextSelection(view.state.doc, from, to)
      if (!selection) return
      view.dispatch(view.state.tr.setSelection(selection))
    } catch {
      // The DOM range may point at a node view that has no text position.
    }
  }

  function selectionHandle(view: EditorView): RichTextSelectionHandle {
    return {
      dom: view.dom,
      copyRange(range) {
        const positions = rangePositions(view, range)
        if (!positions) return null
        try {
          const serialized = view.serializeForClipboard(
            view.state.doc.slice(positions.from, positions.to),
          )
          return {
            html: serialized.dom.innerHTML,
            text: serialized.text,
            planrs: serializePlanrsClipboard(serialized.slice),
          }
        } catch {
          return null
        }
      },
      deleteRange(range) {
        if (!view.editable) return false
        const positions = rangePositions(view, range)
        if (!positions) return false
        const transaction = view.state.tr
          .delete(positions.from, positions.to)
          .scrollIntoView()
          .setMeta('uiEvent', 'cut')
        if (!transaction.docChanged) return false
        view.dispatch(transaction)
        return true
      },
      focusRange(range) {
        if (!view.dom.contains(range.startContainer)) return false
        try {
          const size = view.state.doc.content.size
          const from = Math.max(
            0,
            Math.min(
              size,
              view.posAtDOM(range.startContainer, range.startOffset),
            ),
          )
          const rawTo = view.dom.contains(range.endContainer)
            ? view.posAtDOM(range.endContainer, range.endOffset)
            : from
          const to = Math.max(from, Math.min(size, rawTo))
          const selection =
            to > from
              ? inlineTextSelection(view.state.doc, from, to)
              : TextSelection.near(view.state.doc.resolve(from))
          if (!selection) return false
          view.dispatch(view.state.tr.setSelection(selection))
          view.focus()
          return true
        } catch {
          return false
        }
      },
      isEmpty() {
        return isRichTextEmpty(view.dom.innerHTML)
      },
      html() {
        return editor?.getHTML() ?? view.dom.innerHTML
      },
      cutPageRange(range) {
        return cutPageRange(view, range)
      },
      copyPageRange(range) {
        if (!flowMode) return null
        const from = pageRangePosition(
          view,
          range.startContainer,
          range.startOffset,
          'start',
        )
        const to = pageRangePosition(
          view,
          range.endContainer,
          range.endOffset,
          'end',
        )
        if (from === null || to === null) return null
        return pageRangeSections(view.state.doc, from, to)
      },
      focusSelection() {
        view.focus()
      },
      dropFiles(files, y) {
        const previewed = takeFileDropPreview(view)
        if (!flowMode || !view.editable) return false
        const place = previewed ?? besideDropPlace(view, y)
        return place ? dropFilesAt(view, files, place) : false
      },
      previewFileDrop(drag) {
        return previewFileDrop(view, drag)
      },
      showsFileDropPreview() {
        return imageDropPreviewKey.getState(view.state) != null
      },
      pasteAfter(data, files, after) {
        if (!flowMode || !view.editable) return false
        let section = after
        if (section === null) {
          view.state.doc.forEach((node) => {
            const id = String(node.attrs.id ?? '')
            if (id) section = id
          })
        }
        if (!section) return false
        // FR-IMAGE-026: blocks copied in planrs paste as those blocks.
        const blocks = parsePageClipboard(data.getData(PAGE_CLIPBOARD_MIME))
        if (blocks) return pasteBlocksAt(blocks, section, null)
        return files.length > 0 && pasteFilesAt(files, { section, at: null })
      },
      writePageBlock(id, block) {
        return writePageBlockValue(id, block)
      },
      showBlockAsLink(id, href) {
        return replaceBlockWithLink(id, href)
      },
    }
  }

  // What the paste command that is running read from the clipboard.
  let pastedContent: ClipboardContent | null = null

  /**
   * Paste clipboard content at the caret through the editor's own paste
   * handling (`handlePaste` below, then the schema's parser).
   */
  function pasteFromClipboard(view: EditorView, request: PasteRequest): boolean {
    if (!view.editable) return false
    // FR-CANVAS-179, FR-CANVAS-180: a canvas, and the block objects on it,
    // take their own pastes; the page text around them does not.
    if (request.target.closest('[data-canvas-paste]')) return false
    const html = request.data.getData('text/html')
    const text = request.data.getData('text/plain')
    // Code keeps the text as it was typed, whatever markup came with it.
    const asText =
      request.plain ||
      html === '' ||
      (text !== '' && view.state.selection.$from.parent.type.spec.code === true)
    pastedContent = request.data
    try {
      return asText
        ? view.pasteText(text, request.event)
        : view.pasteHTML(html, request.event)
    } finally {
      pastedContent = null
    }
  }

  /**
   * Copy/cut with every clipboard flavour the current platform accepts:
   * text/html for rich destinations, text/plain for plain destinations, and a
   * lossless Planrs flavour for pasting between editors without losing
   * references or user tags.
   */
  function copySelectionToClipboard(
    view: EditorView,
    data: ClipboardData,
    cut: boolean,
  ): boolean {
    if (cut && !view.editable) return false
    // A native selection that reaches outside this editor (readers can select
    // across neighboring sections) is not represented in ProseMirror state.
    // Leave it to the browser so copy keeps the whole selected range.
    const domSelection = window.getSelection()
    if (domSelection && domSelection.rangeCount > 0) {
      const range = domSelection.getRangeAt(0)
      if (
        !view.dom.contains(range.startContainer) ||
        !view.dom.contains(range.endContainer)
      ) {
        return false
      }
    }
    const { selection } = view.state
    if (selection.empty) return false
    let serialized: ReturnType<EditorView['serializeForClipboard']>
    try {
      // What is copied is the content, not the block of the page it was in
      // (FR-EDITOR-043).
      serialized = view.serializeForClipboard(
        flowMode ? sliceWithinSection(selection.content()) : selection.content(),
      )
    } catch {
      return false
    }
    data.clearData()
    data.setData('text/html', serialized.dom.innerHTML)
    data.setData('text/plain', serialized.text)
    data.setData(
      PLANRS_CLIPBOARD_MIME,
      serializePlanrsClipboard(serialized.slice),
    )
    if (flowMode) {
      // A selection across several text blocks keeps its block boundaries,
      // so a paste rebuilds them instead of merging them (FR-SECTION-057).
      const parts = pageRangeSections(
        view.state.doc,
        selection.from,
        selection.to,
      )
      const blocks = parts.map(
        (part): PageClipboardBlock => ({ type: 'text', html: part.html }),
      )
      if (
        parts.every((part) => !part.widget) &&
        pageClipboardHasStructure(blocks)
      ) {
        data.setData(PAGE_CLIPBOARD_MIME, serializePageClipboard(blocks))
      }
    }
    if (
      cut &&
      !replaceSelectionAcrossSections(view, selection.from, selection.to, '') &&
      !deleteSelectionAcrossBlocks(view, selection.from, selection.to)
    ) {
      view.dispatch(
        view.state.tr
          .deleteSelection()
          .scrollIntoView()
          .setMeta('uiEvent', 'cut'),
      )
    }
    return true
  }

  /**
   * Insert a parsed clipboard slice when it fits the current selection. A
   * block slice pasted into an inline-only editor is not always valid, so
   * report failure and let ProseMirror fall back to the HTML flavour.
   */
  function insertClipboardSlice(view: EditorView, slice: Slice): boolean {
    try {
      const transaction = view.state.tr.replaceSelection(slice)
      if (!transaction.docChanged) return false
      view.dispatch(transaction.scrollIntoView())
      return true
    } catch {
      return false
    }
  }

  function openLinkEditor(): void {
    if (!editor || isLocked()) return
    activateToolbarSync()
    const current = editor
    const { state } = current
    const linkType = state.schema.marks.link
    const href = current.getAttributes('link').href
    let from = state.selection.from
    let to = state.selection.to
    if (linkType && current.isActive('link')) {
      const range = getMarkRange(state.doc.resolve(from), linkType)
      if (range) {
        from = range.from
        to = range.to
      }
    }
    linkLabel = state.doc.textBetween(from, to, ' ')
    linkUrl = typeof href === 'string' ? href : ''
    linkBelow = shouldOpenToolbarPopoverBelow(190)
    linkOpen = true
    colorOpen = false
    alignOpen = false
  }

  function applyLink(): void {
    if (!editor || !isValidLinkInput(linkUrl)) return
    const href = normalizeLinkHref(linkUrl)
    const linkType = editor.state.schema.marks.link
    if (href === '' || !linkType) return
    const current = editor
    const { state } = current
    let from = state.selection.from
    let to = state.selection.to
    if (current.isActive('link')) {
      const range = getMarkRange(state.doc.resolve(from), linkType)
      if (range) {
        from = range.from
        to = range.to
      }
    }
    const selected = state.doc.textBetween(from, to, ' ')
    const label = linkLabel.trim() || selected || linkUrl.trim() || href
    const mark = linkType.create({
      href,
      target: '_blank',
      rel: 'noopener noreferrer nofollow',
    })
    const transaction = state.tr
    if (selected !== label) {
      transaction.insertText(label, from, to)
      transaction.addMark(from, from + label.length, mark)
    } else {
      transaction.addMark(from, to, mark)
    }
    current.view.dispatch(transaction.scrollIntoView())
    current.commands.focus()
    if (bubblePluginAttached) revision += 1
    linkOpen = false
  }

  function removeLink(): void {
    run((current) => current.chain().focus().unsetLink().run())
    linkOpen = false
  }

  function docHasNodeType(doc: ProseMirrorNode, nodeTypeName: string): boolean {
    const targetType = doc.type.schema.nodes[nodeTypeName]
    if (!targetType) return false
    let found = false
    doc.descendants((node) => {
      if (node.type === targetType) {
        found = true
        return false
      }
      return !found
    })
    return found
  }

  function extractReferencesFromNode(
    root: ProseMirrorNode,
  ): ReferenceSelection[] {
    const refType = root.type.schema.nodes[REF_NODE]
    if (!refType) return []
    const references: ReferenceSelection[] = []
    const seen = new Set<string>()
    root.descendants((node) => {
      if (node.type !== refType) return true
      const rawId =
        typeof node.attrs[REF_DOC_ATTR] === 'string'
          ? node.attrs[REF_DOC_ATTR]
          : ''
      if (!isDocumentId(rawId)) return false
      const section =
        typeof node.attrs[REF_SECTION_ATTR] === 'string' &&
        node.attrs[REF_SECTION_ATTR] !== ''
          ? node.attrs[REF_SECTION_ATTR]
          : null
      const property =
        typeof node.attrs[REF_PROPERTY_ATTR] === 'string' &&
        node.attrs[REF_PROPERTY_ATTR] !== ''
          ? node.attrs[REF_PROPERTY_ATTR]
          : null
      const key = `${rawId}|${section ?? ''}|${property ?? ''}`
      if (seen.has(key)) return false
      seen.add(key)
      references.push({ id: rawId, section, property })
      return false
    })
    if (references.length > 1) {
      references.sort(
        (left, right) =>
          left.id.localeCompare(right.id) ||
          (left.section ?? '').localeCompare(right.section ?? '') ||
          (left.property ?? '').localeCompare(right.property ?? ''),
      )
    }
    return references
  }

  function currentFlowSections(): SerializedFlowSection[] {
    return editor ? serializeFlowSections(editor.state.doc) : []
  }

  /**
   * Whether this editor is already bound to a Yjs fragment. The collaboration
   * prop can be null for a render while the page socket reconnects, but the
   * binding stays. In that window a full `setContent` would rewrite the
   * fragment from stale page values, so structural sync must stay
   * structure-only.
   */
  function editorIsYBound(): boolean {
    if (!editor) return false
    return (
      editor.extensionManager.extensions.some(
        (extension) => extension.name === 'collaboration',
      ) || !!ySyncPluginKey.getState(editor.state)
    )
  }

  function sameFlowSections(
    left: readonly FlowSectionInput[],
    right: readonly SerializedFlowSection[],
  ): boolean {
    if (left.length !== right.length) return false
    return left.every((section, index) => {
      const other = right[index]
      if (other === undefined) return false
      if (other.id !== section.id || other.type !== section.type) return false
      if (section.type === 'widget') {
        // An opaque section carries no content in this document; only its
        // identity and kind are part of the page.
        return (other.widget ?? null) === (section.widget ?? null)
      }
      if ((other.level ?? 2) !== (section.level ?? 2)) return false
      if (section.type === 'heading') {
        return (other.value ?? '').trim() === (section.value ?? '').trim()
      }
      // An empty section is stored as the empty string but serializes as
      // `<p></p>`; treat both spellings as equal so the sync loop settles.
      if (
        isRichTextEmpty(other.value ?? '') &&
        isRichTextEmpty(section.value ?? '')
      ) {
        return true
      }
      return other.value === section.value
    })
  }

  function sameFlowStructure(
    left: readonly FlowSectionInput[],
    right: readonly SerializedFlowSection[],
  ): boolean {
    if (left.length !== right.length) return false
    return left.every(
      (section, index) =>
        right[index]?.id === section.id &&
        right[index]?.type === section.type &&
        right[index]?.widget === section.widget,
    )
  }

  function emitFlowSections(): SerializedFlowSection[] {
    const sections = currentFlowSections()
    const signature = JSON.stringify(sections)
    if (signature !== lastFlowSignature) {
      lastFlowSignature = signature
      onFlowSectionsChange?.(sections)
    }
    return sections
  }

  function setFlowContent(sections: readonly FlowSectionInput[]): void {
    if (!editor) return
    // A Yjs-bound editor owns its content. Replacing the whole ProseMirror
    // document from page_blocks values would delete live edits, so the full
    // content path is only for the non-collaborative prototype.
    if (editorIsYBound()) return
    syncing = true
    editor.chain()
      .setMeta('addToHistory', false)
      .setContent(flowDocumentJSON(sections, flowContentExtensions()), { emitUpdate: false })
      .run()
    syncing = false
    lastFlowSignature = JSON.stringify(serializeFlowSections(editor.state.doc))
    reportReferences()
  }

  function updatePageStructure(sections: FlowSectionInput[]): void {
    if (!editor) return
    const { state, view } = editor
    const next = state.schema.nodeFromJSON(
      flowDocumentJSON(sections, flowContentExtensions()),
    )
    const currentById = new Map<string, ProseMirrorNode>()
    const yBound = editorIsYBound()
    if (yBound && currentFlowSections().length === 0 && next.childCount > 0) {
      // The Yjs binding has stored sections but has not applied them to this
      // editor yet; it still holds its default empty paragraph. Applying
      // page_blocks now would replace the fragment before it loads. A single
      // real page section is not the default state: an app-driven insertion
      // must still reach a one-section page.
      return
    }
    if (collaboration || ySyncPluginKey.getState(state)) {
      state.doc.forEach((node) => {
        const id = node.attrs.id
        if (typeof id === 'string' && id) currentById.set(id, node)
      })
    }
    const nodes: ProseMirrorNode[] = []
    next.forEach((node) => {
      const id = node.attrs.id
      const current = typeof id === 'string' ? currentById.get(id) : undefined
      if (current && current.type === node.type) {
        // The app owns section order and identity; the Yjs fragment owns the
        // authored content and its attributes. Reusing the live node exactly
        // keeps the diff silent for unchanged sections instead of replacing
        // them (and their text) with stale page_blocks values.
        nodes.push(current)
        return
      }
      nodes.push(node)
    })
    let from = 0
    let first = 0
    let last = nodes.length
    let to = state.doc.content.size
    let lastOld = state.doc.childCount
    while (first < last && first < lastOld) {
      const node = nodes[first]
      if (!node || !state.doc.child(first).eq(node)) break
      from += node.nodeSize
      first += 1
    }
    while (first < last && first < lastOld) {
      const node = nodes[last - 1]
      if (!node || !state.doc.child(lastOld - 1).eq(node)) break
      last -= 1
      lastOld -= 1
      to -= node.nodeSize
    }
    syncing = true
    try {
      view.dispatch(
        state.tr.replaceWith(from, to, Fragment.from(nodes.slice(first, last)))
          .setMeta(flowStructureUpdate, true)
          .setMeta('addToHistory', false),
      )
    } finally {
      syncing = false
    }
    lastFlowSignature = JSON.stringify(currentFlowSections())
    reportReferences()
  }

  /**
   * Delete virtual sections the app removed, keeping the caret where it is.
   * The whole document is not rebuilt, so an undo or a discarded empty draft
   * does not move the caret back to the start. Pruning is housekeeping: it must
   * not enter the undo stack, or Ctrl+Z after a paste brings removed sections
   * back as empty blocks.
   */
  function pruneFlowSections(
    prune: ReadonlySet<string>,
    recorded = false,
  ): boolean {
    if (!editor || prune.size === 0) return false
    const ranges: Array<{ from: number; to: number }> = []
    editor.state.doc.forEach((section, offset) => {
      const id = String(section.attrs.id ?? '')
      if (!prune.has(id)) return
      if (
        section.type.name !== SECTION_NODE &&
        section.type.name !== WIDGET_NODE
      ) {
        return
      }
      ranges.push({ from: offset, to: offset + section.nodeSize })
    })
    if (ranges.length === 0) return false
    const transaction = editor.state.tr.setMeta(flowStructureUpdate, true)
    // A removal the writer made is theirs to undo; one that only follows the
    // app's block list is not.
    if (!recorded) transaction.setMeta('addToHistory', false)
    for (const range of ranges.reverse()) {
      transaction.delete(range.from, range.to)
    }
    editor.view.dispatch(transaction)
    return true
  }

  /**
   * Delete or type over a selection that starts in one text or heading section
   * and ends in a later one. ProseMirror's own replace would merge the two
   * sections and the section guard rejects that, leaving the keystroke a
   * silent no-op.
   */
  function replaceSelectionAcrossSections(
    view: EditorView,
    from: number,
    to: number,
    text: string,
  ): boolean {
    if (!flowMode || readOnly || !view.editable) return false
    const before = view.state.doc
    const transaction = view.state.tr
    const result = replaceAcrossSections(transaction, from, to, text)
    if (!result) return false
    // Without the app there is no way to remove the sections in between.
    if (result.covered.length > 0 && !onRemoveCoveredSections) return false
    const changed = transaction.docChanged
    const removal = applyCrossSectionDeletion(
      view,
      before,
      transaction,
      result.covered,
    )
    const restore = removal.restore
    coveredSectionsUndo =
      restore && !removal.recorded
        ? () => {
            if (changed) editor?.commands.undo()
            restore()
          }
        : null
    return true
  }

  /**
   * Whether the selection wholly covers at least one block of the page: an
   * opaque block, or a text block from its first to its last position.
   */
  function selectionCoversBlock(state: EditorState): boolean {
    if (!flowMode || state.selection.empty) return false
    const { from, to } = state.selection
    let covers = false
    state.doc.forEach((section, offset) => {
      if (offset >= from && offset + section.nodeSize <= to) covers = true
    })
    return covers
  }

  /**
   * FR-SECTION-058: delete a selection that covers whole blocks, such as the
   * whole page. Each covered block goes, the text blocks at the ends of the
   * selection are trimmed, and the next undo restores all of it.
   */
  function deleteSelectionAcrossBlocks(
    view: EditorView,
    from: number,
    to: number,
  ): boolean {
    if (!flowMode || readOnly || !view.editable) return false
    const doc = view.state.doc
    if (from >= to || doc.resolve(from).index(0) === doc.resolve(to).index(0)) {
      // Inside one block: an ordinary edit of that block.
      return false
    }
    const undo = removeAcrossBlocks(view, from, to)
    if (!undo) return false
    // A removal the editor's history holds is undone like any other edit.
    coveredSectionsUndo = recordsPageStructure() ? null : undo
    return true
  }

  /**
   * Remove what a range of the page covers: the text inside it, and every
   * block it wholly covers. Returns the callback that takes it all back, or
   * null when the range held nothing to remove.
   */
  function removeAcrossBlocks(
    view: EditorView,
    from: number,
    to: number,
    uiEvent?: string,
  ): (() => void) | null {
    const before = view.state.doc
    const transaction = view.state.tr
    if (uiEvent) transaction.setMeta('uiEvent', uiEvent)
    const result = deleteTextAcrossSections(
      transaction,
      from,
      to,
      onRemoveCoveredSections ? newSectionId : undefined,
    )
    if (!result) return null
    // FR-SECTION-058: a block the range wholly covers goes with the text.
    let covered = [...result.covered, ...(result.widgets ?? [])]
    if (covered.length > 0 && !onRemoveCoveredSections) covered = []
    if (result.placeholder) {
      // The whole page went: the transaction adds the empty block that takes
      // its place.
      transaction.setMeta(flowStructureUpdate, true)
      // Without a history that also holds the block list, the app restores
      // every original block, so this is not an edit for this editor's
      // history.
      if (!recordsPageStructure()) transaction.setMeta('addToHistory', false)
    }
    const textChanged = transaction.docChanged && !result.placeholder
    const { restore, recorded } = applyCrossSectionDeletion(
      view,
      before,
      transaction,
      covered,
      result.placeholder,
    )
    if (!transaction.docChanged && !restore) return null
    // One step of the editor's history holds the text and the blocks.
    if (recorded) return () => editor?.commands.undo()
    return () => {
      if (textChanged) editor?.commands.undo()
      restore?.()
    }
  }

  /**
   * The page document and the history that undoes it, when that history also
   * holds the page's block list (DR-0026). Null for an editor that is not
   * bound to a page document.
   */
  function pageStructureHistory(): { doc: Y.Doc; manager: Y.UndoManager } | null {
    // FR-EDITOR-048: a blocked editor writes neither text nor blocks.
    if (!flowMode || !editor || !collaboration || schemaBlocked) return null
    const manager = yUndoPluginKey.getState(editor.state)?.undoManager
    return manager ? { doc: collaboration.doc, manager } : null
  }

  function recordsPageStructure(): boolean {
    return pageStructureHistory() !== null
  }

  /**
   * Dispatch a cross-section deletion and remove the sections it wholly
   * covered.
   *
   * Bound to a page document, the editor removes them itself: the text, the
   * section nodes, and their entries in the block list become one step of its
   * history (`recorded`). Otherwise the app removes them and returns the
   * callback that restores them, which the editor's own history cannot do.
   */
  function applyCrossSectionDeletion(
    view: EditorView,
    before: ProseMirrorNode,
    transaction: Transaction,
    coveredIds: readonly string[],
    placeholder?: string,
  ): { restore: (() => void) | null; recorded: boolean } {
    const ids = new Set(coveredIds)
    const covered = serializeFlowSections(before).filter((section) =>
      ids.has(section.id),
    )
    commandUndo = null
    coveredSectionsUndo = null
    const page = pageStructureHistory()
    if (page && covered.length > 0) {
      // The app may refuse, and forgets what it kept for these sections.
      const allowed = placeholder
        ? onRemoveCoveredSections?.(covered, { placeholder, recorded: true })
        : onRemoveCoveredSections?.(covered, { recorded: true })
      if (!allowed) {
        // Only the text inside the range goes.
        if (transaction.docChanged && !placeholder) {
          view.dispatch(transaction.scrollIntoView())
        }
        return { restore: null, recorded: true }
      }
      // Everything from here to the second call is one step to undo.
      page.manager.stopCapturing()
      if (transaction.docChanged) view.dispatch(transaction.scrollIntoView())
      pruneFlowSections(ids, true)
      page.doc.transact(() => {
        const roots = pageBlockRoots(page.doc)
        // With them go their entries' labels (FR-CHECK-080).
        for (const id of ids) removePageBlock(roots, id)
        if (placeholder) {
          insertPageBlock(roots, { id: placeholder, type: 'text', value: '' }, 0)
        }
        repairPageBlocks(roots)
      }, ySyncPluginKey)
      page.manager.stopCapturing()
      // DR-0068 5d-1: a step no ProseMirror transaction told the page's
      // history of (the labels and blocks alone) is told here.
      if (labelsInRoot() && editor) trackHistory(editor)
      return { restore: () => editor?.commands.undo(), recorded: true }
    }
    if (transaction.docChanged) view.dispatch(transaction.scrollIntoView())
    if (covered.length === 0) return { restore: null, recorded: page !== null }
    const restore = placeholder
      ? onRemoveCoveredSections?.(covered, { placeholder })
      : onRemoveCoveredSections?.(covered)
    if (typeof restore !== 'function') return { restore: null, recorded: false }
    // External flow updates wait while the editor keeps focus.
    pruneFlowSections(ids)
    return { restore, recorded: false }
  }

  /**
   * Add sections at the section `afterId`, with their entries in the page's
   * block list, as one step of this editor's history (DR-0026).
   *
   * FR-SECTION-075: they go where the caret is. With the caret inside the
   * text of that section they stand between the text before it and the text
   * after it, which becomes a section of its own; with nothing before the
   * caret they go before the section, and otherwise after it. `replaceEmpty`
   * takes the section away if it is a text section that still holds nothing.
   * `fixedCaret` is the caret's place when it was fixed earlier
   * (FR-IMAGE-003), or null to put them right after the section; by default
   * the caret now. `inside` are blocks added inside the added ones in the
   * same step (a pasted checklist's entries, DR-0060), with the pages they
   * point at registered.
   */
  function insertPageSections(
    afterId: string,
    sections: FlowSectionInput[],
    blocks: readonly object[],
    replaceEmpty: boolean,
    fixedCaret?: number | null,
    inside: readonly NewPageBlock[] = [],
  ): { replaced: boolean } | null {
    const page = pageStructureHistory()
    if (!page || !editor || sections.length === 0) return null
    const view = editor.view
    const { doc, schema } = view.state
    let anchor: { from: number; to: number; node: ProseMirrorNode } | null = null
    doc.forEach((node, offset) => {
      if (String(node.attrs.id ?? '') === afterId) {
        anchor = { from: offset, to: offset + node.nodeSize, node }
      }
    })
    const target = anchor as {
      from: number
      to: number
      node: ProseMirrorNode
    } | null
    const held = currentFlowSections().find((entry) => entry.id === afterId)
    const replaced =
      replaceEmpty &&
      target !== null &&
      held?.type === 'text' &&
      flowSectionValueEmpty(held)
    // Where the caret divides the section, when it is in its text.
    const caret =
      fixedCaret === undefined ? view.state.selection.to : (fixedCaret ?? -1)
    const within =
      !replaced &&
      target !== null &&
      target.node.type.name === SECTION_NODE &&
      caret > target.from &&
      caret < target.to
    // The drop preview of image files stands where this puts them
    // (FR-IMAGE-052).
    const place: 'before' | 'split' | 'after' =
      within && target
        ? caretInsertPlace(doc, target.from, target.to, caret)
        : 'after'
    const added = schema.nodeFromJSON(
      flowDocumentJSON(sections, flowContentExtensions()),
    ).content
    const tailId = place === 'split' ? newSectionId() : null
    // Everything from here to the second call is one step to undo.
    page.manager.stopCapturing()
    const transaction = view.state.tr.setMeta(flowStructureUpdate, true)
    let at = target ? target.to : doc.content.size
    if (target && place === 'before') {
      at = target.from
    } else if (target && tailId) {
      // Every node around the caret is divided, up to the section; the part
      // after the caret is a section of its own.
      const depth = doc.resolve(caret).depth
      transaction.split(caret, depth, [
        { type: target.node.type, attrs: { ...target.node.attrs, id: tailId } },
      ])
      at = caret + depth
    }
    transaction.insert(at, added)
    if (replaced && target) transaction.delete(target.from, target.to)
    view.dispatch(transaction)
    const tail = tailId
      ? serializeFlowSections(view.state.doc).find(
          (entry) => entry.id === tailId,
        )
      : undefined
    page.doc.transact(() => {
      const roots = pageBlockRoots(page.doc)
      const held = pageBlockIndex(roots, afterId)
      const added: object[] = [...blocks]
      if (tail) {
        added.push(
          tail.type === 'heading'
            ? {
                id: tail.id,
                type: 'heading',
                value: tail.value,
                level: tail.level,
              }
            : { id: tail.id, type: 'text', value: tail.value },
        )
      }
      insertPageBlocks(
        roots,
        added,
        held < 0 ? roots.order.length : place === 'before' ? held : held + 1,
      )
      if (inside.length > 0) {
        addPageBlocks(roots, inside)
      }
      // FR-SECTION-113: the replaced block by its id, wherever it is now.
      if (replaced && held >= 0) removePageBlock(roots, afterId)
      repairPageBlocks(roots)
    }, ySyncPluginKey)
    page.manager.stopCapturing()
    return { replaced }
  }

  /**
   * FR-LINK-003, FR-LINK-023: replace the value of block `id` in the page's
   * block list as one step of this editor's history. The page text does not
   * change.
   */
  function writePageBlockValue(id: string, block: object): boolean {
    const page = pageStructureHistory()
    if (!page || !editor || readOnly || !editor.view.editable) return false
    const roots = pageBlockRoots(page.doc)
    if (pageBlockIndex(roots, id) < 0) return false
    page.manager.stopCapturing()
    page.doc.transact(
      () => setPageBlock(roots, { ...block, id }),
      ySyncPluginKey,
    )
    page.manager.stopCapturing()
    // No ProseMirror transaction tells the page's history of this step.
    trackHistory(editor)
    return true
  }

  /** Whether a paragraph holds nothing but spaces and line breaks. */
  function blankParagraph(node: ProseMirrorNode): boolean {
    let blank = true
    node.descendants((child) => {
      if (child.isText ? (child.text ?? '').trim() !== '' : child.isLeaf && child.type.name !== 'hardBreak') {
        blank = false
      }
      return blank
    })
    return blank
  }

  /**
   * Where a link block can take the place of the text between `from` and
   * `to` (FR-LINK-001, FR-LINK-021): one paragraph of a text section of this
   * page editor, which records the page's block list in its history.
   */
  function linkBlockPlace(
    from: number,
    to: number,
  ): { section: ProseMirrorNode; paragraph: ProseMirrorNode } | null {
    if (!flowMode || !sectionContext || readOnly || !editor) return null
    if (!editor.view.editable || !recordsPageStructure()) return null
    const { doc } = editor.view.state
    if (from < 0 || to > doc.content.size || from > to) return null
    const resolved = doc.resolve(from)
    if (resolved.depth !== 2 || !resolved.sameParent(doc.resolve(to))) return null
    const section = resolved.node(1)
    const paragraph = resolved.parent
    if (
      section.type.name !== SECTION_NODE ||
      section.attrs.kind !== 'text' ||
      !section.attrs.id ||
      paragraph.type.name !== PARAGRAPH_NODE
    ) {
      return null
    }
    return { section, paragraph }
  }

  /**
   * FR-LINK-001, FR-LINK-021: put a link block for `href` in place of the
   * text between `from` and `to` (see `linkBlockPlace`), with the spaces
   * around it, as one step of this editor's history. The paragraph's text
   * before and after it stays, the part after it in a block of its own; a
   * part that holds nothing is dropped, and so is the section when nothing of
   * it is left before the block. Returns the block's id and the section taken
   * away, or null when the block cannot go there.
   */
  function placeLinkBlock(
    from: number,
    to: number,
    href: string,
    layout: LinkCardLayout = 'side',
  ): { id: string; replaced: string | null } | null {
    const place = linkBlockPlace(from, to)
    const page = pageStructureHistory()
    if (!place || !page || !editor) return null
    const view = editor.view
    const { doc, schema } = view.state
    const flowSection = schema.nodes[SECTION_NODE]
    const sectionWidget = schema.nodes[WIDGET_NODE]
    if (!flowSection || !sectionWidget) return null
    const { section, paragraph } = place
    const sectionId = String(section.attrs.id)
    const resolved = doc.resolve(from)
    const paragraphStart = resolved.start()
    const paragraphEnd = resolved.end()
    const paragraphIndex = resolved.index(1)
    let start = from
    let end = to
    while (start > paragraphStart && /\s/.test(doc.textBetween(start - 1, start))) {
      start -= 1
    }
    while (end < paragraphEnd && /\s/.test(doc.textBetween(end, end + 1))) {
      end += 1
    }
    const before: ProseMirrorNode[] = []
    const after: ProseMirrorNode[] = []
    section.forEach((child, _offset, index) => {
      if (index < paragraphIndex) before.push(child)
      else if (index > paragraphIndex) after.push(child)
    })
    const head = paragraph.cut(0, start - paragraphStart)
    const tail = paragraph.cut(end - paragraphStart)
    if (!blankParagraph(head)) before.push(head)
    if (!blankParagraph(tail)) after.unshift(tail)
    const blockId = newSectionId()
    const tailId = after.length > 0 ? newSectionId() : null
    const keep = before.length > 0
    const kept = keep ? flowSection.create(section.attrs, before) : null
    const widget = sectionWidget.create({ id: blockId, kind: 'link' })
    const nodes = [
      ...(kept ? [kept] : []),
      widget,
      ...(tailId ? [flowSection.create({ ...section.attrs, id: tailId }, after)] : []),
    ]
    const sectionFrom = resolved.before(1)
    // Everything from here to the second call is one step to undo.
    page.manager.stopCapturing()
    const transaction = view.state.tr
      .setMeta(flowStructureUpdate, true)
      .replaceWith(sectionFrom, resolved.after(1), nodes)
    // The caret goes on after the block.
    const afterBlock = sectionFrom + (kept?.nodeSize ?? 0) + widget.nodeSize
    transaction.setSelection(
      Selection.near(transaction.doc.resolve(afterBlock), 1),
    )
    view.dispatch(transaction.scrollIntoView())
    const tailSection = tailId
      ? serializeFlowSections(view.state.doc).find((entry) => entry.id === tailId)
      : undefined
    page.doc.transact(() => {
      const roots = pageBlockRoots(page.doc)
      const held = pageBlockIndex(roots, sectionId)
      if (!keep && held >= 0) removePageBlock(roots, sectionId)
      // DR-0048: the side layout is stored by leaving `layout` out.
      const added: object[] = [
        {
          id: blockId,
          type: 'link',
          link: layout === 'stacked' ? { href, layout } : { href },
        },
      ]
      if (tailSection) {
        added.push({
          id: tailSection.id,
          type: 'text',
          value: tailSection.value,
        })
      }
      insertPageBlocks(
        roots,
        added,
        held < 0 ? roots.order.length : keep ? held + 1 : held,
      )
      repairPageBlocks(roots)
    }, ySyncPluginKey)
    page.manager.stopCapturing()
    // With no text of its own after it, the caret stops right after the
    // block (FR-SECTION-028), where Enter starts a new line below it.
    if (!tailSection) focusBlockEndOnceShown(blockId)
    return { id: blockId, replaced: keep ? null : sectionId }
  }

  /** Focus the caret target after block `id` once its widget is shown. */
  function focusBlockEndOnceShown(id: string, frames = 10): void {
    requestAnimationFrame(() => {
      const caret = editor?.view.dom.querySelector<HTMLElement>(
        `[data-block-end="${CSS.escape(id)}"]`,
      )
      if (caret) caret.focus()
      else if (frames > 1) focusBlockEndOnceShown(id, frames - 1)
    })
  }

  /**
   * FR-LINK-020: put a text section holding `href` as linked text in place of
   * link block `id`, as one step of this editor's history.
   */
  function replaceBlockWithLink(id: string, href: string): boolean {
    const page = pageStructureHistory()
    if (!page || !editor || readOnly || !editor.view.editable) return false
    const view = editor.view
    const { schema } = view.state
    const flowSection = schema.nodes[SECTION_NODE]
    const paragraph = schema.nodes[PARAGRAPH_NODE]
    const linkType = schema.marks.link
    const range = sectionRange(view.state.doc, id)
    if (!range?.atom || !flowSection || !paragraph || !linkType) return false
    const roots = pageBlockRoots(page.doc)
    if (pageBlockIndex(roots, id) < 0) return false
    const sectionId = newSectionId()
    const section = flowSection.create(
      { id: sectionId, kind: 'text', level: null },
      paragraph.create(
        null,
        schema.text(href, [
          linkType.create({
            href,
            target: '_blank',
            rel: 'noopener noreferrer nofollow',
          }),
        ]),
      ),
    )
    // Everything from here to the second call is one step to undo.
    page.manager.stopCapturing()
    const transaction = view.state.tr
      .setMeta(flowStructureUpdate, true)
      .replaceWith(range.from, range.to, section)
    // The caret goes to the end of the link.
    transaction.setSelection(
      TextSelection.create(transaction.doc, range.from + section.nodeSize - 2),
    )
    view.dispatch(transaction.scrollIntoView())
    const value =
      serializeFlowSections(view.state.doc).find((entry) => entry.id === sectionId)
        ?.value ?? ''
    page.doc.transact(() => {
      const held = pageBlockIndex(roots, id)
      if (held >= 0) removePageBlock(roots, id)
      insertPageBlock(
        roots,
        { id: sectionId, type: 'text', value },
        held >= 0 ? held : roots.order.length,
      )
      repairPageBlocks(roots)
    }, ySyncPluginKey)
    page.manager.stopCapturing()
    view.focus()
    return true
  }

  /**
   * FR-LINK-001: a paste of a lone link with the caret in an empty paragraph
   * of the page's text makes a link block in that paragraph's place.
   */
  function pasteLinkBlock(view: EditorView, data: ClipboardData): boolean {
    if (!onlinkblockadded) return false
    const href = loneLink(data.getData('text/plain') ?? '')
    if (!href) return false
    const html = data.getData('text/html')
    if (html && !htmlIsLoneLink(html, href)) return false
    const { selection } = view.state
    if (!selection.empty || selection.$from.parent.content.size !== 0) return false
    const placed = placeLinkBlock(selection.from, selection.to, href)
    if (!placed) return false
    commandUndo = null
    onlinkblockadded(placed.id, placed.replaced)
    return true
  }

  /**
   * FR-LINK-046, FR-EDITOR-063: the popup beside the link of the page's text
   * the mouse is over, with where it goes on screen. `linkPopupAnchor` is the
   * link's element, read again when a choice is made.
   */
  let linkPopup = $state<{
    left: number
    top: number
    href: string
    canPreview: boolean
  } | null>(null)
  let linkPopupAnchor: HTMLAnchorElement | null = null
  let linkPopupTimer: ReturnType<typeof setTimeout> | null = null
  let linkPopupSuppressedAt: { x: number; y: number } | null = null
  let lastEditorPointer: { x: number; y: number } | null = null

  function trackEditorPointer(event: PointerEvent): void {
    lastEditorPointer = { x: event.clientX, y: event.clientY }
    if (
      linkPopupSuppressedAt &&
      Math.hypot(
        event.clientX - linkPopupSuppressedAt.x,
        event.clientY - linkPopupSuppressedAt.y,
      ) >= 2
    ) {
      linkPopupSuppressedAt = null
    }
  }

  function suppressLinkPopupAfterEdit(): void {
    hideLinkPopup()
    if (lastEditorPointer) {
      linkPopupSuppressedAt = { ...lastEditorPointer }
    }
  }

  /**
   * FR-EDITOR-063: find the ProseMirror mark range for any safe editable link
   * so Edit link and Remove link work on every inline link.
   */
  function linkRangeAt(
    anchor: HTMLAnchorElement,
  ): { from: number; to: number; href: string } | null {
    if (!editor || readOnly || !editor.view.editable) return null
    const { state } = editor
    const linkType = state.schema.marks.link
    if (!linkType || !anchor.isConnected) return null
    let position: number
    try {
      position = editor.view.posAtDOM(anchor, 0)
    } catch {
      return null
    }
    const range = getMarkRange(state.doc.resolve(position), linkType)
    const rawHref = anchor.getAttribute('href')?.trim() ?? ''
    if (!range || rawHref === '' || !safeLinkHref(rawHref)) return null
    return { from: range.from, to: range.to, href: rawHref }
  }

  /**
   * FR-LINK-046: the link of the page's text whose element is `anchor`, when
   * a block can be made of it, as for the link editor (FR-LINK-021).
   */
  function previewableLinkAt(
    anchor: HTMLAnchorElement,
  ): { from: number; to: number; href: string } | null {
    if (!onlinkblockadded || !editor || readOnly || !editor.view.editable) return null
    const { state } = editor
    const linkType = state.schema.marks.link
    if (!linkType || !anchor.isConnected) return null
    let position: number
    try {
      position = editor.view.posAtDOM(anchor, 0)
    } catch {
      return null
    }
    const range = getMarkRange(state.doc.resolve(position), linkType)
    const href = linkHref(anchor.getAttribute('href'))
    if (!range || !href || !linkBlockPlace(range.from, range.to)) return null
    return { from: range.from, to: range.to, href }
  }

  function keepLinkPopup(): void {
    if (linkPopupTimer) clearTimeout(linkPopupTimer)
    linkPopupTimer = null
  }

  function hideLinkPopup(): void {
    keepLinkPopup()
    linkPopup = null
    linkPopupAnchor = null
  }

  /** The pointer left the link or the popup; it may be on its way between. */
  function leaveLinkPopup(): void {
    keepLinkPopup()
    linkPopupTimer = setTimeout(hideLinkPopup, 250)
  }

  /** FR-LINK-046, FR-EDITOR-063: a mouse over an editable link shows the popup. */
  function enterLink(event: PointerEvent): void {
    if (event.pointerType !== 'mouse' || !(event.target instanceof Element)) return
    // Like the formatting toolbar, nothing shows while a selection is being
    // made: a button held down, or Shift.
    if (event.buttons !== 0 || event.shiftKey || bubblePointerDown || bubbleShiftDown) {
      return
    }
    if (linkPopupSuppressedAt) {
      const moved =
        (event.clientX === 0 && event.clientY === 0) ||
        Math.hypot(
          event.clientX - linkPopupSuppressedAt.x,
          event.clientY - linkPopupSuppressedAt.y,
        ) >= 2
      if (!moved) return
      linkPopupSuppressedAt = null
    }
    const anchor = event.target.closest('a')
    if (!(anchor instanceof HTMLAnchorElement) || !editorElement?.contains(anchor)) return
    const previewable = previewableLinkAt(anchor)
    const link = previewable ?? linkRangeAt(anchor)
    if (!link) return
    keepLinkPopup()
    // Below the link's last line, its end edge at the link's end (the
    // popup's own CSS moves it back by its width).
    const lines = anchor.getClientRects()
    const end = lines[lines.length - 1] ?? anchor.getBoundingClientRect()
    linkPopupAnchor = anchor
    linkPopup = {
      left: Math.max(144, Math.min(end.right, window.innerWidth - 8)),
      top: end.bottom + 8,
      href: link.href,
      canPreview: previewable !== null,
    }
  }

  /** FR-EDITOR-063: select the hovered link and open the inline link editor. */
  function editFromLinkPopup(): void {
    const anchor = linkPopupAnchor
    hideLinkPopup()
    if (!anchor || !editor || readOnly) return
    const range = linkRangeAt(anchor)
    if (!range) return
    editor
      .chain()
      .focus()
      .setTextSelection({ from: range.from, to: range.to })
      .run()
    openLinkEditor()
  }

  /** FR-EDITOR-063: unlink the hovered link in place while keeping its text. */
  function unlinkFromLinkPopup(): void {
    const anchor = linkPopupAnchor
    hideLinkPopup()
    if (!anchor || !editor || readOnly) return
    const range = linkRangeAt(anchor)
    const linkType = editor.state.schema.marks.link
    if (!range || !linkType) return
    editor.view.dispatch(
      editor.state.tr.removeMark(range.from, range.to, linkType),
    )
    editor.commands.focus()
    if (bubblePluginAttached) revision += 1
  }

  /** Keep the link popup inside the left viewport edge if its link is narrow. */
  function clampLinkPopup(node: HTMLElement): { update: () => void } {
    const clamp = () => {
      const rect = node.getBoundingClientRect()
      if (rect.left < 8 && linkPopup) {
        const nextLeft = Math.min(window.innerWidth - 8, linkPopup.left + (8 - rect.left))
        if (nextLeft !== linkPopup.left) {
          node.style.left = `${nextLeft}px`
        }
      }
    }
    queueMicrotask(clamp)
    return { update: () => queueMicrotask(clamp) }
  }

  function leaveLink(event: PointerEvent): void {
    if (!linkPopupAnchor || !(event.target instanceof Element)) return
    if (event.target.closest('a') !== linkPopupAnchor) return
    const next = event.relatedTarget
    if (next instanceof globalThis.Node && linkPopupAnchor.contains(next)) return
    leaveLinkPopup()
  }

  /**
   * FR-LINK-051: the action sheet of the link of the page's text a finger
   * held, with that link's element, read again when a choice is made.
   */
  let linkSheet = $state<{ anchor: HTMLAnchorElement; href: string } | null>(
    null,
  )

  /** FR-LINK-051: a held link the link editor could turn into a block. */
  function heldLink(target: Element): HTMLAnchorElement | null {
    const anchor = target.closest('a')
    if (!(anchor instanceof HTMLAnchorElement) || !editorElement?.contains(anchor)) {
      return null
    }
    // A link block's card has its own sheet (FR-LINK-050).
    if (anchor.closest('[data-section-widget-frame], .link-card')) return null
    return previewableLinkAt(anchor) ? anchor : null
  }

  /** FR-LINK-053: a card choice of the sheet makes a block of its link. */
  function chooseFromLinkSheet(anchor: HTMLAnchorElement, choice: LinkShownAs): void {
    if (choice === 'link') return
    showLinkPreview(choice, previewableLinkAt(anchor))
  }

  /** FR-LINK-046: a card choice of the popup makes a block of its link. */
  function chooseFromLinkPopup(choice: LinkShownAs): void {
    const anchor = linkPopupAnchor
    hideLinkPopup()
    if (choice === 'link' || !anchor) return
    showLinkPreview(choice, previewableLinkAt(anchor))
  }

  /** Move the popup to the page's body, above everything it could sit in. */
  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node)
    return {
      destroy() {
        node.remove()
      },
    }
  }

  /**
   * FR-LINK-021: the link the caret is in, when the link editor can make a
   * block of it: an `http` or `https` link in a paragraph of the page's text.
   */
  function linkToPreview(): { from: number; to: number; href: string } | null {
    revision
    if (!onlinkblockadded || !editor?.isActive('link')) return null
    const { state } = editor
    const linkType = state.schema.marks.link
    if (!linkType) return null
    const range = getMarkRange(state.doc.resolve(state.selection.from), linkType)
    const href = linkHref(editor.getAttributes('link').href)
    if (!range || !href || !linkBlockPlace(range.from, range.to)) return null
    return { from: range.from, to: range.to, href }
  }

  /**
   * FR-LINK-021, FR-LINK-042: a card choice of the link editor, or of the
   * popup beside a link (FR-LINK-046), makes a block of the link in that
   * layout.
   */
  function showLinkPreview(
    layout: LinkCardLayout,
    link: { from: number; to: number; href: string } | null = linkToPreview(),
  ): void {
    if (!link || !onlinkblockadded) return
    const placed = placeLinkBlock(link.from, link.to, link.href, layout)
    if (!placed) return
    commandUndo = null
    linkOpen = false
    editor?.commands.focus()
    if (bubblePluginAttached) revision += 1
    onlinkblockadded(placed.id, placed.replaced)
  }

  /**
   * FR-IMAGE-003: where the blocks of a paste or drop of image files go,
   * fixed when the files arrive. `at` holds the caret's place in the text as
   * a position in the page document, so text typed, removed, or received
   * from others while the images upload does not carry them elsewhere; a
   * plain ProseMirror mapping would lose it when a collaborator's change
   * re-renders the section. Without `at`, they go right after `section`.
   */
  interface BlockPlace {
    section: string
    at: Y.RelativePosition | null
  }

  function blockPlaceAt(
    view: EditorView,
    position: number,
  ): BlockPlace | null {
    const section = sectionIdAt(view.state.doc, position)
    if (!section) return null
    const ystate = ySyncPluginKey.getState(view.state)
    if (!ystate?.binding) return { section, at: null }
    try {
      return {
        section,
        at: absolutePositionToRelativePosition(
          position,
          ystate.type,
          ystate.binding.mapping,
        ),
      }
    } catch {
      return { section, at: null }
    }
  }

  /** The section and caret position a fixed place stands for now. */
  function resolveBlockPlace(
    view: EditorView,
    place: BlockPlace,
  ): { section: string; at: number | null } {
    const ystate = ySyncPluginKey.getState(view.state)
    if (!place.at || !ystate?.binding) return { section: place.section, at: null }
    let position: number | null = null
    try {
      position = relativePositionToAbsolutePosition(
        ystate.doc,
        ystate.type,
        place.at,
        ystate.binding.mapping,
      )
    } catch {
      position = null
    }
    if (position === null || position > view.state.doc.content.size) {
      return { section: place.section, at: null }
    }
    const section = sectionIdAt(view.state.doc, position)
    return section ? { section, at: position } : { section: place.section, at: null }
  }

  /**
   * Hand image files to the page, to add as blocks at `place` once they
   * uploaded (FR-IMAGE-002, FR-IMAGE-003). False when this editor cannot add
   * them, so nothing is uploaded: it is not bound to a page document, or
   * there is no section there.
   */
  function pasteFilesAt(files: File[], place: BlockPlace | null): boolean {
    if (!onpastefiles || !place || !recordsPageStructure()) return false
    const section = currentFlowSections().find(
      (entry) => entry.id === place.section,
    )
    if (!section) return false
    commandUndo = null
    onpastefiles(
      files,
      {
        sectionId: place.section,
        empty: section.type !== 'widget' && flowSectionValueEmpty(section),
      },
      (sections, blocks, replaceEmpty) => {
        // Null once this editor is gone: the page adds them without it.
        if (!editor) return null
        const where = resolveBlockPlace(editor.view, place)
        return insertPageSections(
          where.section,
          sections,
          blocks,
          // Only the block the files arrived in is taken away when empty.
          replaceEmpty && where.section === place.section,
          where.at,
        )
      },
    )
    return true
  }

  /**
   * FR-SECTION-059: hand copied blocks to the page, to add at the block
   * `sectionId` (FR-SECTION-075). `fixedCaret` is as for
   * `insertPageSections`; null adds them right after that block. False when
   * this editor cannot add them there.
   */
  function pasteBlocksAt(
    pageBlocks: PageClipboardBlock[],
    sectionId: string | null,
    fixedCaret?: number | null,
  ): boolean {
    if (!onpastepage || !sectionId) return false
    const section = currentFlowSections().find(
      (entry) => entry.id === sectionId,
    )
    if (!section) return false
    commandUndo = null
    // FR-SECTION-063: the clipboard is not trusted.
    onpastepage(
      sanitizePageBlocks(pageBlocks, flowContentExtensions()),
      {
        sectionId,
        empty: section.type !== 'widget' && flowSectionValueEmpty(section),
      },
      (sections, blocks, replaceEmpty, inside) =>
        insertPageSections(
          sectionId,
          sections,
          blocks,
          replaceEmpty,
          fixedCaret,
          inside,
        ),
    )
    return true
  }

  /** Where image files dropped at a point go, as a drop preview holds it. */
  type FileDropPlace = Pick<ImageDropPreview, 'section' | 'caret'>

  /**
   * FR-IMAGE-003: image files dropped beside the text, onto a block such as
   * an image or a table, or below the last block. They go right after the
   * last block that starts above the drop point.
   */
  function besideDropPlace(view: EditorView, y: number): FileDropPlace | null {
    const { doc } = view.state
    let section: string | null = null
    let offset = 0
    for (let index = 0; index < doc.childCount; index += 1) {
      const node = doc.child(index)
      const id = String(node.attrs.id ?? '')
      const dom = view.nodeDOM(offset)
      offset += node.nodeSize
      if (!id) continue
      // The block the drop preview hides is where the preview stands, so
      // the place does not flip with the room the preview makes.
      const box =
        dom instanceof Element && dom.getClientRects().length === 0
          ? view.dom.querySelector('[data-image-drop-preview]')
          : dom
      // Above the first block, they go after it.
      if (
        section === null ||
        (box instanceof Element && box.getBoundingClientRect().top <= y)
      ) {
        section = id
      }
    }
    return section ? { section, caret: null } : null
  }

  /** FR-IMAGE-003: image files dropped on the text go to the drop point. */
  function textDropPlace(
    view: EditorView,
    x: number,
    y: number,
  ): FileDropPlace | null {
    const point = view.posAtCoords({ left: x, top: y })
    if (!point) return null
    const caret = TextSelection.near(view.state.doc.resolve(point.pos)).to
    const section = sectionIdAt(view.state.doc, caret)
    return section ? { section, caret } : null
  }

  /**
   * Upload `files` and add them at `place`. A drop point in the text takes
   * the caret, as a paste there would, and fixes the place (FR-IMAGE-003).
   */
  function dropFilesAt(
    view: EditorView,
    files: File[],
    place: FileDropPlace,
  ): boolean {
    if (place.caret === null) {
      return pasteFilesAt(files, { section: place.section, at: null })
    }
    const selection = TextSelection.near(view.state.doc.resolve(place.caret))
    view.dispatch(view.state.tr.setSelection(selection))
    return pasteFilesAt(files, blockPlaceAt(view, selection.to))
  }

  /** Whether this editor adds dropped image files to its page. */
  function takesDroppedFiles(view: EditorView): boolean {
    return (
      flowMode && view.editable && !!onpastefiles && recordsPageStructure()
    )
  }

  /**
   * FR-IMAGE-052: the text block `id` holds nothing, so dropped images
   * replace it, as `insertPageSections` decides. Only that block is read: a
   * drag asks this as the pointer moves.
   */
  function emptyTextSection(doc: ProseMirrorNode, id: string): boolean {
    const range = sectionRange(doc, id)
    const node = range && !range.atom ? doc.nodeAt(range.from) : null
    if (node?.type.name !== SECTION_NODE || node.attrs.kind === 'heading') {
      return false
    }
    const host = document.createElement('div')
    host.appendChild(
      DOMSerializer.fromSchema(doc.type.schema).serializeFragment(node.content),
    )
    return flowSectionValueEmpty({ id, type: 'text', value: host.innerHTML })
  }

  function setFileDropPreview(
    view: EditorView,
    preview: ImageDropPreview | null,
  ): void {
    const current = imageDropPreviewKey.getState(view.state) ?? null
    if (sameImageDropPreview(current, preview)) return
    view.dispatch(view.state.tr.setMeta(imageDropPreviewKey, { preview }))
  }

  /**
   * FR-IMAGE-050–FR-IMAGE-054: show where the image files of a drag at
   * `drag` would be added, the place a drop there takes.
   */
  function previewFileDrop(
    view: EditorView,
    drag: FileDragPoint | null,
  ): boolean {
    if (!drag || drag.count === 0 || !takesDroppedFiles(view)) {
      setFileDropPreview(view, null)
      return false
    }
    const current = imageDropPreviewKey.getState(view.state) ?? null
    // FR-IMAGE-054: the room the preview makes does not move it.
    if (drag.over === 'preview' && current) {
      setFileDropPreview(view, { ...current, count: drag.count })
      return true
    }
    const place =
      drag.over === 'block'
        ? besideDropPlace(view, drag.y)
        : textDropPlace(view, drag.x, drag.y)
    if (!place) {
      setFileDropPreview(view, null)
      return false
    }
    // The same place as shown: what it replaces is already known, and kept
    // current as the document changes.
    const same =
      current?.section === place.section && current.caret === place.caret
    setFileDropPreview(view, {
      ...place,
      replace: same
        ? current.replace
        : emptyTextSection(view.state.doc, place.section),
      count: drag.count,
    })
    return true
  }

  /** FR-IMAGE-055: the place the drop preview shows, which it gives up. */
  function takeFileDropPreview(view: EditorView): FileDropPlace | null {
    const preview = imageDropPreviewKey.getState(view.state) ?? null
    setFileDropPreview(view, null)
    return preview
  }


  /**
   * Position in the page document for one end of a DOM range. An endpoint
   * inside an opaque section has no text position, so it maps to the edge of
   * that section that keeps the section itself out of the range.
   */
  function pageRangePosition(
    view: EditorView,
    node: globalThis.Node,
    offset: number,
    side: 'start' | 'end',
  ): number | null {
    const element = node instanceof Element ? node : node.parentElement
    const frame = element?.closest<HTMLElement>('[data-section-widget-frame]')
    if (frame && view.dom.contains(frame)) {
      const range = sectionRange(
        view.state.doc,
        frame.dataset.sectionWidgetFrame ?? '',
      )
      if (!range) return null
      return side === 'start' ? range.to : range.from
    }
    if (!view.dom.contains(node)) return null
    try {
      const atom = referenceAt(node)
      if (atom) return view.posAtDOM(atom, 0) + (side === 'end' ? 1 : 0)
      return view.posAtDOM(node, offset)
    } catch {
      return null
    }
  }

  /**
   * Cut the page text inside a native range that crosses opaque sections.
   * The widgets cut their own content; this editor only owns the page text.
   */
  function cutPageRange(view: EditorView, range: Range): (() => void) | null {
    if (!flowMode || readOnly || !view.editable) return null
    const from = pageRangePosition(
      view,
      range.startContainer,
      range.startOffset,
      'start',
    )
    const to = pageRangePosition(
      view,
      range.endContainer,
      range.endOffset,
      'end',
    )
    if (from === null || to === null) return null
    return removeAcrossBlocks(view, from, to, 'cut')
  }

  /**
   * FR-SECTION-026: from the start of a text or heading section that follows
   * an opaque block, step onto the caret target after that block, where
   * Backspace removes it. An empty text section is left to its own Backspace
   * handling, which removes the section first.
   */
  function focusBlockEndBefore(view: EditorView, backspace: boolean): boolean {
    const { doc, selection } = view.state
    const currentId = sectionIdAt(doc, selection.from)
    if (!currentId) return false
    const range = sectionTextRange(currentId)
    if (!range || selection.from > range.from) return false
    if (backspace) {
      const section = currentFlowSections().find(
        (entry) => entry.id === currentId,
      )
      if (
        section?.type === 'text' &&
        flowSectionValueEmpty(section) &&
        onBackspaceEmptySection
      ) {
        return false
      }
    }
    let previousId: string | null = null
    let found = false
    doc.forEach((node) => {
      if (found) return
      const id = String(node.attrs.id ?? '')
      if (id === currentId) found = true
      else previousId = id
    })
    if (!found || previousId === null) return false
    if (!sectionRange(doc, previousId)?.atom) return false
    const caret = view.dom.querySelector<HTMLElement>(
      `[data-block-end="${CSS.escape(previousId)}"]`,
    )
    if (!caret) return false
    caret.focus()
    return true
  }

  /**
   * FR-SECTION-093: from the end of a text or heading section that is
   * followed by an opaque block, step onto the caret target before that
   * block, where Delete removes it.
   */
  function focusBlockStartAfter(view: EditorView): boolean {
    const { doc, selection } = view.state
    const currentId = sectionIdAt(doc, selection.from)
    if (!currentId) return false
    const range = sectionTextRange(currentId)
    if (!range || selection.to < range.to) return false
    let nextId: string | null = null
    for (let index = 0; index + 1 < doc.childCount; index += 1) {
      if (String(doc.child(index).attrs.id ?? '') === currentId) {
        nextId = String(doc.child(index + 1).attrs.id ?? '')
        break
      }
    }
    if (!nextId || !sectionRange(doc, nextId)?.atom) return false
    const caret = view.dom.querySelector<HTMLElement>(
      `[data-block-start="${CSS.escape(nextId)}"]`,
    )
    if (!caret) return false
    caret.focus()
    return true
  }

  /** Make the editor's selection the one the browser placed in its text. */
  function adoptNativeSelection(view: EditorView): void {
    if (view.isDestroyed || !view.editable || !view.hasFocus()) return
    const range = view.dom.ownerDocument.getSelection()
    if (!range) return
    const { anchorNode, focusNode } = range
    if (!anchorNode || !focusNode) return
    if (!view.dom.contains(anchorNode) || !view.dom.contains(focusNode)) return
    let selection: Selection
    try {
      const { doc } = view.state
      selection = TextSelection.between(
        doc.resolve(view.posAtDOM(anchorNode, range.anchorOffset)),
        doc.resolve(view.posAtDOM(focusNode, range.focusOffset)),
      )
    } catch {
      return
    }
    if (view.state.selection.eq(selection)) return
    view.dispatch(
      view.state.tr.setSelection(selection).setMeta('addToHistory', false),
    )
  }

  function flowSectionValueEmpty(section: SerializedFlowSection): boolean {
    return section.type === 'heading'
      ? section.value.trim() === ''
      : isRichTextEmpty(section.value)
  }

  function sectionTextRange(
    id: string,
  ): { from: number; to: number } | null {
    if (!editor) return null
    const range = sectionRange(editor.state.doc, id)
    if (!range || range.atom) return null
    try {
      const start = Selection.findFrom(
        editor.state.doc.resolve(range.from + 1),
        1,
        true,
      )
      const end = Selection.findFrom(
        editor.state.doc.resolve(range.to - 1),
        -1,
        true,
      )
      if (!start || !end) return null
      return { from: start.from, to: end.to }
    } catch {
      return null
    }
  }

  /**
   * Move the caret into the neighboring virtual section when the arrow key is
   * pressed on the last (or first) line of the current one. Isolated section
   * nodes make ProseMirror fall back to its gap cursor at this boundary, which
   * showed up as a stray black line instead of a text caret.
   */
  function moveAcrossFlowSection(
    view: EditorView,
    direction: -1 | 1,
  ): boolean {
    if (!editor || !flowMode || !view.state.selection.empty) return false
    const currentId = sectionIdAt(view.state.doc, view.state.selection.from)
    if (!currentId) return false
    const current = sectionTextRange(currentId)
    if (!current) return false
    const cursor = view.coordsAtPos(view.state.selection.from)
    const first = view.coordsAtPos(current.from)
    const last = view.coordsAtPos(current.to)
    const tolerance = 3
    if (direction > 0) {
      if (Math.abs(cursor.top - last.top) > tolerance) return false
    } else if (Math.abs(cursor.top - first.top) > tolerance) {
      return false
    }
    const ids: string[] = []
    view.state.doc.forEach((node) => {
      if (
        node.type.name === SECTION_NODE ||
        node.type.name === WIDGET_NODE
      ) {
        ids.push(String(node.attrs.id))
      }
    })
    const index = ids.indexOf(currentId)
    const siblingId = ids[index + direction]
    if (!siblingId) return false
    if (sectionRange(view.state.doc, siblingId)?.atom) {
      // An opaque section owns its own editable widgets. Move the caret into
      // the page block through the app instead of a ProseMirror selection.
      onNavigateSection?.(
        direction > 0 ? 'next' : 'previous',
        currentId,
      )
      return true
    }
    const sibling = sectionTextRange(siblingId)
    if (!sibling) return false
    const anchor = view.coordsAtPos(
      direction > 0 ? sibling.from : sibling.to,
    )
    const hit = view.posAtCoords({
      left: cursor.left,
      top: anchor.bottom - 1,
    })
    const position = hit
      ? Math.min(Math.max(hit.pos, sibling.from), sibling.to)
      : direction > 0
        ? sibling.from
        : sibling.to
    const selection = inlineTextSelection(view.state.doc, position)
    if (!selection) return false
    view.dispatch(
      view.state.tr.setSelection(selection).scrollIntoView(),
    )
    return true
  }

  /**
   * Resolve a click in blank space inside the shared flow editor. The browser
   * caret is used when it lands in text; otherwise pick the nearest section
   * edge from the section boxes. Falling back to the document start here made
   * clicks near a later boundary jump to the first section.
   */
  function selectFlowCaretAtPoint(
    view: EditorView,
    event: MouseEvent,
  ): boolean {
    const doc = view.state.doc
    const range = caretRangeAtPoint(event.clientX, event.clientY)
    // A caret inside the editor can still belong to chrome the browser placed
    // over the document, such as the floating toolbar. Trust it only when it
    // lands in authored flow text; a gadget text node maps to an arbitrary
    // ProseMirror position and makes clicks in the gap jump to a later block.
    const flowTextAt = (node: globalThis.Node | null): boolean => {
      const element =
        node instanceof globalThis.Element ? node : (node?.parentElement ?? null)
      const section = element?.closest<HTMLElement>('[data-section-id]')
      if (!section || !view.dom.contains(section)) return false
      return section.closest('[data-section-widget-frame]') === null
    }
    if (
      range &&
      range.startContainer instanceof Text &&
      flowTextAt(range.startContainer) &&
      view.dom.contains(range.startContainer)
    ) {
      try {
        const caret = view.posAtDOM(
          range.startContainer,
          range.startOffset,
        )
        const selection = inlineTextSelection(doc, caret)
        if (selection) {
          view.focus()
          view.dispatch(
            view.state.tr.setSelection(selection).scrollIntoView(),
          )
          return true
        }
      } catch {
        // Fall through to the geometric fallback.
      }
    }

    const boxes: Array<{
      from: number
      to: number
      top: number
      bottom: number
    }> = []
    doc.forEach((section, offset) => {
      if (section.type.name !== SECTION_NODE) return
      const dom = view.nodeDOM(offset)
      if (!(dom instanceof HTMLElement)) return
      const rect = dom.getBoundingClientRect()
      boxes.push({
        from: offset + 1,
        to: offset + section.nodeSize - 1,
        top: rect.top,
        bottom: rect.bottom,
      })
    })

    let containing: (typeof boxes)[number] | null = null
    let previous: { position: number; bottom: number } | null = null
    let next: { position: number; top: number } | null = null
    for (const box of boxes) {
      if (box.top <= event.clientY && event.clientY <= box.bottom) {
        containing = box
      } else if (box.bottom < event.clientY) {
        previous = { position: box.to, bottom: box.bottom }
      } else if (next === null && box.top > event.clientY) {
        next = { position: box.from, top: box.top }
      }
    }

    let position: number | null = null
    let bias: -1 | 1 = 1
    if (containing !== null) {
      position =
        event.clientY - containing.top <=
        containing.bottom - event.clientY
          ? containing.from
          : containing.to
      bias =
        event.clientY - containing.top <=
        containing.bottom - event.clientY
          ? 1
          : -1
    } else if (previous !== null && next !== null) {
      const before = event.clientY - previous.bottom <= next.top - event.clientY
      position = before ? previous.position : next.position
      bias = before ? -1 : 1
    } else if (previous !== null) {
      position = previous.position
      bias = -1
    } else if (next !== null) {
      position = next.position
      bias = 1
    }
    if (position === null) return false
    const selection =
      inlineTextSelection(doc, position) ??
      (() => {
        try {
          const near = Selection.near(doc.resolve(position), bias)
          return near instanceof TextSelection ? near : null
        } catch {
          return null
        }
      })()
    if (!selection) return false
    view.focus()
    view.dispatch(
      view.state.tr.setSelection(selection).scrollIntoView(),
    )
    return true
  }

  /** Move the caret into a virtual section, keeping the visual column. */
  export function focusSection(
    id: string,
    atEnd = false,
    columnX: number | null = null,
  ): boolean {
    if (!editor) return false
    const range = sectionTextRange(id)
    if (!range) return false
    let position = atEnd ? range.to : range.from
    if (columnX !== null) {
      try {
        const boundary = editor.view.coordsAtPos(position)
        const hit = editor.view.posAtCoords({
          left: columnX,
          // Aim inside the first (or last) line rather than at its baseline.
          top: boundary.bottom - 1,
        })
        if (hit && hit.pos >= range.from && hit.pos <= range.to) {
          position = hit.pos
        }
      } catch {
        // Keep the section boundary when coordinates are unavailable.
      }
    }
    const selection = inlineTextSelection(editor.state.doc, position)
    if (!selection) return false
    editor.view.dispatch(editor.state.tr.setSelection(selection))
    editor.view.focus()
    return true
  }

  function reportReferences(): void {
    if (!editor || !onreferenceschange) return
    if (flowMode) {
      const next = new Map<string, string>()
      editor.state.doc.forEach((section) => {
        if (
          section.type.name !== WIDGET_NODE &&
          section.type.name !== SECTION_NODE
        ) {
          return
        }
        const id = String(section.attrs.id ?? '')
        if (id === '') return
        const references =
          section.type.name === SECTION_NODE && section.attrs.kind !== 'heading'
            ? extractReferencesFromNode(section)
            : []
        const key = references.length === 0 ? '[]' : JSON.stringify(references)
        next.set(id, key)
        if (lastSectionReferenceKeys.get(id) !== key) {
          onreferenceschange(references, id)
        }
      })
      for (const id of lastSectionReferenceKeys.keys()) {
        if (!next.has(id)) onreferenceschange([], id)
      }
      lastSectionReferenceKeys = next
      return
    }
    const references = extractReferencesFromNode(editor.state.doc)
    const key = references.length === 0 ? '[]' : JSON.stringify(references)
    if (key === lastReferenceIds) return
    lastReferenceIds = key
    onreferenceschange(references)
  }

  /** The label each reference's node holds, by its label element. */
  const storedReferenceLabels = new WeakMap<HTMLElement, string>()

  /**
   * FR-ACCESS-012, FR-EDITOR-065: show a reference's stored label, the
   * not-available-offline placeholder, or [Redacted] as real DOM text (never
   * hidden with font-size: 0 + CSS ::after generated content).
   */
  function showReferenceLabel(
    label: HTMLElement,
    mode: 'normal' | 'offline' | 'redacted',
  ): void {
    const text =
      mode === 'offline'
        ? OFFLINE_REFERENCE
        : mode === 'redacted'
          ? REDACTED_REFERENCE
          : (storedReferenceLabels.get(label) ?? label.textContent ?? '')
    if (label.textContent !== text) label.textContent = text
    label.toggleAttribute(OFFLINE_PLACEHOLDER_ATTRIBUTE, mode === 'offline')
  }

  /**
   * FR-EDITOR-060: ProseMirror turns a click on an inline atom node into a
   * non-collapsed NodeSelection before the click event fires. Distinguish a
   * single click selecting only that atom from a real drag or text selection.
   */
  function selectionCoversOnlyAtom(
    selection: globalThis.Selection | null,
    atom: Element,
    clickedAtomDirectly: boolean,
  ): boolean {
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return true
    }
    if (editor && editor.state.selection instanceof NodeSelection) {
      const nodeDom = editor.view.nodeDOM(editor.state.selection.from)
      if (
        nodeDom === atom ||
        (nodeDom instanceof Element &&
          (nodeDom.contains(atom) || atom.contains(nodeDom)))
      ) {
        return true
      }
    }
    if (!clickedAtomDirectly || selection.rangeCount !== 1) return false
    const range = selection.getRangeAt(0)
    if (atom.contains(range.startContainer) && atom.contains(range.endContainer)) {
      return true
    }
    return (
      range.startContainer === range.endContainer &&
      range.endOffset - range.startOffset === 1 &&
      range.startContainer.childNodes[range.startOffset] === atom
    )
  }

  function syncReferenceLabels(): void {
    if (!ready || !editor || Object.keys(referenceValues).length === 0) return
    const { state } = editor
    const nodeType = state.schema.nodes[REF_NODE]
    if (!nodeType) return
    const replacements: Array<{
      position: number
      attrs: Record<string, unknown>
    }> = []
    state.doc.descendants((node, position) => {
      if (node.type !== nodeType) return
      const docId = typeof node.attrs[REF_DOC_ATTR] === 'string' ? node.attrs[REF_DOC_ATTR] : ''
      const docSection =
        typeof node.attrs[REF_SECTION_ATTR] === 'string' && node.attrs[REF_SECTION_ATTR] !== ''
          ? node.attrs[REF_SECTION_ATTR]
          : null
      const docProperty =
        typeof node.attrs[REF_PROPERTY_ATTR] === 'string' &&
        node.attrs[REF_PROPERTY_ATTR] !== ''
          ? node.attrs[REF_PROPERTY_ATTR]
          : null
      if (docId === '') return
      const next =
        referenceValues[
          `${docId}|${docSection ?? ''}|${docProperty ?? ''}`
        ]
      if (
        next === undefined ||
        next === '' ||
        next === node.attrs.label ||
        // FR-ACCESS-012: the placeholder is drawn by the node view, never
        // stored in the page (it would be saved, synced, and copied).
        next === OFFLINE_REFERENCE
      ) {
        return
      }
      replacements.push({
        position,
        attrs: {
          ...node.attrs,
          label: next,
        },
      })
    })
    if (replacements.length === 0) return
    const transaction = state.tr.setMeta('addToHistory', false)
    for (const replacement of replacements.sort(
      (left, right) => right.position - left.position,
    )) {
      transaction.setNodeMarkup(
        replacement.position,
        undefined,
        replacement.attrs,
      )
    }
    editor.view.dispatch(transaction)
  }

  function decorateReferenceLabels(): void {
    if (!ready || !editor || !docHasNodeType(editor.state.doc, REF_NODE)) return
    for (const element of editor.view.dom.querySelectorAll<HTMLElement>(
      'span[data-doc-ref]',
    )) {
      const id = element.getAttribute('data-doc-ref') ?? ''
      const section = element.getAttribute('data-doc-section') || ''
      const property = element.getAttribute('data-doc-property') || ''
      const resolved = referenceValues[`${id}|${section}|${property}`]
      const redacted = resolved === REDACTED_REFERENCE
      const circular = resolved === CIRCULAR_REFERENCE
      // FR-ACCESS-012: not available offline is not a redaction; its label
      // stays the element's own text.
      const offline = resolved === OFFLINE_REFERENCE
      element.classList.toggle('reference-redacted', redacted)
      element.classList.toggle('reference-circular', circular)
      element.classList.toggle('reference-offline', offline)
      const label = element.querySelector<HTMLElement>(
        '.document-reference-label',
      )
      if (label) {
        showReferenceLabel(
          label,
          offline ? 'offline' : redacted ? 'redacted' : 'normal',
        )
      }
      const nextTitle = redacted
        ? REDACTED_REASON
        : offline
          ? OFFLINE_REASON
          : circular
            ? 'This reference points back to itself.'
            : null
      if (nextTitle !== null) {
        if (element.getAttribute('title') !== nextTitle) {
          element.setAttribute('title', nextTitle)
        }
      } else if (element.hasAttribute('title')) {
        element.removeAttribute('title')
      }
    }
  }

  function decorateUserMentionLabels(): void {
    if (!ready || !editor || !docHasNodeType(editor.state.doc, MENTION_NODE)) {
      return
    }
    for (const element of editor.view.dom.querySelectorAll<HTMLElement>(
      'span[data-user-id]',
    )) {
      const id = element.getAttribute('data-user-id') ?? ''
      if (id === '') continue
      const username = users.find((user) => user.id === id)?.username
      if (username) {
        const nextText = `@${username}`
        if (element.textContent !== nextText) element.textContent = nextText
      }
    }
  }

  function selectionTouchesReference(
    state: EditorState,
    { from, to }: { from: number; to: number } = state.selection,
  ): boolean {
    const atomTypes = [
      state.schema.nodes[REF_NODE],
      state.schema.nodes[MENTION_NODE],
    ].filter((type) => type !== undefined)
    if (atomTypes.length === 0) return false
    let found = false
    state.doc.nodesBetween(from, to, (node) => {
      if (atomTypes.includes(node.type)) {
        found = true
        return false
      }
      return undefined
    })
    return found
  }

  /**
   * A native selection can leave this editor and end in a neighboring section
   * or checklist label. Its ProseMirror selection rect would then point at
   * this editor alone, which places the toolbar at the wrong end (for example
   * at the checklist entry when the user selected upward into a text section).
   * The DOM range spans both endpoints, so use its rect for cross-editor
   * selections and keep ProseMirror's own rect for selections inside here.
   */
  function crossEditorSelectionRange(): Range | null {
    const viewDOM = editor?.view.dom
    if (!viewDOM) return null
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null
    }
    const range = selection.getRangeAt(0)
    if (!selection.anchorNode || !selection.focusNode) return null
    // Only the editor where the gesture started owns the toolbar. A selection
    // growing up out of a widget is anchored in the widget editor even while
    // the focus endpoint sits in the page text above it.
    if (!ownsDOMPosition(selection.anchorNode, viewDOM) || ownsDOMPosition(selection.focusNode, viewDOM)) {
      return null
    }
    return range
  }

  function crossEditorSelectionRect(): DOMRect | null {
    const range = crossEditorSelectionRange()
    if (!range) return null
    const rect = range.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return null
    // `getBoundingClientRect` unions containers and unrelated boxes with the
    // selected lines, so a multi-line selection can report a top at the page
    // edge and floating-ui flips the toolbar below it. Measure from the line
    // that holds the selection's document-order start instead.
    const start = document.createRange()
    start.setStart(range.startContainer, range.startOffset)
    start.collapse(true)
    const startRect = start.getBoundingClientRect()
    const bounds = selectionLineBounds([...range.getClientRects()], startRect)
    if (!bounds) return rect
    return new DOMRect(
      bounds.left,
      bounds.top,
      bounds.right - bounds.left,
      bounds.bottom - bounds.top,
    )
  }

  function selectToolbarEditorRange(): void {
    if (!editor) return
    const range = crossEditorSelectionRange()
    if (!range) return
    const { state, view } = editor
    const positions = rangePositions(view, range)
    if (!positions) return
    const selection = inlineTextSelection(
      state.doc,
      positions.from,
      positions.to,
    )
    if (!selection) return
    view.dispatch(state.tr.setSelection(selection))
  }

  function shouldShowBubbleMenu(
    state: EditorState,
    editable: boolean,
    view?: EditorView,
    element?: HTMLElement,
  ): boolean {
    if (
      !editable ||
      bubblePointerDown ||
      bubbleShiftDown ||
      referenceOpen ||
      mentionOpen ||
      slashOpen
    ) {
      return false
    }
    const crossEditorRange = crossEditorSelectionRange()
    if (crossEditorRange && editor) {
      // A range that only covers line breaks or the empty tail of a label has
      // nothing to format; keep the toolbar hidden.
      if (crossEditorRange.toString().trim() === '') return false
      const positions = rangePositions(editor.view, crossEditorRange)
      return positions !== null
    }
    const selectedText = state.selection.empty
      ? ''
      : state.doc.textBetween(state.selection.from, state.selection.to).trim()
    return (
      !state.selection.empty &&
      selectedText !== '' &&
      // The menu is appended to the body, so the extension's own
      // "related target is a child of the menu parent" check is always true
      // and it never hides on blur. Require focus here, or an interaction
      // with the toolbar itself, so a stale menu from another checklist entry
      // cannot stay on screen.
      (view === undefined ||
        view.hasFocus() ||
        Boolean(element?.contains(document.activeElement)))
    )
  }

  function currentReferenceOptions(): ReferenceDocumentOption[] {
    const query = referenceQuery.trim().toLowerCase()
    return referenceOptions
      .filter(
        (option) =>
          query === '' || option.title.toLowerCase().includes(query),
      )
      .slice(0, 8)
  }

  function referenceSectionOptions(): ReferencePickerRow[] {
    return referencePickerRows(
      referenceDetails,
      referenceDoc,
      referenceFallbackSection,
      referenceFallbackProperty,
    )
  }

  function hideReferenceTooltips(): void {
    for (const tooltip of document.querySelectorAll(
      '.document-reference-tooltip.visible',
    )) {
      tooltip.classList.remove('visible')
    }
  }

  let dismissedReferenceAt: number | null = null
  let dismissedMentionAt: number | null = null
  let dismissedSlashAt: number | null = null
  let mentionPlacement: 'above' | 'below' | null = null
  let slashPlacement: 'above' | 'below' | null = null
  let mentionLastPointer: { x: number; y: number } | null = null
  let mentionPointerMoved = false
  let slashLastPointer: { x: number; y: number } | null = null
  let slashPointerMoved = false

  function closeReferencePicker(dismiss = false): void {
    if (dismiss) {
      dismissedReferenceAt =
        referenceStart ?? (editor ? editor.state.selection.from - 1 : null)
    }
    referenceOpen = false
    referenceStage = 'document'
    referenceQuery = ''
    referenceStart = null
    referenceEnd = null
    referenceIndex = 0
    referenceDoc = null
    referenceSectionIndex = 0
    referenceFallbackSection = null
    referenceFallbackProperty = null
    referenceLoading = false
    referenceEditing = false
    referenceLoadError = ''
    referenceDetails = null
    referenceLoadToken += 1
  }

  function openReferencePicker(current: Editor): void {
    closeMentionPicker()
    const from = current.state.selection.from
    const coords = current.view.coordsAtPos(from)
    dismissedReferenceAt = null
    referenceStart = from - 1
    referenceEnd = null
    referenceQuery = ''
    referenceIndex = 0
    referenceDoc = null
    referenceSectionIndex = 0
    referenceFallbackSection = null
    referenceFallbackProperty = null
    referenceLoading = false
    referenceEditing = false
    referenceLoadError = ''
    referenceDetails = null
    referenceLoadToken += 1
    referenceStage = 'document'
    referenceAnchor = {
      left: coords.left,
      right: coords.left,
      top: coords.top,
      bottom: coords.bottom,
    }
    referenceOpen = true
  }

  async function loadReferenceDetails(
    option: ReferenceDocumentOption,
    targetSection: string | null = null,
    targetProperty: string | null = null,
  ): Promise<void> {
    const token = ++referenceLoadToken
    referenceLoading = loadReferenceTarget !== undefined
    referenceLoadError = ''
    referenceDetails = null
    if (loadReferenceTarget) {
      try {
        const details = await loadReferenceTarget(option.id as DocumentId)
        if (token !== referenceLoadToken) return
        referenceDetails = details
      } catch (error) {
        if (token !== referenceLoadToken) return
        referenceLoadError =
          error instanceof Error ? error.message : String(error)
      } finally {
        if (token === referenceLoadToken) referenceLoading = false
      }
    }
    if (token !== referenceLoadToken) return
    referenceFallbackSection = targetSection
    referenceFallbackProperty = targetProperty
    const sections = referenceSectionOptions()
    const index = sections.findIndex(
      (entry) =>
        entry.section === targetSection && entry.property === targetProperty,
    )
    referenceSectionIndex = Math.max(index, 0)
  }

  function chooseReferenceDocument(option: ReferenceDocumentOption): void {
    if (!referenceEditing && onDocumentReferencePick) {
      const start = referenceStart
      const end = editor?.state.selection.from
      if (editor && start !== null && end !== undefined) {
        editor.chain().focus().deleteRange({ from: start, to: end }).run()
      }
      closeReferencePicker()
      onDocumentReferencePick(option)
      return
    }
    referenceDoc = option
    referenceStage = 'section'
    referenceSectionIndex = 0
    referenceFallbackSection = null
    referenceFallbackProperty = null
    referenceQuery = ''
    void loadReferenceDetails(option)
  }

  function backToReferenceDocuments(): void {
    referenceStage = 'document'
    referenceQuery = ''
    referenceSectionIndex = 0
  }

  function openReferenceEditor(
    element: HTMLElement,
    range: { from: number; to: number },
    _clientX: number,
    _clientY: number,
  ): void {
    const referenceElement = element.closest('[data-doc-ref]') ?? element
    const docId = referenceElement.getAttribute('data-doc-ref') ?? ''
    if (!isDocumentId(docId)) return
    const docSection =
      referenceElement.getAttribute('data-doc-section') || null
    const docProperty =
      referenceElement.getAttribute('data-doc-property') ||
      (docSection === null ? 'title' : null)
    const option: ReferenceDocumentOption =
      referenceOptions.find((entry) => entry.id === docId) ?? {
        id: docId,
        title: referenceElement.textContent?.trim() || 'Document',
      }
    referenceDoc = option
    referenceStage = 'section'
    referenceEditing = true
    referenceQuery = ''
    referenceSectionIndex = 0
    referenceFallbackSection = null
    referenceFallbackProperty = null
    referenceStart = range.from
    referenceEnd = range.to
    const rect = referenceElement.getBoundingClientRect()
    referenceAnchor = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    }
    referenceOpen = true
    void loadReferenceDetails(option, docSection, docProperty)
  }

  function detectReferenceTrigger(current: Editor): void {
    if (!current.isFocused) return
    if (referenceOpen && !referenceEditing) {
      const { from, to } = current.state.selection
      if (
        from !== to ||
        referenceStart === null ||
        from < referenceStart
      ) {
        closeReferencePicker()
        return
      }
      const text = current.state.doc.textBetween(
        referenceStart,
        from,
        '\n',
        '\0',
      )
      if (!text.startsWith('#')) {
        closeReferencePicker()
        return
      }
      referenceQuery = text.slice(1)
      const options = currentReferenceOptions()
      if (referenceIndex >= options.length) referenceIndex = 0
      return
    }
    const { selection } = current.state
    if (!selection.empty || selection.from <= 0) return
    if (dismissedReferenceAt !== null) {
      const end = Math.min(selection.from, current.state.doc.content.size)
      const token =
        end > dismissedReferenceAt
          ? current.state.doc.textBetween(dismissedReferenceAt, end, '\n', '\0')
          : ''
      if (
        selection.from <= dismissedReferenceAt ||
        !token.startsWith('#') ||
        /\s/.test(token.slice(1))
      ) {
        dismissedReferenceAt = null
      } else {
        return
      }
    }
    const from = selection.from
    const previous = current.state.doc.textBetween(from - 1, from)
    if (previous !== '#') return
    const before = from >= 2 ? current.state.doc.textBetween(from - 2, from - 1) : ''
    if (before !== '' && !/\s/.test(before)) return
    openReferencePicker(current)
  }

  function currentMentionOptions(): MentionUser[] {
    // FR-PROFILE-060: a member is found by username or shown name.
    return userMentionOptions(users, mentionQuery, currentUser)
  }

  function closeMentionPicker(dismiss = false): void {
    if (dismiss) {
      dismissedMentionAt =
        mentionStart ?? (editor ? editor.state.selection.from - 1 : null)
    }
    mentionOpen = false
    mentionQuery = ''
    mentionStart = null
    mentionIndex = 0
    mentionAnchor = null
    mentionPlacement = null
    mentionLastPointer = null
    mentionPointerMoved = false
  }

  function positionMentionPicker(): void {
    const picker = mentionPickerElement
    const anchor = mentionAnchor
    if (!picker || !anchor) return
    const margin = 10
    const width = picker.offsetWidth || 260
    const height = picker.offsetHeight || 240
    let x = anchor.left
    if (x + width > window.innerWidth - margin) x = anchor.right - width
    x = Math.max(margin, Math.min(x, window.innerWidth - width - margin))
    if (mentionPlacement === null) {
      const belowFits = anchor.bottom + 8 + height <= window.innerHeight - margin
      const aboveFits = anchor.top - height - 8 >= margin
      const roomBelow = window.innerHeight - margin - (anchor.bottom + 8)
      const roomAbove = anchor.top - 8 - margin
      mentionPlacement =
        belowFits || (!aboveFits && roomBelow >= roomAbove) ? 'below' : 'above'
    }
    let y =
      mentionPlacement === 'above'
        ? anchor.top - height - 8
        : anchor.bottom + 8
    y = Math.max(margin, Math.min(y, window.innerHeight - height - margin))
    mentionPosition = { x, y }
  }

  function openMentionPicker(current: Editor): void {
    closeReferencePicker()
    const from = current.state.selection.from
    const coords = current.view.coordsAtPos(from)
    dismissedMentionAt = null
    mentionStart = from - 1
    mentionQuery = ''
    mentionIndex = 0
    mentionPlacement = null
    mentionLastPointer = null
    mentionPointerMoved = false
    mentionAnchor = {
      left: coords.left,
      right: coords.left,
      top: coords.top,
      bottom: coords.bottom,
    }
    mentionPosition = { x: coords.left, y: coords.bottom + 6 }
    mentionOpen = true
  }

  function detectMentionTrigger(current: Editor): void {
    // FR-EDITOR-061: never open the mention picker while the editor lacks focus.
    if (!current.isFocused) {
      if (!mentionOpen) return
      const active = document.activeElement
      if (!(active instanceof globalThis.Node && mentionPickerElement?.contains(active))) {
        closeMentionPicker()
      }
      return
    }
    if (mentionOpen) {
      const { from, to } = current.state.selection
      if (from !== to || mentionStart === null || from <= mentionStart) {
        closeMentionPicker()
        return
      }
      const text = current.state.doc.textBetween(
        mentionStart,
        from,
        '\n',
        '\0',
      )
      if (!text.startsWith('@') || /\s/.test(text.slice(1))) {
        closeMentionPicker()
        return
      }
      mentionQuery = text.slice(1)
      const options = currentMentionOptions()
      if (mentionIndex >= options.length) mentionIndex = 0
      return
    }
    const { selection } = current.state
    if (!selection.empty || selection.from <= 0) return
    // FR-EDITOR-061: keep Escape dismissal active until the caret leaves the
    // dismissed `@token` or starts a new `@` trigger.
    if (dismissedMentionAt !== null) {
      const end = Math.min(selection.from, current.state.doc.content.size)
      const token =
        end > dismissedMentionAt
          ? current.state.doc.textBetween(dismissedMentionAt, end, '\n', '\0')
          : ''
      if (
        selection.from <= dismissedMentionAt ||
        !token.startsWith('@') ||
        /\s/.test(token.slice(1))
      ) {
        dismissedMentionAt = null
      } else {
        return
      }
    }
    const from = selection.from
    if (current.state.doc.textBetween(from - 1, from) !== '@') return
    const before =
      from >= 2 ? current.state.doc.textBetween(from - 2, from - 1) : ''
    if (before !== '' && !/\s/.test(before)) return
    openMentionPicker(current)
  }

  function currentSectionCommandOptions(): SectionCommand[] {
    const hasHeading = Boolean(editor?.state.schema.nodes[HEADING_NODE])
    const available = sectionCommands.filter((command) => {
      if (command.type !== 'format') return true
      if (inlineOnly) return false
      if (
        (command.command === 'h1' ||
          command.command === 'h2' ||
          command.command === 'h3') &&
        (!flowMode || !hasHeading)
      ) {
        return false
      }
      return true
    })
    return filterSectionCommands(available, slashQuery)
  }

  function closeSlashPicker(dismiss = false): void {
    if (dismiss) {
      dismissedSlashAt =
        slashStart ?? (editor ? editor.state.selection.from - 1 : null)
    }
    slashOpen = false
    slashQuery = ''
    slashStart = null
    slashIndex = 0
    slashAnchor = null
    slashPlacement = null
    slashLastPointer = null
    slashPointerMoved = false
  }

  function positionSlashPicker(): void {
    const picker = slashPickerElement
    const anchor = slashAnchor
    if (!picker || !anchor) return
    const margin = 10
    const width = picker.offsetWidth || 280
    const height = picker.offsetHeight || 260
    let x = anchor.left
    if (x + width > window.innerWidth - margin) x = anchor.right - width
    x = Math.max(margin, Math.min(x, window.innerWidth - width - margin))
    // FR-EDITOR-064: anchor placement on open so filtering does not flip the
    // slash menu back and forth above and below the caret while typing.
    if (slashPlacement === null) {
      const belowFits = anchor.bottom + 8 + height <= window.innerHeight - margin
      const aboveFits = anchor.top - height - 8 >= margin
      const roomBelow = window.innerHeight - margin - (anchor.bottom + 8)
      const roomAbove = anchor.top - 8 - margin
      slashPlacement =
        belowFits || (!aboveFits && roomBelow >= roomAbove) ? 'below' : 'above'
    }
    let y =
      slashPlacement === 'above'
        ? anchor.top - height - 8
        : anchor.bottom + 8
    y = Math.max(margin, Math.min(y, window.innerHeight - height - margin))
    slashPosition = { x, y }
  }

  function openSlashPicker(current: Editor): void {
    closeReferencePicker()
    closeMentionPicker()
    const from = current.state.selection.from
    const coords = current.view.coordsAtPos(from)
    dismissedSlashAt = null
    slashStart = from - 1
    slashQuery = ''
    slashIndex = 0
    slashPlacement = null
    slashLastPointer = null
    slashPointerMoved = false
    slashAnchor = {
      left: coords.left,
      right: coords.left,
      top: coords.top,
      bottom: coords.bottom,
    }
    slashPosition = { x: coords.left, y: coords.bottom + 6 }
    slashOpen = true
  }

  function detectSlashTrigger(current: Editor): void {
    if (!onSectionCommand) return
    if (!current.isFocused) return
    if (slashOpen) {
      const { from, to } = current.state.selection
      if (from !== to || slashStart === null || from <= slashStart) {
        closeSlashPicker()
        return
      }
      const text = current.state.doc.textBetween(
        slashStart,
        from,
        '\n',
        '\0',
      )
      if (!text.startsWith('/') || /\s/.test(text.slice(1))) {
        closeSlashPicker()
        return
      }
      slashQuery = text.slice(1)
      const options = currentSectionCommandOptions()
      if (slashIndex >= options.length) slashIndex = 0
      return
    }
    const { selection } = current.state
    if (!selection.empty || selection.from <= 0) return
    if (dismissedSlashAt !== null) {
      const end = Math.min(selection.from, current.state.doc.content.size)
      const token =
        end > dismissedSlashAt
          ? current.state.doc.textBetween(dismissedSlashAt, end, '\n', '\0')
          : ''
      if (
        selection.from <= dismissedSlashAt ||
        !token.startsWith('/') ||
        /\s/.test(token.slice(1))
      ) {
        dismissedSlashAt = null
      } else {
        return
      }
    }
    const from = selection.from
    if (current.state.doc.textBetween(from - 1, from) !== '/') return
    const before =
      from >= 2 ? current.state.doc.textBetween(from - 2, from - 1) : ''
    if (before !== '' && !/\s/.test(before)) return
    openSlashPicker(current)
  }

  function applyFormatSlashCommand(
    current: Editor,
    command: SectionCommand,
    range: { from: number; to: number },
  ): void {
    const chain = current.chain().focus().deleteRange(range)
    switch (command.command) {
      case 'h1':
        chain.setHeading({ level: 1 }).run()
        break
      case 'h2':
        chain.setHeading({ level: 2 }).run()
        break
      case 'h3':
        chain.setHeading({ level: 3 }).run()
        break
      case 'bullet-list':
        chain.toggleBulletList().run()
        break
      case 'numbered-list':
        chain.toggleOrderedList().run()
        break
      case 'quote':
        chain.toggleBlockquote().run()
        break
      case 'code-block':
        chain.toggleCodeBlock().run()
        break
      default:
        chain.run()
        break
    }
  }

  function chooseSectionCommand(command: SectionCommand): void {
    if (!editor || slashStart === null) return
    const start = slashStart
    const end = editor.state.selection.from
    if (end < start) {
      closeSlashPicker()
      return
    }
    if (command.type === 'format') {
      closeSlashPicker()
      commandUndo = null
      applyFormatSlashCommand(editor, command, { from: start, to: end })
      if (flowMode) emitFlowSections()
      return
    }
    const text = editor.state.doc.textBetween(start, end, '\n', '\0')
    const sectionId = flowMode
      ? sectionIdAt(editor.state.doc, start)
      : undefined
    closeSlashPicker()
    commandUndo = null
    editor.chain().focus().deleteRange({ from: start, to: end }).run()
    if (flowMode) {
      const source = currentFlowSections().find(
        (section) => section.id === sectionId,
      )
      const cancel = onSectionCommand?.(
        command.command,
        source?.value ?? '',
        sectionId ?? undefined,
        sectionId
          ? (sections, blocks, replaceEmpty, inside) =>
              insertPageSections(
                sectionId,
                sections,
                blocks,
                replaceEmpty,
                undefined,
                inside,
              )
          : undefined,
      )
      emitFlowSections()
      if (typeof cancel === 'function') {
        commandUndo = { sectionId: sectionId ?? null, from: start, text, cancel }
      }
      return
    }
    const cancel = onSectionCommand?.(command.command, editor.getHTML())
    if (typeof cancel === 'function') {
      commandUndo = { sectionId: null, from: start, text, cancel }
    }
  }

  /** Drop an empty trailing section once the caret leaves it. */
  function trackFlowSectionFocus(current: Editor): void {
    if (!flowMode) return
    const id = current.state.selection.empty
      ? (() => {
          const at = sectionAt(
            current.state.doc,
            current.state.selection.from,
          )
          // An opaque section cannot hold a caret in this document.
          return at && at.kind !== 'widget' ? at.id : null
        })()
      : null
    const previous = lastSelectionSection
    lastSelectionSection = id
    if (!previous || previous === id || !onDiscardEmptySection) return
    if (suppressEmptySectionDiscard) return
    const sections = serializeFlowSections(current.state.doc)
    const last = sections[sections.length - 1]
    if (!last || last.id !== previous) return
    if (last.type === 'heading') {
      if (last.value.trim() !== '') return
    } else if (!isRichTextEmpty(last.value)) {
      return
    }
    onDiscardEmptySection(previous)
  }

  /** End of the last text block inside a virtual section. */
  function flowSectionTextEnd(
    doc: ProseMirrorNode,
    range: { from: number; to: number; contentTo: number },
  ): number {
    let end = range.contentTo
    doc.nodesBetween(range.from, range.to, (node, position) => {
      if (node.isTextblock) end = position + node.nodeSize - 1
      return true
    })
    return end
  }

  function undoSectionCommand(pending: NonNullable<typeof commandUndo>): void {
    const current = editor
    if (current && pending.text !== '') {
      const { doc } = current.state
      const range = pending.sectionId
        ? sectionRange(doc, pending.sectionId)
        : null
      if (!pending.sectionId || range) {
        // The structural sync may have rebuilt the document since the command
        // removed the text, so the recorded position can now fall between
        // blocks. Fall back to the end of the section's last text block.
        let position = pending.from
        const inline =
          range !== null &&
          position >= range.from &&
          position < range.contentTo &&
          doc.resolve(position).parent.isTextblock
        if (range && !inline) position = flowSectionTextEnd(doc, range)
        position = Math.max(0, Math.min(position, doc.content.size))
        let text = pending.text
        if (range && !inline) {
          // The rebuild dropped the whitespace that separated the command
          // from the preceding words; put it back.
          const resolved = doc.resolve(position)
          const before = resolved.parent.textBetween(
            Math.max(0, resolved.parentOffset - 1),
            resolved.parentOffset,
            '\n',
            '\0',
          )
          if (before !== '' && !/\s/.test(before)) text = ` ${text}`
        }
        const transaction = current.state.tr.insertText(text, position)
        const selection = inlineTextSelection(
          transaction.doc,
          position + text.length,
        )
        if (selection) transaction.setSelection(selection)
        current.view.dispatch(transaction.scrollIntoView())
      }
    }
    if (flowMode) {
      allowFlowPrune = true
      setTimeout(() => {
        allowFlowPrune = false
      }, 2000)
    }
    pending.cancel()
  }

  function insertMention(user: MentionUser): void {
    if (!editor || mentionStart === null) return
    const start = mentionStart
    const end = editor.state.selection.from
    const after = editor.state.doc.textBetween(
      end,
      Math.min(end + 1, editor.state.doc.content.size),
      '\n',
      '\0',
    )
    const needsSpace = after !== '' && !/\s/.test(after)
    closeMentionPicker()
    editor
      .chain()
      .focus()
      .deleteRange({ from: start, to: end })
      .insertContent([
        {
          type: MENTION_NODE,
          attrs: { [MENTION_USER_ATTR]: user.id, label: user.username },
        },
        ...(needsSpace ? [{ type: 'text' as const, text: ' ' }] : []),
      ])
      .run()
  }

  async function insertReference(
    option: ReferenceDocumentOption,
    section: string | null = null,
    property: string | null = null,
  ): Promise<void> {
    if (!editor || referenceStart === null) return
    const start = referenceStart
    const originalEnd = referenceEnd
    const editing = originalEnd !== null
    const selectionEnd = editor.state.selection.from
    let text = option.title || 'Untitled'
    closeReferencePicker()
    if (property && referencePropertyValueResolver) {
      try {
        const value = await referencePropertyValueResolver(
          option.id as DocumentId,
          property,
        )
        const cleaned = value.replace(/\s+/g, ' ').trim()
        if (cleaned !== '') text = cleaned
      } catch {
        // Keep the document title when the property cannot be resolved.
      }
    } else if (section && section !== 'title' && referenceValueResolver) {
      try {
        const value = await referenceValueResolver(option.id as DocumentId, section)
        const cleaned = value.replace(/\s+/g, ' ').trim()
        if (cleaned !== '') text = cleaned
      } catch {
        // Keep the document title when the section cannot be resolved.
      }
    }
    if (!editor) return
    const referenceNodeType = editor.state.schema.nodes[REF_NODE]
    if (!referenceNodeType) return
    if (editing) {
      const node = editor.state.doc.nodeAt(start)
      if (node?.type !== referenceNodeType || node.attrs[REF_DOC_ATTR] !== option.id) {
        return
      }
    } else {
      if (
        !editor.state.selection.empty ||
        editor.state.selection.from !== selectionEnd ||
        start < 0 ||
        selectionEnd < start ||
        selectionEnd > editor.state.doc.content.size
      ) {
        return
      }
      const query = editor.state.doc.textBetween(
        start,
        Math.min(selectionEnd, editor.state.doc.content.size),
        '\n',
        '\0',
      )
      if (!query.startsWith('#')) return
    }
    const reference = {
      type: REF_NODE,
      attrs: {
        [REF_DOC_ATTR]: option.id,
        [REF_SECTION_ATTR]: section,
        [REF_PROPERTY_ATTR]: property,
        label: text,
      },
    }
    // Editing replaces the existing atom in place and keeps the surrounding
    // whitespace. Creating a new reference appends the usual trailing space.
    const content = editing
      ? [reference]
      : [reference, { type: 'text' as const, text: ' ' }]
    editor
      .chain()
      .focus()
      .deleteRange({
        from: start,
        to: editing ? (originalEnd ?? selectionEnd) : selectionEnd,
      })
      .insertContent(content)
      .run()
    reportReferences()
  }

  function insertSelectedReferenceSection(): void {
    const option = referenceDoc
    if (!option) return
    const sections = referenceSectionOptions()
    const selected = sections[referenceSectionIndex]
    void insertReference(
      option,
      selected?.section ?? null,
      selected?.property ?? null,
    )
  }

  const editReference = (event: Event) => {
    if (!editor || isLocked()) return
    if (
      !(event.target instanceof Element) ||
      !ownsDOMPosition(event.target, editor.view.dom)
    ) {
      return
    }
    const detail = (
      event as CustomEvent<{
        position: number
        clientX: number
        clientY: number
      }>
    ).detail
    if (!detail || typeof detail.position !== 'number') return
    const nodeType = editor.state.schema.nodes[REF_NODE]
    let start = detail.position
    let node = editor.state.doc.nodeAt(start)
    for (const offset of [-1, 1, -2, 2, -3, 3]) {
      if (node?.type === nodeType) break
      start = detail.position + offset
      node = editor.state.doc.nodeAt(start)
    }
    if (node?.type !== nodeType) return
    referenceEditing = true
    editor.chain().focus().setNodeSelection(start).run()
    openReferenceEditor(
      event.target as HTMLElement,
      {
        from: start,
        to: start + node.nodeSize,
      },
      detail.clientX,
      detail.clientY,
    )
  }

  // ProseMirror reads what the composition left in a microtask after its
  // end; an edit it left pending is reported after that.
  const endComposition = () => {
    queueMicrotask(() => {
      if (editPending && editor) reportEdit(editor)
    })
  }

  const handleBubblePointerDown = (event: PointerEvent): void => {
    if (event.button > 0 || !editor) return
    const target = event.target as HTMLElement | null
    if (!target || typeof target.nodeType !== 'number') return
    if (!ownsDOMPosition(target, editor.view.dom)) {
      // Pressing anywhere outside this editor hides its toolbar, unless the
      // press is on the toolbar itself (formatting controls, link panel, or
      // color menu). Without this, a checklist label editor that never had
      // focus keeps its toolbar after the user clicks elsewhere.
      if (!toolbarElement?.contains(target)) bubbleMenuController.hide()
      return
    }
    bubblePointerDown = true
    // A press reports the modifier too, which covers a Shift key event the
    // page never saw (pressed or released while another window had focus).
    bubbleShiftDown = event.shiftKey
    if (!editor.state.selection.empty) bubbleMenuController.hide()
  }

  const handleLazyBubblePointerDown = (event: PointerEvent): void => {
    if (event.button > 0 || !editor || isLocked() || bubblePluginAttached) return
    const target = event.target as HTMLElement | null
    if (!target || typeof target.nodeType !== 'number') return
    if (!ownsDOMPosition(target, editor.view.dom)) return
    bubblePointerDown = true
    bubbleShiftDown = event.shiftKey
    activateToolbarSync()
  }

  const handleBubblePointerUp = (): void => {
    if (!bubblePointerDown) return
    bubblePointerDown = false
    if (crossEditorSelectionRange()) {
      // The page bridge finalizes its pointer range after native mouseup.
      requestAnimationFrame(() => {
        if (!editor || !crossEditorSelectionRect()) return
        if (!shouldShowBubbleMenu(editor.state, editor.isEditable)) return
        requestBubbleShow(false)
      })
      return
    }
    if (!editor || !shouldShowBubbleMenu(editor.state, editor.isEditable)) {
      scheduleToolbarRelease()
      return
    }
    requestBubbleShow(true)
  }

  const handleBubblePointerCancel = (): void => {
    bubblePointerDown = false
    scheduleToolbarRelease()
  }

  const handleBubbleWindowBlur = (): void => {
    bubblePointerDown = false
    bubbleShiftDown = false
    scheduleToolbarRelease()
  }

  const handleBubbleKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Shift') {
      // Any key without the modifier proves Shift is up, even when its
      // keyup was missed.
      if (bubbleShiftDown && !event.shiftKey) bubbleShiftDown = false
      return
    }
    if (bubbleShiftDown) return
    // Typing a capital letter in the toolbar's own link field must not hide
    // the toolbar that holds the field.
    const target = event.target
    if (target instanceof globalThis.Node && toolbarElement?.contains(target)) {
      return
    }
    bubbleShiftDown = true
    bubbleMenuController.hide()
  }

  const handleBubbleKeyUp = (event: KeyboardEvent): void => {
    if (!bubbleShiftDown || event.shiftKey) return
    bubbleShiftDown = false
    if (!editor || bubblePointerDown) return
    if (crossEditorSelectionRange()) {
      showBubbleForAnchor()
      return
    }
    // Every editor on the page hears this key. Require focus so only the
    // editor that owns the selection shows its toolbar.
    if (
      bubbleMenuVisible ||
      !shouldShowBubbleMenu(
        editor.state,
        editor.isEditable,
        editor.view,
        toolbarElement ?? undefined,
      )
    ) {
      return
    }
    requestBubbleShow(true)
  }

  const repositionCrossEditorBubbleMenu = (): void => {
    // A visible toolbar follows the same selection while it grows into a
    // neighboring editor. ProseMirror gets no transaction for that part, so
    // ask the bubble menu to recompute against the DOM range.
    if (!editor || !bubblePluginAttached || !bubbleMenuVisible) return
    if (!crossEditorSelectionRange()) {
      setBubbleFlip(true)
      return
    }
    setBubbleFlip(false)
    if (!shouldShowBubbleMenu(editor.state, editor.isEditable)) return
    editor.view.dispatch(
      editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'updatePosition'),
    )
  }

  const showBubbleForAnchor = (): void => {
    if (!editor || isLocked() || !crossEditorSelectionRect()) return
    if (!shouldShowBubbleMenu(editor.state, editor.isEditable)) return
    requestBubbleShow(false)
  }

  function attachBubbleMenu(element: HTMLDivElement): () => void {
    const current = editor
    if (!current || current.isDestroyed) return () => {}
    const unregisterBubbleMenu = registerRichTextBubbleMenu(
      bubbleMenuController,
    )
    const initialFlip = !crossEditorSelectionRange()
    bubbleFlipAllowed = initialFlip
    current.registerPlugin(
      BubbleMenuPlugin({
        editor: current,
        element,
        pluginKey: BUBBLE_MENU_KEY,
        getReferencedVirtualElement: () => {
          const rect = crossEditorSelectionRect()
          return rect
            ? {
                getBoundingClientRect: () => rect,
                getClientRects: () => [rect],
              }
            : null
        },
        // Selection changes must reposition right away. The default 250ms
        // debounce leaves a re-shown menu at its previous coordinates.
        updateDelay: 0,
        appendTo: () => document.body,
        shouldShow: ({ editor: active, state, view, element: menuElement }) =>
          shouldShowBubbleMenu(
            state,
            active.isEditable,
            view,
            menuElement as HTMLElement | undefined,
          ),
        options: {
          placement: 'top',
          offset: 8,
          strategy: 'fixed',
          flip: initialFlip ? {} : false,
          // The extension reveals the toolbar before floating-ui computes
          // coordinates, so a menu hidden during a drag re-appears at its
          // stale spot (or the CSS default 0,0). Keep it invisible until
          // the position has been measured for the current selection.
          onShow: () => {
            bubbleMenuVisible = true
            scheduleRevisionBump()
            if (bubblePluginAttached) {
              setBubbleFlip(!crossEditorSelectionRange())
            }
            // Each editor owns a toolbar on document.body. Showing this one
            // must remove any toolbar another editor left on screen.
            showExclusiveRichTextBubbleMenu(bubbleMenuController)
            if (!element) return
            element.style.visibility = 'hidden'
            const reposition = (): void => {
              if (!editor || !bubblePluginAttached || !element.isConnected) {
                return
              }
              editor.view.dispatch(
                editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'updatePosition'),
              )
            }
            queueMicrotask(reposition)
            // Firefox can measure the hidden toolbar before it has a real
            // height, which leaves it overlapping the selection. Measure
            // again once the browser has laid it out.
            requestAnimationFrame(reposition)
          },
          onHide: () => {
            bubbleMenuVisible = false
            if (bubblePluginAttached) scheduleToolbarRelease()
          },
        },
      }),
    )
    bubblePluginAttached = true
    if (pendingBubbleShow) {
      const pending = pendingBubbleShow
      pendingBubbleShow = null
      setBubbleFlip(pending.flip)
      current.view.dispatch(
        current.state.tr.setMeta(
          BUBBLE_MENU_KEY,
          bubbleMenuVisible ? 'updatePosition' : 'show',
        ),
      )
    }
    document.addEventListener('pointerdown', handleBubblePointerDown, true)
    document.addEventListener('pointerup', handleBubblePointerUp, true)
    document.addEventListener('pointercancel', handleBubblePointerCancel, true)
    document.addEventListener('keydown', handleBubbleKeyDown, true)
    document.addEventListener('keyup', handleBubbleKeyUp, true)
    document.addEventListener('selectionchange', repositionCrossEditorBubbleMenu)
    // The page bridge blocks ProseMirror's selection reader for a range that
    // ends inside an opaque section. The floating toolbar still follows the
    // whole DOM selection through this forwarded event.
    document.addEventListener(
      'planrs-bridge-selectionchange',
      repositionCrossEditorBubbleMenu,
    )
    window.addEventListener('blur', handleBubbleWindowBlur)
    return () => {
      bubblePluginAttached = false
      bubbleMenuVisible = false
      pendingBubbleShow = null
      unregisterBubbleMenu()
      document.removeEventListener('pointerdown', handleBubblePointerDown, true)
      document.removeEventListener('pointerup', handleBubblePointerUp, true)
      document.removeEventListener(
        'pointercancel',
        handleBubblePointerCancel,
        true,
      )
      document.removeEventListener('keydown', handleBubbleKeyDown, true)
      document.removeEventListener('keyup', handleBubbleKeyUp, true)
      document.removeEventListener(
        'selectionchange',
        repositionCrossEditorBubbleMenu,
      )
      document.removeEventListener(
        'planrs-bridge-selectionchange',
        repositionCrossEditorBubbleMenu,
      )
      window.removeEventListener('blur', handleBubbleWindowBlur)
      if (editor && !editor.isDestroyed) {
        editor.unregisterPlugin(BUBBLE_MENU_KEY)
      }
      element.remove()
    }
  }

  function mountEditor(host: HTMLDivElement, writable: boolean): () => void {
    // FR-EDITOR-048: check the shared text against this build's schema
    // before binding to it, and on every change after. The observer is
    // registered before the binding's, so the editor is blocked before the
    // binding renders a change it could not write back intact.
    // DR-0068 5d-1: a label's `doc` is bound in place of a root, and only
    // what it holds is checked, never the element itself.
    const sharedText = collaboration
      ? (collaboration.fragment ??
        collaboration.doc.getXmlFragment(richTextRoot(collaboration.section)))
      : null
    const sharedSchema = sharedText
      ? getSchema(
          editorSchemaExtensions({
            flow: flowMode,
            sectionWidgets: !!sectionContext,
          }),
        )
      : null
    const sharedMisfit = (
      type: Y.XmlFragment | Y.XmlText,
      schema: Schema,
    ): string | null =>
      type === sharedText
        ? richTextContentMisfit(type, schema)
        : richTextMisfit(type, schema)
    const checkSharedText: Parameters<Y.XmlFragment['observeDeep']>[0] = (
      events,
    ) => {
      if (schemaBlocked || !sharedSchema) return
      for (const event of events) {
        const target: unknown = event.target
        if (
          (target instanceof Y.XmlFragment || target instanceof Y.XmlText) &&
          sharedMisfit(target, sharedSchema) !== null
        ) {
          blockUnknownSchema()
          return
        }
      }
    }
    if (sharedText && sharedSchema && sharedMisfit(sharedText, sharedSchema)) {
      blockUnknownSchema()
    }
    sharedText?.observeDeep(checkSharedText)
    // FR-CHECK-082: seen before any observer, the binding's among them,
    // reacts to the removal.
    const boundUnit = collaboration?.fragment ?? null
    const watchBoundUnit = () => {
      if (boundUnit && !boundUnitRemoved && unitRemoved(boundUnit)) {
        boundUnitRemoved = true
      }
    }
    if (boundUnit) collaboration?.doc.on('beforeObserverCalls', watchBoundUnit)
    // FR-EDITOR-067: omit editing-only extensions (`Dropcursor`, `ListKeymap`,
    // `UndoRedo`, `Placeholder`, `OpaqueInlineMarks`, `ImageDropPreview`, link
    // autolink/paste plugins, input/paste rules) when mounted read-only while
    // keeping the full rendering schema and collaboration sync intact.
    const schemaExtensions = editorSchemaExtensions({
      flow: flowMode,
      sectionWidgets: !!sectionContext,
      undoRedo: !collaboration && writable,
      nodes: {
        documentReference: DocumentReference,
        userMention: UserMention,
        flowSection: FlowSectionNode.configure({ context: sectionContext }),
        sectionWidget: SectionWidgetNode.configure({
          context: sectionContext,
        }),
      },
    }).map((ext) => {
      if (writable) return ext
      if (ext.name === 'starterKit') {
        return ext.configure({ dropcursor: false, listKeymap: false })
      }
      if (ext.name === 'link') {
        return ext.configure({ autolink: false, linkOnPaste: false })
      }
      return ext
    })
    editor = new Editor({
      element: host,
      editable: !isLocked(),
      enableInputRules: writable,
      enablePasteRules: writable,
      extensions: [
        ...(collaboration ? [SchemaBlockGuard] : []),
        ...(collaboration?.fragment ? [BoundUnitGuard] : []),
        // FR-WS-016: the schema comes from one list, which
        // `schemaFingerprint.ts` describes.
        ...schemaExtensions,
        HardBreakFill,
        ...(writable ? [OpaqueInlineMarks] : []),
        // FR-IMAGE-050: the page shows where dragged image files would go.
        ...(writable && flowMode
          ? [
              ImageDropPreviewExtension.configure({
                emptyBlock: emptyTextSection,
              }),
            ]
          : []),
        ...(writable
          ? [
              Placeholder.configure({
                placeholder: ({ node }) =>
                  flowMode && node.type.name === HEADING_NODE
                    ? 'Heading'
                    : placeholder,
              }),
            ]
          : []),
        ...(collaboration
          ? [
              Collaboration.configure({
                // DR-0068 5d-1: a label binds its `doc` element, making no
                // root; any other text binds its section's root.
                ...(collaboration.fragment
                  ? { fragment: collaboration.fragment }
                  : {
                      document: collaboration.doc,
                      // NFR-RELIABILITY-025: rich text lives in `text:` roots.
                      field: richTextRoot(collaboration.section),
                    }),
                // FR-EDITOR-048: content the schema cannot represent is
                // reported instead of deleted, and the binding stops writing.
                // The binding also reports known content arranged as the
                // schema refuses; the editor stops the same way, and says
                // what it knows of the reason.
                ySyncOptions: {
                  onInvalidContent: () =>
                    blockUnknownSchema(
                      !sharedText ||
                        !sharedSchema ||
                        sharedMisfit(sharedText, sharedSchema) !== null,
                    ),
                },
                // An editor taking over from another (a label moved to its
                // root by its first edit) goes on at its caret. The binding
                // renders while the editor is being built, before `editor`
                // is set and the view may dispatch. (Collaboration puts its
                // own option over `ySyncOptions.onFirstRender`.)
                onFirstRender: () => queueMicrotask(focusInitialSelection),
              }),
              collaborationCaret(collaboration, flowMode),
            ]
          : []),
      ],
      content: collaboration
        ? ''
        : flowMode
          ? flowDocumentJSON(flowSections ?? [], flowContentExtensions())
          : (doc ?? normalizeRichText(value)),
      editorProps: {
        /**
         * Opaque sections host their own editors. A caret inside one is not a
         * position in this document, so keep this editor's selection instead of
         * letting ProseMirror map it to the atom and overwrite the nested
         * editor's caret (or its focus) with a node selection.
         */
        adjustSelectionFromDOM: (view, selection) => {
          if (!sectionContext || selection.$from.doc !== view.state.doc) {
            return selection
          }
          // FR-EDITOR-031: this selection comes from a press on this editor's
          // own text, not from the DOM. Firefox leaves the DOM selection in
          // the field that just lost focus, which is no reason to refuse it.
          if (pointerPlacingSelection) return selection
          const domSelection = window.getSelection()
          if (!domSelection || domSelection.rangeCount === 0) {
            return selection
          }
          const range = domSelection.getRangeAt(0)
          const insideOpaqueEditor = (
            node: globalThis.Node | null,
          ): boolean => {
            const element =
              node instanceof Element ? node : (node?.parentElement ?? null)
            const editorElement = element?.closest('.rich-text-content')
            if (!editorElement || editorElement === view.dom) return false
            return (
              editorElement.closest('[data-section-widget-frame]') !== null
            )
          }
          if (
            insideOpaqueEditor(range.startContainer) ||
            insideOpaqueEditor(range.endContainer)
          ) {
            return view.state.selection
          }
          return selection
        },
        handleClick: (view, position, event) => {
          if (!flowMode || !view.editable) return false
          const isValidGap = (
            GapCursor as unknown as {
              valid: (position: ResolvedPos) => boolean
            }
          ).valid(view.state.doc.resolve(position))
          if (!isValidGap) return false
          // A click in the gap between two isolated sections would otherwise
          // leave ProseMirror's gap cursor (the black horizontal line). Use the
          // browser's nearest caret instead, so clicking there behaves like
          // clicking the adjacent line.
          return selectFlowCaretAtPoint(view, event)
        },
        clipboardTextSerializer: (slice) =>
          clipboardTextFromSlice(
            slice,
            (userId, label) =>
              users.find((user) => user.id === userId)?.username || label,
          ),
        handleDOMEvents: {
          mousedown: (view, event) => {
            const target = event.target
            if (
              target instanceof Element &&
              target.closest('.rich-text-content') === view.dom
            ) {
              // Covers ProseMirror's own handler, which runs right after this
              // one in the same listener.
              pointerPlacingSelection = true
              queueMicrotask(() => {
                pointerPlacingSelection = false
              })
            }
            // Read-only sections share one native selection with the rest of
            // the page. ProseMirror's mousedown handler prevents the browser's
            // selection and clamps drags to this editor, which stopped readers
            // from selecting text across references, headings, and neighboring
            // sections. Let the browser own selection there; ProseMirror still
            // syncs it back from selectionchange for awareness.
            const native =
              readOnly ||
              nativeSelection ||
              Boolean(view.dom.closest('[data-selection-bridge]'))
            // FR-EDITOR-030: with its own mousedown handler skipped, the
            // editor learns the clicked position only from a later selection
            // change. Firefox places the caret before it focuses the editor,
            // so no change follows, and the editor then writes its previous
            // selection back over the click. Hand it the position first.
            if (native && !readOnly) {
              setTimeout(() => adoptNativeSelection(view), 0)
            }
            return native
          },
          // Reorder drags from checklists and tables move their source item;
          // they must never insert their payload as text here. Refuse to mark
          // the editor as a drop target on dragover, but still claim the drop.
          dragover: (_view, event) =>
            isInternalDrag(event.dataTransfer ?? null),
          drop: (_view, event) => suppressInternalDrag(event as DragEvent),
          // FR-SECTION-066: undo and redo the browser starts itself (its Edit
          // menu) would only take back its own edits of the editable text.
          // They walk the page's history, as the shortcuts do.
          beforeinput: (view, event) => {
            const { inputType } = event as InputEvent
            if (inputType !== 'historyUndo' && inputType !== 'historyRedo') {
              return false
            }
            event.preventDefault()
            if (!view.editable) return true
            const direction = inputType === 'historyUndo' ? 'undo' : 'redo'
            if (pageUndoTimeline.can(direction)) {
              void pageUndoTimeline.step(direction)
            } else {
              stepOwnHistory(direction)
            }
            return true
          },
        },
        handleDrop: (view, event, _slice, moved) => {
          if (moved || !carriesFiles(event.dataTransfer)) return false
          // FR-IMAGE-055: a drop on the page text or on the preview goes
          // where the preview stands.
          const previewed = flowMode ? takeFileDropPreview(view) : null
          // FR-IMAGE-004: files never land as text, and the browser never
          // opens them; only image files dropped on the page text are kept.
          const files = transferImageFiles(event.dataTransfer)
          if (
            files.length === 0 ||
            !flowMode ||
            !view.editable ||
            !recordsPageStructure()
          ) {
            return true
          }
          // FR-IMAGE-003: the images go where they were dropped, a place
          // fixed now.
          const place =
            previewed ?? textDropPlace(view, event.clientX, event.clientY)
          if (place) dropFilesAt(view, files, place)
          return true
        },
        handlePaste: (view, event, slice) => {
          // A paste command hands over what it read; a paste the editor took
          // from the browser itself has it on the event.
          const data: ClipboardData | null =
            pastedContent ??
            (event.clipboardData
              ? ClipboardContent.fromDataTransfer(event.clipboardData)
              : null)
          if (!data) return false
          const checklistEntries = parseChecklistClipboard(
            data.getData(CHECKLIST_CLIPBOARD_MIME),
          )
          // FR-SECTION-059: a copied run of blocks is rebuilt as blocks.
          // Entries copied inside a checklist are one such block: pasted
          // into the text of a page document they make a checklist, placed
          // and recorded like any other pasted block (FR-SECTION-075).
          const pageBlocks: PageClipboardBlock[] | null =
            flowMode && onpastepage && view.editable
              ? (parsePageClipboard(data.getData(PAGE_CLIPBOARD_MIME)) ??
                (checklistEntries && recordsPageStructure()
                  ? [{ type: 'checklist', entries: checklistEntries }]
                  : null))
              : null
          if (
            pageBlocks &&
            pasteBlocksAt(
              pageBlocks,
              sectionIdAt(view.state.doc, view.state.selection.to),
            )
          ) {
            event.preventDefault()
            return true
          }
          // FR-IMAGE-002: image files without plain text are images to add.
          // A copy that also has text (spreadsheet cells come with a picture
          // of themselves) pastes its text. Blocks copied in planrs come with
          // a picture of an image block, and are pasted above as the blocks
          // they are, naming the same images (FR-IMAGE-026).
          // Only an editor that adds blocks to the page's history takes them;
          // otherwise the paste goes on as any other.
          const pastedFiles =
            flowMode && onpastefiles && view.editable && recordsPageStructure()
              ? transferImageFiles(event.clipboardData)
              : []
          const pastedText =
            event.clipboardData?.getData('text/plain') ??
            data.getData('text/plain') ??
            ''
          if (
            pastedFiles.length > 0 &&
            pastedText.trim() === '' &&
            pasteFilesAt(pastedFiles, blockPlaceAt(view, view.state.selection.to))
          ) {
            event.preventDefault()
            return true
          }
          if (checklistEntries && onpastechecklist) {
            event.preventDefault()
            commandUndo = null
            const sectionId = flowMode
              ? (sectionIdAt(view.state.doc, view.state.selection.from) ??
                undefined)
              : undefined
            // FR-SECTION-063: the clipboard is not trusted.
            onpastechecklist(
              sanitizeChecklistEntries(
                checklistEntries,
                flowContentExtensions(),
              ),
              sectionId,
            )
            return true
          }
          const planrsSlice = parsePlanrsClipboard(
            data.getData(PLANRS_CLIPBOARD_MIME),
            view.state.schema,
          )
          if (
            planrsSlice &&
            insertClipboardSlice(
              view,
              sliceAt(planrsSlice, view.state.selection.$from),
            )
          ) {
            event.preventDefault()
            return true
          }
          // FR-LINK-001: a lone link in an empty paragraph of the page's text
          // becomes a link block; anywhere else it stays a link (FR-LINK-002).
          if (pasteLinkBlock(view, data)) {
            event.preventDefault()
            return true
          }
          const text = data.getData('text/plain') ?? ''
          // Rich HTML already parses into references and user tags through the
          // node schemas, so leave it to ProseMirror.
          if (data.getData('text/html')) return false
          const href = pastedLinkHref(text)
          const linkType = view.state.schema.marks.link
          if (href && linkType) {
            event.preventDefault()
            const { from, to } = view.state.selection
            const trimmed = text.trim()
            const transaction = view.state.tr.insertText(trimmed, from, to)
            transaction.addMark(
              from,
              from + trimmed.length,
              linkType.create({
                href,
                target: '_blank',
                rel: 'noopener noreferrer nofollow',
              }),
            )
            view.dispatch(transaction.scrollIntoView())
            return true
          }
          if (view.state.selection.$from.parent.type.spec.code) return false
          const mentionSlice = slice ? mentionifySlice(slice, users) : null
          if (mentionSlice && insertClipboardSlice(view, mentionSlice)) {
            event.preventDefault()
            return true
          }
          return false
        },
        handleTextInput: (view, from, to, text) =>
          replaceSelectionAcrossSections(view, from, to, text),
        handleKeyDown: (view, event) => {
          // A nested editor (checklist label, table cell) inside an opaque page
          // section owns its keys. This outer view must not also interpret the
          // event, or one ArrowDown would move twice.
          const keyTarget = event.target
          if (keyTarget instanceof Element) {
            const owningEditor = keyTarget.closest('.rich-text-content')
            if (owningEditor && owningEditor !== view.dom) return false
          }
          const undoShortcut = (event.metaKey || event.ctrlKey) &&
            !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z'
          if (commandUndo) {
            if (undoShortcut) {
              const pending = commandUndo
              commandUndo = null
              event.preventDefault()
              undoSectionCommand(pending)
              return true
            }
            if (
              !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(
                event.key,
              )
            ) {
              commandUndo = null
            }
          }
          if (coveredSectionsUndo) {
            if (undoShortcut) {
              const restore = coveredSectionsUndo
              coveredSectionsUndo = null
              event.preventDefault()
              restore()
              return true
            }
            if (
              !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(
                event.key,
              )
            ) {
              coveredSectionsUndo = null
            }
          }
          const redoShortcut =
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            ((event.shiftKey && event.key.toLowerCase() === 'z') ||
              (!event.shiftKey && event.key.toLowerCase() === 'y'))
          if ((undoShortcut || redoShortcut) && view.editable) {
            const direction = undoShortcut ? 'undo' : 'redo'
            if (pageUndoTimeline.can(direction)) {
              // FR-SECTION-051: the newest change may belong to another editor
              // or to the page history, not to the field that has focus.
              event.preventDefault()
              void pageUndoTimeline.step(direction)
              return true
            }
          }
          if (undoShortcut && view.editable && !canUndo()) {
            // An exhausted ProseMirror history must not fall back to native
            // undo of the temporarily editable selection-bridge DOM.
            event.preventDefault()
          }
          if (
            (event.key === 'Backspace' || event.key === 'Delete') &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !referenceOpen &&
            !mentionOpen &&
            !slashOpen &&
            selectionCoversBlock(view.state) &&
            deleteSelectionAcrossBlocks(
              view,
              view.state.selection.from,
              view.state.selection.to,
            )
          ) {
            // FR-SECTION-058. This runs before the guard below: a selection
            // that takes whole blocks is removed with the references in it,
            // as a cut removes it.
            event.preventDefault()
            return true
          }
          if (
            !referenceOpen &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            selectionTouchesReference(view.state) &&
            (event.key.length === 1 ||
              event.key === 'Backspace' ||
              event.key === 'Delete' ||
              event.key === 'Enter')
          ) {
            event.preventDefault()
            return true
          }
          if (
            (event.key === 'Backspace' || event.key === 'Delete') &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection instanceof TextSelection &&
            replaceSelectionAcrossSections(
              view,
              view.state.selection.from,
              view.state.selection.to,
              '',
            )
          ) {
            event.preventDefault()
            return true
          }
          if (slashOpen) {
            if (event.key === 'Escape') {
              event.preventDefault()
              closeSlashPicker(true)
              return true
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const options = currentSectionCommandOptions()
              if (options.length === 0) return true
              const offset = event.key === 'ArrowDown' ? 1 : -1
              slashIndex =
                (slashIndex + offset + options.length) % options.length
              return true
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
              const command = currentSectionCommandOptions()[slashIndex]
              if (!command) {
                if (event.key === 'Enter') {
                  // FR-EDITOR-064: when no commands match, close and let Enter
                  // insert a normal newline instead of swallowing it.
                  closeSlashPicker(true)
                  return false
                }
                event.preventDefault()
                return true
              }
              event.preventDefault()
              chooseSectionCommand(command)
              return true
            }
          }
          if (mentionOpen) {
            if (
              event.key === ' ' &&
              mentionQuery.trim().toLowerCase() === 'me' &&
              currentUser
            ) {
              event.preventDefault()
              insertMention(currentUser)
              return true
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              closeMentionPicker(true)
              return true
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const options = currentMentionOptions()
              if (options.length === 0) return true
              const offset = event.key === 'ArrowDown' ? 1 : -1
              mentionIndex =
                (mentionIndex + offset + options.length) % options.length
              return true
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
              const user = currentMentionOptions()[mentionIndex]
              if (!user) {
                if (event.key === 'Enter') {
                  closeMentionPicker(true)
                  return false
                }
                event.preventDefault()
                return true
              }
              event.preventDefault()
              insertMention(user)
              return true
            }
          }
          if (referenceOpen) {
            if (event.key === 'Escape') {
              event.preventDefault()
              if (referenceStage === 'section') {
                // Step back to the document list first, matching the picker's
                // back button. Escape closes only from the root stage.
                backToReferenceDocuments()
              } else {
                closeReferencePicker(true)
              }
              return true
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const offset = event.key === 'ArrowDown' ? 1 : -1
              if (referenceStage === 'document') {
                const options = currentReferenceOptions()
                if (options.length === 0) return true
                referenceIndex =
                  (referenceIndex + offset + options.length) % options.length
              } else {
                const sections = referenceSectionOptions()
                referenceSectionIndex =
                  (referenceSectionIndex + offset + sections.length) %
                  sections.length
              }
              return true
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              if (referenceStage === 'document') {
                const option = currentReferenceOptions()[referenceIndex]
                if (option) chooseReferenceDocument(option)
              } else {
                insertSelectedReferenceSection()
              }
              return true
            }
          }
          if (
            flowMode &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
            view.state.selection.empty &&
            moveAcrossFlowSection(
              view,
              event.key === 'ArrowDown' ? 1 : -1,
            )
          ) {
            event.preventDefault()
            return true
          }
          if (
            onNavigateSection &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
            view.state.selection.empty
          ) {
            try {
              const current = view.coordsAtPos(view.state.selection.from)
              const bounds = documentTextBounds(view.state.doc)
              const first = view.coordsAtPos(bounds.first)
              const last = view.coordsAtPos(bounds.last)
              const tolerance = 3
              if (
                event.key === 'ArrowUp' &&
                Math.abs(current.top - first.top) <= tolerance
              ) {
                event.preventDefault()
                onNavigateSection(
                  'previous',
                  flowMode
                    ? (sectionIdAt(
                        view.state.doc,
                        view.state.selection.from,
                      ) ?? undefined)
                    : undefined,
                )
                return true
              }
              if (
                event.key === 'ArrowDown' &&
                Math.abs(current.top - last.top) <= tolerance
              ) {
                event.preventDefault()
                onNavigateSection(
                  'next',
                  flowMode
                    ? (sectionIdAt(
                        view.state.doc,
                        view.state.selection.from,
                      ) ?? undefined)
                    : undefined,
                )
                return true
              }
            } catch {
              // Fall back to the editor's normal arrow handling.
            }
          }
          if (
            !flowMode &&
            !readOnly &&
            onBackspaceEmpty &&
            event.key === 'Backspace' &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.isComposing &&
            view.state.selection.empty &&
            isRichTextEmpty(editor?.getHTML() ?? '') &&
            onBackspaceEmpty()
          ) {
            event.preventDefault()
            return true
          }
          if (
            flowMode &&
            !readOnly &&
            (event.key === 'Backspace' || event.key === 'ArrowLeft') &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection.empty &&
            focusBlockEndBefore(view, event.key === 'Backspace')
          ) {
            event.preventDefault()
            return true
          }
          if (
            flowMode &&
            !readOnly &&
            (event.key === 'Delete' || event.key === 'ArrowRight') &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection.empty &&
            focusBlockStartAfter(view)
          ) {
            event.preventDefault()
            return true
          }
          if (
            flowMode &&
            !readOnly &&
            onBackspaceEmptySection &&
            event.key === 'Backspace' &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            view.state.selection.empty
          ) {
            const currentId = sectionIdAt(
              view.state.doc,
              view.state.selection.from,
            )
            const currentRange = currentId
              ? sectionTextRange(currentId)
              : null
            const currentSection = currentId
              ? currentFlowSections().find(
                  (section) => section.id === currentId,
                )
              : undefined
            if (
              currentId &&
              currentRange &&
              currentSection &&
              currentSection.type === 'text' &&
              view.state.selection.from <= currentRange.from &&
              flowSectionValueEmpty(currentSection)
            ) {
              suppressEmptySectionDiscard = true
              let removed = false
              try {
                removed = onBackspaceEmptySection(currentId)
              } finally {
                suppressEmptySectionDiscard = false
              }
              if (!removed) return false
              event.preventDefault()
              // The app removed the page section. Prune it here too because
              // external flow updates wait while the editor keeps focus. Keep
              // the last node: an empty document is invalid and the app drops
              // the whole flow run in that case.
              if (view.state.doc.childCount > 1) {
                pruneFlowSections(new Set([currentId]))
              }
              return true
            }
          }
          if (
            isPlainEnter(event) &&
            !singleLine &&
            onEnterAtEnd &&
            view.state.selection.empty
          ) {
            const selection = view.state.selection
            if (flowMode) {
              const section = sectionAt(view.state.doc, selection.from)
              const range = section
                ? sectionRange(view.state.doc, section.id)
                : null
              const atSectionEnd =
                range !== null && selection.from >= range.contentTo - 1
              if (
                section &&
                section.kind !== 'widget' &&
                (section.kind === 'heading' || atSectionEnd)
              ) {
                event.preventDefault()
                onEnterAtEnd(section.id)
                return true
              }
            } else {
              const atEndOfDocument =
                selection.from === view.state.doc.content.size - 1
              if (atEndOfDocument) {
                event.preventDefault()
                onEnterAtEnd()
                return true
              }
            }
          }
          if (singleLine && event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            const html = editor?.getHTML() ?? view.dom.innerHTML
            const outcome = onEnter?.(html)
            if (outcome === 'keep') return true
            if (outcome === 'clear') {
              editor?.commands.clearContent(true)
              return true
            }
            view.dom.blur()
            return true
          }
          return false
        },
        attributes: () => ({
          class: 'rich-text-content',
          ...(flowMode ? { 'data-flow-editor': '' } : {}),
          role: 'textbox',
          'aria-label': ariaLabel,
          'aria-multiline': singleLine ? 'false' : 'true',
          spellcheck: 'true',
          // FR-EDITOR-048: the lasting note says why it cannot be edited.
          ...(schemaBlocked ? { 'aria-describedby': schemaNoteId } : {}),
        }),
      },
      onUpdate: ({ editor: current, transaction }) => {
        const yChange = transaction.getMeta(ySyncPluginKey) as
          | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
          | undefined
        if (yChange?.isChangeOrigin && !yChange.isUndoRedoOperation) {
          // Remote Yjs changes must not open a suggestion popup, schedule a
          // page save, or echo the remote value back through the parent.
          reportReferences()
          decorateReferenceLabels()
          decorateUserMentionLabels()
          return
        }
        // FR-EDITOR-048: a blocked editor shows only part of the text, so
        // it never reports that part as the page's content.
        if (!syncing && !schemaBlocked) {
          if (transaction.docChanged && current.isFocused) editedSinceFocus = true
          if (flowMode) emitFlowSections()
          else onchange?.(current.getHTML())
        }
        if (onedit && !syncing && transaction.docChanged) {
          if (current.view.composing) editPending = true
          else reportEdit(current)
        }
        // Suggestion triggers must not fire while read-only or composing.
        if (!isLocked() && !current.view.composing) {
          detectReferenceTrigger(current)
          detectMentionTrigger(current)
          detectSlashTrigger(current)
        }
        reportReferences()
        decorateReferenceLabels()
      },
      onSelectionUpdate: ({ editor: current }) => {
        if (isLocked() || syncing) return
        if (current.state.selection.empty) {
          colorOpen = false
          alignOpen = false
          linkOpen = false
        }
        if (slashOpen) {
          const { from, to } = current.state.selection
          if (slashStart === null || from !== to || from <= slashStart) {
            closeSlashPicker()
          } else {
            const text = current.state.doc.textBetween(
              slashStart,
              from,
              '\n',
              '\0',
            )
            if (!text.startsWith('/') || /\s/.test(text.slice(1))) {
              closeSlashPicker()
            } else {
              slashQuery = text.slice(1)
            }
          }
        }
        if (mentionOpen) {
          const { from, to } = current.state.selection
          if (mentionStart === null || from !== to || from <= mentionStart) {
            closeMentionPicker()
          } else {
            const text = current.state.doc.textBetween(
              mentionStart,
              from,
              '\n',
              '\0',
            )
            if (!text.startsWith('@') || /\s/.test(text.slice(1))) {
              closeMentionPicker()
            } else {
              mentionQuery = text.slice(1)
            }
          }
        }
        if (referenceOpen && !referenceEditing) {
          const { from, to } = current.state.selection
          if (referenceStart === null || from !== to || from < referenceStart) {
            closeReferencePicker()
          } else {
            const text = current.state.doc.textBetween(
              referenceStart,
              from,
              '\n',
              '\0',
            )
            if (!text.startsWith('#')) closeReferencePicker()
            else referenceQuery = text.slice(1)
          }
        }
        if (flowMode) trackFlowSectionFocus(current)
      },
      onFocus: ({ editor: current }) => {
        editedSinceFocus = false
        lastSelectionSection = flowMode
          ? sectionIdAt(current.state.doc, current.state.selection.from)
          : null
        if (!isLocked()) activateToolbarSync()
        onfocus?.()
      },
      onBlur: ({ editor: current }) => {
        if (flowMode && pendingFlowValue !== null) {
          if (!editorIsYBound()) setFlowContent(pendingFlowValue)
          pendingFlowValue = null
        }
        // FR-EDITOR-021: a refresh that arrived while the writer was typing
        // must not replace what they typed; the blur below reports their text.
        if (
          pendingExternalValue !== null &&
          !editedSinceFocus &&
          pendingExternalValue !== current.getHTML()
        ) {
          syncing = true
          current.chain().setMeta('addToHistory', false)
            .setContent(pendingExternalValue, { emitUpdate: false }).run()
          syncing = false
          reportReferences()
        }
        pendingExternalValue = null
        // FR-EDITOR-048: a blocked editor shows part of the text; reporting
        // that as the content would have its owner save or remove blocks.
        if (!schemaBlocked) {
          if (flowMode) {
            const sections = emitFlowSections()
            onFlowBlur?.(sections)
          }
          onblur?.(current.getHTML())
        }
        // Tiptap reports a blur even when focus moves into the floating
        // reference picker. Close only once focus has actually left the
        // whole editor root; checklist labels and compact editors need this
        // because their DOM blur path does not always emit focusout.
        if (!isLocked()) {
          queueMicrotask(() => {
            const active = document.activeElement
            if (active instanceof Node && rootElement?.contains(active)) return
            if (referenceOpen) closeReferencePicker()
            if (mentionOpen) closeMentionPicker()
            if (slashOpen) closeSlashPicker()
          })
          scheduleToolbarRelease()
        }
      },
      onTransaction: ({ editor: current, transaction }) => {
        if (
          writable &&
          !isLocked() &&
          (transaction.docChanged ||
            transaction.getMeta('history$') !== undefined ||
            transaction.getMeta(yUndoPluginKey) !== undefined)
        ) {
          trackHistory(current)
        }
        // A blur can dispatch a transaction while Svelte is rendering. Defer
        // the revision bump so toolbar reactivity never mutates state inside a
        // derived or template update, and skip it completely while the toolbar
        // is hidden or unmounted.
        if (!syncing) scheduleRevisionBump()
      },
    })
    let atomPointerDown: { x: number; y: number; atom: Element | null } | null =
      null
    const recordAtomPointerDown = (event: PointerEvent) => {
      const target = event.target
      atomPointerDown = {
        x: event.clientX,
        y: event.clientY,
        atom:
          target instanceof Element
            ? target.closest('[data-user-id], [data-doc-ref]')
            : null,
      }
    }
    const openLink = (event: MouseEvent) => {
      const target = event.target
      const down = atomPointerDown
      atomPointerDown = null
      if (!(target instanceof Element) || !editor || !ownsDOMPosition(target, editor.view.dom)) return
      const currentSelection = window.getSelection()
      const mention = target.closest('[data-user-id]')
      const reference = target.closest('[data-doc-ref]')
      const atom = mention ?? reference
      if (atom) {
        // FR-EDITOR-060: clicking an inline atom in editable prose creates a
        // non-collapsed NodeSelection before `click` fires. Only treat real
        // pointer drags or multi-node selections as non-navigation selections.
        const clickedAtomDirectly =
          down !== null &&
          down.atom === atom &&
          Math.hypot(event.clientX - down.x, event.clientY - down.y) <= 5
        const dragged =
          down !== null &&
          ((down.atom !== null && down.atom !== atom) ||
            Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5)
        if (
          dragged ||
          !selectionCoversOnlyAtom(currentSelection, atom, clickedAtomDirectly)
        ) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
      } else if (
        // A click that ends a text-selection drag is not a navigation request.
        currentSelection &&
        currentSelection.rangeCount > 0 &&
        !currentSelection.isCollapsed
      ) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (
        mention &&
        editorElement?.contains(mention) &&
        onOpenUser &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        const userId = mention.getAttribute('data-user-id') ?? ''
        if (isUserId(userId)) {
          event.preventDefault()
          event.stopPropagation()
          onOpenUser(userId)
          return
        }
      }
      if (reference && editorElement?.contains(reference) && editor) {
        const rawDocId = reference.getAttribute('data-doc-ref') ?? ''
        const docId = isDocumentId(rawDocId) ? rawDocId : null
        if (docId && onOpenReference) {
          event.preventDefault()
          event.stopPropagation()
          onOpenReference(
            docId,
            reference.getAttribute('data-doc-section') || null,
            reference.getAttribute('data-doc-property') || null,
          )
          return
        }
        if (readOnly) return
        const current = editor
        const nodeType = current.state.schema.nodes[REF_NODE]
        if (nodeType) {
          const position = current.view.posAtDOM(reference, 0)
          const candidate = current.state.doc.nodeAt(position)
          const start =
            candidate?.type === nodeType ? position : position - 1
          const node =
            candidate?.type === nodeType
              ? candidate
              : current.state.doc.nodeAt(start)
          if (node?.type === nodeType) {
            event.preventDefault()
            const range = { from: start, to: start + node.nodeSize }
            current.chain().focus().setNodeSelection(start).run()
            openReferenceEditor(
              reference as HTMLElement,
              range,
              event.clientX,
              event.clientY,
            )
            return
          }
        }
      }
      const anchor = target?.closest('a')
      if (!anchor || !editorElement?.contains(anchor)) return
      const href = anchor.getAttribute('href')
      if (!href) return
      event.preventDefault()
      if (!safeLinkHref(href)) return
      window.open(
        href,
        anchor.getAttribute('target') || '_blank',
        'noopener,noreferrer',
      )
    }
    // The page puts the caret in this editor (`PLACE_CARET_EVENT`). A point
    // in an editor nested in this one's content, or in an opaque block of
    // it, is not one of this editor's.
    const placeCaret = (event: Event): void => {
      const view = editor?.view
      const detail = (event as CustomEvent<Partial<PlaceCaretDetail>>).detail
      if (!view || !detail?.node || typeof detail.offset !== 'number') return
      const element =
        detail.node instanceof Element ? detail.node : detail.node.parentElement
      if (element?.closest('.rich-text-content') !== view.dom) return
      const frame = element.closest('[data-section-widget-frame]')
      if (!view.editable || (frame && view.dom.contains(frame))) return
      const range = document.createRange()
      try {
        range.setStart(detail.node, detail.offset)
      } catch {
        return
      }
      range.collapse(true)
      if (!selectionHandle(view).focusRange(range)) return
      event.stopPropagation()
      detail.placed = true
    }
    const selectAllContent = () => {
      if (!editor) return
      if (flowMode) {
        const id = sectionIdAt(
          editor.state.doc,
          editor.state.selection.from,
        )
        const range = id ? sectionTextRange(id) : null
        if (range) {
          editor
            .chain()
            .focus()
            .setTextSelection(range)
            .run()
          return
        }
      }
      editor.chain().focus().selectAll().run()
    }
    const focusSectionListener = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          id?: string
          atEnd?: boolean
          columnX?: number | null
        }>
      ).detail
      if (!detail?.id) return
      event.preventDefault()
      focusSection(detail.id, detail.atEnd ?? false, detail.columnX ?? null)
    }
    document.addEventListener('selectionchange', syncNativeSelectionToView)
    host.addEventListener('pointerdown', recordAtomPointerDown)
    host.addEventListener('click', openLink)
    host.addEventListener('planrs-select-all', selectAllContent)
    host.addEventListener(PLACE_CARET_EVENT, placeCaret)
    // DR-0026: this editor's history also holds the page's block list, so an
    // action that changes text and blocks is one step to undo and to redo.
    if (flowMode && collaboration) {
      const manager = yUndoPluginKey.getState(editor.state)?.undoManager
      manager?.addToScope(pageBlockTypes(collaboration.doc))
      // DR-0068 5d-1: and the labels root, typing inside a label left to
      // the label's own editor.
      if (manager && labelsInRoot()) {
        holdLabelsInPageHistory(collaboration.doc, manager, () => {
          if (editor) trackHistory(editor)
        })
      }
    }
    const clipboardView = editor.view
    const releaseClipboard = registerClipboardOwner(clipboardView.dom, {
      order: 'target',
      copy: ({ cut, data }) => copySelectionToClipboard(clipboardView, data, cut),
      paste: (request) => pasteFromClipboard(clipboardView, request),
    })
    host.addEventListener('planrs-focus-section', focusSectionListener)
    ready = true
    if (editor) onselectionhandle?.(selectionHandle(editor.view))
    reportReferences()
    // DR-0068 (h): a label is never filled from a value; its first edit
    // writes it (FR-CHECK-081).
    if (collaboration && !collaboration.fragment && !schemaBlocked) {
      void seedCollaborationFragment(
        collaboration,
        flowMode
          ? flowDocumentJSON(flowSections ?? [], flowContentExtensions())
          : value,
        flowMode,
      )
    }
    return () => {
      ready = false
      colorOpen = false
      alignOpen = false
      linkOpen = false
      bubblePointerDown = false
      bubbleShiftDown = false
      bubblePluginAttached = false
      bubbleMenuVisible = false
      pendingBubbleShow = null
      commandUndo = null
      appliedDoc = null
      lastReferenceIds = ''
      lastSectionReferenceKeys = new Map()
      document.removeEventListener('selectionchange', syncNativeSelectionToView)
      host.removeEventListener('pointerdown', recordAtomPointerDown)
      host.removeEventListener('click', openLink)
      hideLinkPopup()
      linkPopupSuppressedAt = null
      lastEditorPointer = null
      host.removeEventListener('planrs-select-all', selectAllContent)
      host.removeEventListener(PLACE_CARET_EVENT, placeCaret)
      editPending = false
      releaseClipboard()
      host.removeEventListener('planrs-focus-section', focusSectionListener)
      sharedText?.unobserveDeep(checkSharedText)
      if (boundUnit) collaboration?.doc.off('beforeObserverCalls', watchBoundUnit)
      if (writable && flowMode && editor && !schemaBlocked) {
        onFlowBlur?.(serializeFlowSections(editor.state.doc))
      }
      onselectionhandle?.(null)
      pageUndoTimeline.forget(historyOwner)
      editor?.destroy()
      editor = null
    }
  }

  $effect(() => {
    if (!readOnly && !writableSession) {
      writableSession = true
    }
  })

  $effect(() => {
    const host = editorElement
    const writable = writableSession
    if (!host) return
    return untrack(() => mountEditor(host, writable))
  })

  $effect(() => {
    const shouldAttach = ready && mountToolbar && toolbarElement !== null
    const element = toolbarElement
    if (!shouldAttach || !element) return
    return untrack(() => attachBubbleMenu(element))
  })

  $effect(() => {
    if (!ready || !editorElement || locked) return
    const host = editorElement
    return untrack(() => {
      host.addEventListener('pointerdown', handleLazyBubblePointerDown, true)
      document.addEventListener('planrs-show-bubble-menu', showBubbleForAnchor)
      // FR-LINK-046: the layout popup beside a link the mouse is over; typing,
      // pasting, scrolling, and Escape put it away.
      host.addEventListener('pointermove', trackEditorPointer)
      host.addEventListener('pointerdown', trackEditorPointer)
      host.addEventListener('pointerover', enterLink)
      host.addEventListener('pointerout', leaveLink)
      host.addEventListener('pointerdown', hideLinkPopup)
      // FR-LINK-051: a finger held on a link opens its action sheet.
      const stopLinkHold = watchLongPress(host, {
        accept: heldLink,
        onLongPress: (anchor) => {
          const href = linkHref(anchor.getAttribute('href'))
          if (href) linkSheet = { anchor, href }
        },
      })
      host.addEventListener('keydown', suppressLinkPopupAfterEdit)
      host.addEventListener('paste', suppressLinkPopupAfterEdit)
      host.addEventListener('planrs-edit-reference', editReference)
      host.addEventListener('compositionend', endComposition)
      return () => {
        host.removeEventListener(
          'pointerdown',
          handleLazyBubblePointerDown,
          true,
        )
        document.removeEventListener(
          'planrs-show-bubble-menu',
          showBubbleForAnchor,
        )
        host.removeEventListener('pointermove', trackEditorPointer)
        host.removeEventListener('pointerdown', trackEditorPointer)
        host.removeEventListener('pointerover', enterLink)
        host.removeEventListener('pointerout', leaveLink)
        host.removeEventListener('pointerdown', hideLinkPopup)
        stopLinkHold()
        host.removeEventListener('keydown', suppressLinkPopupAfterEdit)
        host.removeEventListener('paste', suppressLinkPopupAfterEdit)
        host.removeEventListener('planrs-edit-reference', editReference)
        host.removeEventListener('compositionend', endComposition)
      }
    })
  })

  $effect(() => {
    if (!linkPopup) return
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hideLinkPopup()
    }
    document.addEventListener('keydown', handleEscape)
    window.addEventListener('scroll', hideLinkPopup, true)
    return () => {
      document.removeEventListener('keydown', handleEscape)
      window.removeEventListener('scroll', hideLinkPopup, true)
    }
  })

  $effect(() => {
    if (!locked) return
    untrack(() => {
      toolbarRequested = false
      colorOpen = false
      alignOpen = false
      linkOpen = false
      hideLinkPopup()
      linkSheet = null
      if (referenceOpen) closeReferencePicker()
      if (mentionOpen) closeMentionPicker()
      if (slashOpen) closeSlashPicker()
    })
  })

  $effect(() => {
    const isReady = ready
    const isLocked = locked
    const isFlow = flowMode
    if (!isReady || !editor) return
    untrack(() => {
      if (!editor) return
      // FR-EDITOR-048: text the schema cannot represent stays uneditable
      // whatever `readOnly` says.
      editor.setEditable(!isLocked)
      if (isFlow) {
        // Heading level controls live outside the NodeView content DOM, so an
        // editable change does not re-render them. Hide them with the editor.
        for (const menu of editor.view.dom.querySelectorAll<HTMLElement>(
          '.heading-level-menu',
        )) {
          menu.hidden =
            isLocked || menu.closest('.flow-heading') === null
        }
      }
      // A read-only ProseMirror view is contenteditable=false and therefore not
      // focusable by default. Focus is what lets the awareness cursor plugin
      // publish the local selection, so keep read-only editors in the tab order.
      if (isLocked) editor.view.dom.setAttribute('tabindex', '0')
      else editor.view.dom.removeAttribute('tabindex')
    })
  })

  $effect(() => {
    const isFlow = flowMode
    const isReady = ready
    const collab = collaboration
    if (isFlow) {
      const next = flowSections ?? []
      const currentRevision = flowRevision
      if (!isReady || !editor) return
      untrack(() => {
        if (!editor) return
        const yBound = editorIsYBound()
        if (yBound) pendingFlowValue = null
        const current = currentFlowSections()
        if (currentRevision !== lastFlowRevision) {
          lastFlowRevision = currentRevision
          // An undo made the app's section list authoritative: allow the next
          // structural update to drop virtual section nodes the command left.
          allowFlowPrune = true
          setTimeout(() => {
            allowFlowPrune = false
          }, 1000)
        }
        if (sameFlowSections(next, current)) {
          pendingFlowValue = null
          return
        }
        if ((collab || yBound) && current.length === 0) {
          // Wait for the Yjs fragment before applying an App-driven structure.
          // Writing the seed here races the initial fragment sync and duplicates
          // or deletes nodes, and the deletion is then persisted.
          return
        }
        if (sectionContext && !sameFlowStructure(next, current)) {
          pendingFlowValue = null
          updatePageStructure(next)
          return
        }
        if (collab || yBound) {
          // Values arrive through the Yjs fragment. Only App-driven structural
          // additions/reorders are written back into the fragment. Never delete
          // a section node that the map has not seen yet: it may be a remote
          // insertion whose page_blocks update is still in flight.
          const incomingIds = new Set(next.map((section) => section.id))
          const extra = current.filter(
            (section) => !incomingIds.has(section.id),
          )
          if (extra.length > 0) {
            // A remote insertion may reach the fragment before its page_blocks
            // entry. Keep unknown non-empty nodes until the app says the list is
            // authoritative, but always drop unknown empty nodes: an undo can
            // leave them behind as blank space, and the next sync recreates any
            // legitimate remote section that is still in the page list.
            const pruneIds = new Set(
              extra
                .filter(
                  (section) =>
                    allowFlowPrune ||
                    (section.type !== 'widget' &&
                      flowSectionValueEmpty(section)),
                )
                .map((section) => section.id),
            )
            if (pruneIds.size === 0) return
            allowFlowPrune = false
            if (pruneFlowSections(pruneIds)) {
              lastFlowSignature = JSON.stringify(
                serializeFlowSections(editor.state.doc),
              )
              reportReferences()
              return
            }
          }
          if (!sameFlowStructure(next, current)) {
            // Never rebuild a live fragment from page_blocks values. Preserve
            // every existing section's content and apply structure only.
            if (yBound) updatePageStructure(next)
            else setFlowContent(next)
          }
          return
        }
        // Hold external value updates while focused for the same keyboard-resize
        // reason as the single-section path.
        if (editor.isFocused) {
          pendingFlowValue = next
          return
        }
        pendingFlowValue = null
        setFlowContent(next)
      })
      return
    }
    const nextDocProp = doc
    const nextValueProp = value
    if (!isReady || !editor || collab) return
    untrack(() => {
      if (!editor || editorIsYBound()) return
      if (nextDocProp) {
        // FR-SECTION-079: a view follows its source block's text.
        if (nextDocProp === appliedDoc) return
        appliedDoc = nextDocProp
        syncing = true
        editor.chain().setMeta('addToHistory', false)
          .setContent(nextDocProp, { emitUpdate: false }).run()
        syncing = false
        reportReferences()
        return
      }
      // Showing `value` again: a later `doc` must be applied even if it is the
      // one shown before.
      appliedDoc = null
      const next = normalizeRichText(nextValueProp)
      if (next === editor.getHTML()) {
        pendingExternalValue = null
        return
      }
      // Android fires a viewport resize while the keyboard opens. Rewriting the
      // document during that resize makes the browser collapse the caret to the
      // start, so hold external value updates until the editor loses focus.
      // Collaboration carries live remote edits for the editors that need them.
      if (editor.isFocused) {
        pendingExternalValue = next
        return
      }
      pendingExternalValue = null
      syncing = true
      editor.chain().setMeta('addToHistory', false)
        .setContent(next, { emitUpdate: false }).run()
      syncing = false
      reportReferences()
    })
  })

  $effect(() => {
    if (!referenceOpen) return
    hideReferenceTooltips()
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootElement?.contains(target)) return
      closeReferencePicker(true)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', handlePointerDown, true)
  })

  $effect(() => {
    if (!mentionOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootElement?.contains(target)) return
      closeMentionPicker(true)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', handlePointerDown, true)
  })

  $effect(() => {
    if (!mentionOpen) return
    mentionQuery
    mentionPickerElement
    mentionAnchor
    queueMicrotask(positionMentionPicker)
  })

  $effect(() => {
    if (!slashOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootElement?.contains(target)) return
      closeSlashPicker(true)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () =>
      document.removeEventListener('pointerdown', handlePointerDown, true)
  })

  $effect(() => {
    if (!slashOpen) return
    slashQuery
    slashPickerElement
    slashAnchor
    queueMicrotask(positionSlashPicker)
  })

  function handleRootFocusOut(event: FocusEvent): void {
    if (isLocked()) return
    const next = event.relatedTarget
    if (next instanceof Element && rootElement?.contains(next)) return
    if (next instanceof Element && toolbarElement?.contains(next)) return
    // The floating toolbar lives on document.body, which defeats the bubble
    // menu extension's own blur handling. Hide it explicitly when focus leaves
    // the editor, otherwise the previous checklist entry keeps its toolbar.
    if (editor && bubblePluginAttached && bubbleMenuVisible) {
      editor.view.dispatch(
        editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'hide'),
      )
    }
    if (colorOpen) colorOpen = false
    if (alignOpen) alignOpen = false
    if (linkOpen) linkOpen = false
    if (referenceOpen) closeReferencePicker()
    if (mentionOpen) closeMentionPicker()
    if (slashOpen) closeSlashPicker()
    scheduleToolbarRelease()
  }

  $effect(() => {
    referenceValues
    users
    if (!ready || !editor) return
    untrack(() => {
      syncReferenceLabels()
      decorateReferenceLabels()
      decorateUserMentionLabels()
    })
  })
</script>

{#if !locked && linkPopup}
  <!-- FR-LINK-046, FR-LINK-047, FR-EDITOR-063: URL preview, copying, editing,
       and unlinking the link, plus layout choices when it can become a card.
       It keeps the editor's focus and selection, and stays while the pointer
       is on it. -->
  <div
    class="rich-text-link-popup"
    style:left={`${linkPopup.left}px`}
    style:top={`${linkPopup.top}px`}
    use:portal
    use:clampLinkPopup
    role="presentation"
    onmousedown={(event) => event.preventDefault()}
    onpointerenter={keepLinkPopup}
    onpointerleave={leaveLinkPopup}
  >
    <span class="rich-text-link-url" title={linkPopup.href}>
      {linkPopup.href}
    </span>
    <div class="rich-text-link-popup-actions">
      <CopyLinkButton href={linkPopup.href} />
      <button
        type="button"
        class="link-popup-action"
        title="Edit link"
        aria-label="Edit link"
        onclick={editFromLinkPopup}
      >
        <Icon name="pencil" size={14} />
      </button>
      <button
        type="button"
        class="link-popup-action"
        title="Remove link"
        aria-label="Remove link"
        onclick={unlinkFromLinkPopup}
      >
        <Icon name="trash" size={14} />
      </button>
      {#if linkPopup.canPreview}
        <span class="link-actions-divider" aria-hidden="true"></span>
        <LinkLayoutChoice
          current="link"
          label="Show link as"
          onchoose={chooseFromLinkPopup}
        />
      {/if}
    </div>
  </div>
{/if}

{#if !locked && linkSheet}
  {@const sheet = linkSheet}
  <LinkActionSheet
    title={linkHost(sheet.href)}
    href={sheet.href}
    current="link"
    choices={['link', 'side', 'stacked']}
    onchoose={(choice) => chooseFromLinkSheet(sheet.anchor, choice)}
    onclose={() => (linkSheet = null)}
  />
{/if}

<div
  class="rich-text-section"
  class:compact
  class:inline-only={inlineOnly}
  class:read-only={readOnly}
  bind:this={rootElement}
  onfocusout={handleRootFocusOut}
>
  {#if mountToolbar}
  <div
    class="rich-text-toolbar"
    role="toolbar"
    aria-label="Text formatting"
    onpointerdowncapture={selectToolbarEditorRange}
    bind:this={toolbarElement}
  >
    <button
      type="button"
      class:active={isActive('bold')}
      aria-pressed={isActive('bold')}
      title="Bold"
      aria-label="Bold"
      onclick={() => run((current) => current.chain().focus().toggleBold().run())}
    >
      <strong>B</strong>
    </button>
    <button
      type="button"
      class:active={isActive('italic')}
      aria-pressed={isActive('italic')}
      title="Italic"
      aria-label="Italic"
      onclick={() => run((current) => current.chain().focus().toggleItalic().run())}
    >
      <em>I</em>
    </button>
    <button
      type="button"
      class:active={isActive('underline')}
      aria-pressed={isActive('underline')}
      title="Underline"
      aria-label="Underline"
      onclick={() =>
        run((current) => current.chain().focus().toggleUnderline().run())}
    >
      <span class="underline">U</span>
    </button>
    <button
      type="button"
      class:active={isActive('strike')}
      aria-pressed={isActive('strike')}
      title="Strikethrough"
      aria-label="Strikethrough"
      onclick={() =>
        run((current) => current.chain().focus().toggleStrike().run())}
    >
      <span class="strike">S</span>
    </button>
    <button
      type="button"
      class:active={isActive('code')}
      aria-pressed={isActive('code')}
      title="Inline code"
      aria-label="Inline code"
      onclick={() => run((current) => current.chain().focus().toggleCode().run())}
    >
      <span class="mono">{'</>'}</span>
    </button>
    <div class="rich-text-link-control">
      <button
        type="button"
        class:active={linkOpen || isActive('link')}
        title="Link"
        aria-label="Link"
        aria-expanded={linkOpen}
        onclick={openLinkEditor}
      >
        🔗
      </button>
      {#if linkOpen}
        <form
          class="rich-text-link-panel"
          class:below={linkBelow}
          onsubmit={(event) => {
            event.preventDefault()
            applyLink()
          }}
        >
          <label class="rich-text-link-row">
            <span>Label</span>
            <input
              bind:value={linkLabel}
              placeholder="Link text"
              aria-label="Link label"
              onkeydown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  linkOpen = false
                  editor?.commands.focus()
                }
              }}
            />
          </label>
          <label class="rich-text-link-row">
            <span>URL</span>
            <input
              bind:value={linkUrl}
              use:focusInput
              placeholder="Paste link, email, or phone"
              aria-label="Link URL"
              aria-invalid={linkUrl.trim() !== '' && !isValidLinkInput(linkUrl)
                ? 'true'
                : undefined}
              onkeydown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  linkOpen = false
                  editor?.commands.focus()
                }
              }}
            />
          </label>
          {#if linkUrl.trim() !== '' && !isValidLinkInput(linkUrl)}
            <p class="rich-text-link-error" role="alert">
              Enter a valid URL, email, or phone number.
            </p>
          {/if}
          {#if linkToPreview()}
            <!-- FR-LINK-021, FR-LINK-042: the link is shown as a link; a
                 card choice makes a block of it with its preview. -->
            <div class="rich-text-link-row">
              <span aria-hidden="true">Show</span>
              <LinkLayoutChoice
                current="link"
                label="Show link as"
                onchoose={(choice) => {
                  if (choice !== 'link') showLinkPreview(choice)
                }}
              />
            </div>
          {/if}
          <div class="rich-text-link-actions">
            <button
              type="submit"
              title="Apply link"
              aria-label="Apply link"
              disabled={!isValidLinkInput(linkUrl)}
            >
              Apply
            </button>
            {#if isActive('link')}
              <button
                type="button"
                title="Remove link"
                aria-label="Remove link"
                onclick={removeLink}
              >
                Remove
              </button>
            {/if}
          </div>
        </form>
      {/if}
    </div>
    {#if !inlineOnly}
      <span class="rich-text-separator"></span>
      {#if flowMode}
        <button
          type="button"
          class:active={isHeading(1)}
          aria-pressed={isHeading(1)}
          title="Heading 1"
          aria-label="Heading 1"
          onclick={() =>
            run((current) =>
              current.chain().focus().toggleHeading({ level: 1 }).run(),
            )}
        >
          H1
        </button>
        <button
          type="button"
          class:active={isHeading(2)}
          aria-pressed={isHeading(2)}
          title="Heading 2"
          aria-label="Heading 2"
          onclick={() =>
            run((current) =>
              current.chain().focus().toggleHeading({ level: 2 }).run(),
            )}
        >
          H2
        </button>
        <button
          type="button"
          class:active={isHeading(3)}
          aria-pressed={isHeading(3)}
          title="Heading 3"
          aria-label="Heading 3"
          onclick={() =>
            run((current) =>
              current.chain().focus().toggleHeading({ level: 3 }).run(),
            )}
        >
          H3
        </button>
        <!-- FR-EDITOR-045: the canvas's alignment choices, in a menu. -->
        <div class="rich-text-align-control">
          <button
            type="button"
            bind:this={alignToggle}
            class:active={alignOpen || currentTextAlign() !== 'left'}
            title="Text alignment"
            aria-label="Text alignment"
            aria-expanded={alignOpen}
            aria-controls={alignMenuId}
            onclick={() => {
              const next = !alignOpen
              if (next) alignBelow = shouldOpenToolbarPopoverBelow(64)
              alignOpen = next
              colorOpen = false
              linkOpen = false
            }}
            onkeydown={(event) => {
              if (event.key === 'Escape' && alignOpen) {
                event.preventDefault()
                event.stopPropagation()
                alignOpen = false
              }
            }}
          >
            <span
              class="align-glyph"
              data-align={currentTextAlign()}
              aria-hidden="true"
            ></span>
          </button>
          {#if alignOpen}
            <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
            <div
              class="rich-text-aligns"
              class:below={alignBelow}
              id={alignMenuId}
              role="group"
              aria-label="Text alignment"
              onkeydown={(event) => {
                if (event.key !== 'Escape') return
                event.preventDefault()
                event.stopPropagation()
                alignOpen = false
                alignToggle?.focus()
              }}
            >
              {#each TEXT_ALIGN_CHOICES as choice (choice.value)}
                {@const label = alignChoiceLabel(choice)}
                <button
                  type="button"
                  class:active={currentTextAlign() === choice.value}
                  aria-pressed={currentTextAlign() === choice.value}
                  title={label}
                  aria-label={label}
                  data-align-choice={choice.value}
                  onclick={() => applyTextAlign(choice.value)}
                >
                  <span
                    class="align-glyph"
                    data-align={choice.value}
                    aria-hidden="true"
                  ></span>
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
      <button
        type="button"
        class:active={isActive('bulletList')}
        aria-pressed={isActive('bulletList')}
        title="Bullet list"
        aria-label="Bullet list"
        onclick={() =>
          run((current) => current.chain().focus().toggleBulletList().run())}
      >
        •≡
      </button>
      <button
        type="button"
        class:active={isActive('orderedList')}
        aria-pressed={isActive('orderedList')}
        title="Numbered list"
        aria-label="Numbered list"
        onclick={() =>
          run((current) => current.chain().focus().toggleOrderedList().run())}
      >
        1≡
      </button>
      <button
        type="button"
        class:active={isActive('blockquote')}
        aria-pressed={isActive('blockquote')}
        title="Quote"
        aria-label="Quote"
        onclick={() =>
          run((current) => current.chain().focus().toggleBlockquote().run())}
      >
        ❝
      </button>
      <button
        type="button"
        class:active={isActive('codeBlock')}
        aria-pressed={isActive('codeBlock')}
        title="Code block"
        aria-label="Code block"
        onclick={() =>
          run((current) => current.chain().focus().toggleCodeBlock().run())}
      >
        {'{ }'}
      </button>
    {/if}
    <span class="rich-text-separator"></span>
    <div class="rich-text-color-control">
      <button
        type="button"
        class:active={colorOpen || currentColor() !== ''}
        title="Text color"
        aria-label="Text color"
        aria-expanded={colorOpen}
        onclick={() => {
          const next = !colorOpen
          if (next) colorBelow = shouldOpenToolbarPopoverBelow(136)
          colorOpen = next
          alignOpen = false
          linkOpen = false
        }}
      >
        <span
          class="rich-text-color-a"
          style={`--rich-color:${currentColor() || 'var(--text)'}`}
        >
          A
        </span>
      </button>
      {#if colorOpen}
        <div
          class="rich-text-colors"
          class:below={colorBelow}
          role="menu"
          aria-label="Text color"
        >
          {#each TEXT_COLORS as color (color.value)}
            <button
              type="button"
              class="rich-text-color-swatch"
              class:active={currentColor() === color.value}
              style={`--swatch:${color.value}`}
              title={color.name}
              aria-label={color.name}
              onclick={() => setTextColor(color.value)}
            ></button>
          {/each}
          <button
            type="button"
            class="rich-text-color-reset"
            onclick={resetTextColor}
          >
            Default
          </button>
        </div>
      {/if}
    </div>
    <span class="rich-text-separator"></span>
    <button
      type="button"
      title="Undo"
      aria-label="Undo"
      disabled={!canUndo()}
      onclick={() => run((current) => current.chain().focus().undo().run())}
    >
      ↶
    </button>
    <button
      type="button"
      title="Redo"
      aria-label="Redo"
      disabled={!canRedo()}
      onclick={() => run((current) => current.chain().focus().redo().run())}
    >
      ↷
    </button>
  </div>
  {/if}
  <div class="rich-text-editor" bind:this={editorElement}></div>
  {#if schemaBlocked}
    <!-- FR-EDITOR-048: the notice closes after a few seconds; this stays. -->
    <p class="rich-text-schema-note" id={schemaNoteId}>
      {schemaBlockUnknown
        ? 'Read only: edited with a newer version of the app. Reload to update.'
        : 'Read only: this text cannot be edited as it is now. Reload to continue.'}
    </p>
  {/if}
  {#if !locked && referenceOpen && referenceAnchor}
    <ReferencePicker
      editing={referenceEditing}
      stage={referenceStage}
      target={referenceDoc}
      documents={currentReferenceOptions()}
      rows={referenceSectionOptions()}
      query={referenceQuery}
      loading={referenceLoading}
      error={referenceLoadError}
      activeIndex={referenceStage === 'document'
        ? referenceIndex
        : referenceSectionIndex}
      currentDocId={referenceEditing ? (referenceDoc?.id ?? null) : null}
      fallbackSection={referenceFallbackSection}
      fallbackProperty={referenceFallbackProperty}
      anchor={referenceAnchor}
      onquery={(value) => (referenceQuery = value)}
      onactive={(index) => {
        if (referenceStage === 'document') referenceIndex = index
        else referenceSectionIndex = index
      }}
      onchooseDocument={chooseReferenceDocument}
      onback={backToReferenceDocuments}
      onselectRow={(row) =>
        void insertReference(referenceDoc!, row.section, row.property)}
    />
  {/if}
  {#if !locked && mentionOpen}
    <div
      class="mention-picker"
      bind:this={mentionPickerElement}
      style={`left: ${mentionPosition.x}px; top: ${mentionPosition.y}px`}
      role="dialog"
      tabindex="-1"
      aria-label="Mention a user"
      onmousedown={(event) => {
        if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
      }}
    >
      <input
        class="mention-picker-search"
        bind:value={mentionQuery}
        placeholder="Search people…"
        aria-label="Search people"
        oninput={() => (mentionIndex = 0)}
        onkeydown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            closeMentionPicker(true)
            editor?.commands.focus()
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            const options = currentMentionOptions()
            if (options.length === 0) return
            const offset = event.key === 'ArrowDown' ? 1 : -1
            mentionIndex =
              (mentionIndex + offset + options.length) % options.length
          } else if (event.key === 'Enter') {
            event.preventDefault()
            const user = currentMentionOptions()[mentionIndex]
            if (user) insertMention(user)
            else {
              closeMentionPicker(true)
              editor?.commands.focus()
            }
          }
        }}
      />
      {#if currentMentionOptions().length === 0}
        <div class="mention-picker-empty">No people found</div>
      {:else}
        <div class="mention-picker-list" role="listbox">
          {#each currentMentionOptions() as user, index (user.id)}
            <button
              type="button"
              role="option"
              aria-selected={index === mentionIndex}
              class:active={index === mentionIndex}
              onpointermove={(event) => {
                if (event.pointerType === 'touch') return
                if (mentionLastPointer === null) {
                  mentionLastPointer = { x: event.clientX, y: event.clientY }
                  return
                }
                if (
                  !mentionPointerMoved &&
                  Math.abs(event.clientX - mentionLastPointer.x) < 2 &&
                  Math.abs(event.clientY - mentionLastPointer.y) < 2
                ) {
                  return
                }
                mentionPointerMoved = true
                mentionLastPointer = { x: event.clientX, y: event.clientY }
                mentionIndex = index
              }}
              onclick={() => insertMention(user)}
            >
              <!-- FR-PROFILE-060–062: picture or initial, the shown name,
                   and the username beside a full name. The inserted mention
                   stays @username. -->
              <span class="mention-picker-avatar" aria-hidden="true">
                <MemberAvatar
                  name={memberDisplayName(user) || user.username}
                  avatarUrl={user.avatar_url}
                />
              </span>
              {#if hasFullName(user)}
                <span class="mention-picker-name">{memberDisplayName(user)}</span>
                <span class="mention-picker-username">@{user.username}</span>
              {:else}
                <span class="mention-picker-name">@{user.username}</span>
              {/if}
              {#if currentUser?.id === user.id}
                <span class="mention-picker-you">you</span>
              {/if}
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
  {#if !locked && slashOpen}
    <div
      class="slash-picker"
      bind:this={slashPickerElement}
      style={`left: ${slashPosition.x}px; top: ${slashPosition.y}px`}
      role="listbox"
      tabindex="-1"
      aria-label="Section commands"
      onmousedown={(event) => event.preventDefault()}
    >
      {#if currentSectionCommandOptions().length === 0}
        <div class="slash-picker-empty">No commands found</div>
      {:else}
        {#each currentSectionCommandOptions() as command, index (command.command)}
          <button
            type="button"
            role="option"
            aria-selected={index === slashIndex}
            class:active={index === slashIndex}
            onpointermove={(event) => {
              if (event.pointerType === 'touch') return
              if (slashLastPointer === null) {
                slashLastPointer = { x: event.clientX, y: event.clientY }
                return
              }
              if (
                !slashPointerMoved &&
                Math.abs(event.clientX - slashLastPointer.x) < 2 &&
                Math.abs(event.clientY - slashLastPointer.y) < 2
              ) {
                return
              }
              slashPointerMoved = true
              slashLastPointer = { x: event.clientX, y: event.clientY }
              slashIndex = index
            }}
            onclick={() => chooseSectionCommand(command)}
          >
            <span class="slash-picker-icon" aria-hidden="true">{command.icon}</span>
            <span class="slash-picker-text">
              <span class="slash-picker-label">{command.label}</span>
              <span class="slash-picker-description">{command.description}</span>
            </span>
          </button>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  /* FR-PROFILE-061: the picture fills the mention picker's avatar bubble. */
  .mention-picker-avatar {
    overflow: hidden;
  }

  /* FR-PROFILE-062: the username beside a full name. */
  .mention-picker-username {
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* FR-EDITOR-048: the lasting sign that this text cannot be edited here. */
  .rich-text-schema-note {
    margin: 0.25em 0 0;
    padding: 0.25em 0.5em;
    border-radius: 4px;
    background: var(--warn-bg);
    color: var(--warn);
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }
</style>
