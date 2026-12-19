import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { type EditorState, NodeSelection } from '@tiptap/pm/state'
import type { NodeViewConstructor } from '@tiptap/pm/view'
import { type DocumentId, isDocumentId } from '@/lib/models/ids'
import type { ReferenceDocumentOption } from '@/lib/models/page/referencePicker'
import {
  brokenReferenceInfo,
  CIRCULAR_REFERENCE,
  OFFLINE_REASON,
  OFFLINE_REFERENCE,
  parseTableCellReferenceSection,
  REDACTED_REASON,
  REDACTED_REFERENCE,
} from '@/lib/models/page/references'
import {
  groupNameFromMentionId,
  isSelfOrMemberGroupMention,
  type MentionUser,
} from '@/lib/models/workspace/users'
import { OFFLINE_PLACEHOLDER_ATTRIBUTE } from './offlinePlaceholder'
import type { PmEditor as Editor } from './pmEditor'
import {
  MENTION_NODE,
  MENTION_USER_ATTR,
  REF_DOC_ATTR,
  REF_NODE,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
} from './storedNames'

export interface ReferenceSelection {
  id: DocumentId
  section: string | null
  property: string | null
}

export interface DocumentReferenceExtensionHost {
  pencilIconHtml: string
  isReadOnly: () => boolean
  isReferenceOpen: () => boolean
  getReferenceOptions: () => ReferenceDocumentOption[]
  getReferenceValues: () => Record<string, string>
  getOnOpenReference: () =>
    | ((
        id: DocumentId,
        section: string | null,
        property: string | null,
      ) => void)
    | undefined
  getEditor: () => Editor | null
  storedReferenceLabels: WeakMap<HTMLElement, string>
}

export interface UserMentionExtensionHost {
  getUsers: () => MentionUser[]
  getCurrentUser?: () => MentionUser | null
}

export function hideReferenceTooltips(): void {
  for (const tooltip of document.querySelectorAll(
    '.document-reference-tooltip.visible',
  )) {
    tooltip.classList.remove('visible')
  }
}

function showReferenceLabel(
  storedLabels: WeakMap<HTMLElement, string>,
  label: HTMLElement,
  mode: 'normal' | 'offline' | 'redacted' | 'broken',
  brokenSuffix = '',
): void {
  const base = storedLabels.get(label) ?? label.textContent ?? ''
  const text =
    mode === 'offline'
      ? OFFLINE_REFERENCE
      : mode === 'redacted'
        ? REDACTED_REFERENCE
        : mode === 'broken'
          ? `${base || 'Broken reference'}${brokenSuffix}`
          : base
  if (label.textContent !== text) label.textContent = text
  label.toggleAttribute(OFFLINE_PLACEHOLDER_ATTRIBUTE, mode === 'offline')
}

export function selectionCoversOnlyAtom(
  editor: Editor | null,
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
  if (
    atom.contains(range.startContainer) &&
    atom.contains(range.endContainer)
  ) {
    return true
  }
  return (
    range.startContainer === range.endContainer &&
    range.endOffset - range.startOffset === 1 &&
    range.startContainer.childNodes[range.startOffset] === atom
  )
}

export function createDocumentReferenceNodeView(
  host: DocumentReferenceExtensionHost,
): NodeViewConstructor {
  return (node, _view, getPos) => {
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
            typeof current.attrs[REF_DOC_ATTR] === 'string'
              ? current.attrs[REF_DOC_ATTR]
              : ''
          const option = host
            .getReferenceOptions()
            .find((entry) => entry.id === id)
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
          if (section === '') return 'Page'
          if (parseTableCellReferenceSection(section)) return 'Table cell'
          return `Section · ${section}`
        }
        if (!host.isReadOnly()) {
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
          tooltipEdit.innerHTML = host.pencilIconHtml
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
            if (
              host.isReferenceOpen() ||
              dom.classList.contains('reference-redacted')
            ) {
              return
            }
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
            const onOpenReference = host.getOnOpenReference()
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
            docId: isDocumentId(current.attrs[REF_DOC_ATTR])
              ? current.attrs[REF_DOC_ATTR]
              : null,
            section:
              typeof current.attrs[REF_SECTION_ATTR] === 'string'
                ? current.attrs[REF_SECTION_ATTR]
                : null,
            property:
              typeof current.attrs[REF_PROPERTY_ATTR] === 'string'
                ? current.attrs[REF_PROPERTY_ATTR]
                : null,
          }
        }
        const render = (current: typeof node) => {
          currentNode = current
          host.storedReferenceLabels.set(
            label,
            typeof current.attrs.label === 'string' ? current.attrs.label : '',
          )
          const refKey = `${current.attrs[REF_DOC_ATTR] ?? ''}|${current.attrs[REF_SECTION_ATTR] ?? ''}|${current.attrs[REF_PROPERTY_ATTR] ?? ''}`
          const resolved = host.getReferenceValues()[refKey]
          const isOffline = resolved === OFFLINE_REFERENCE
          const isRedacted = resolved === REDACTED_REFERENCE
          const broken = brokenReferenceInfo(resolved)
          dom.classList.toggle('reference-redacted', isRedacted)
          dom.classList.toggle('reference-offline', isOffline)
          dom.classList.toggle('reference-broken', broken !== null)
          if (isRedacted) dom.setAttribute('title', REDACTED_REASON)
          else if (isOffline) dom.setAttribute('title', OFFLINE_REASON)
          else if (broken) dom.setAttribute('title', broken.reason)
          showReferenceLabel(
            host.storedReferenceLabels,
            label,
            isOffline
              ? 'offline'
              : isRedacted
                ? 'redacted'
                : broken
                  ? 'broken'
                  : 'normal',
            broken?.suffix ?? '',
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
            !selectionCoversOnlyAtom(
              host.getEditor(),
              selection,
              dom,
              hadPointerDown && !dragged,
            )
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
          const {
            docId,
            section: docSection,
            property: docProperty,
          } = referenceTarget(currentNode)
          if (!docId) return
          const onOpenReference = host.getOnOpenReference()
          if (onOpenReference) {
            onOpenReference(docId, docSection, docProperty)
            return
          }
          if (host.isReadOnly()) return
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
}

export function createUserMentionNodeView(
  host: UserMentionExtensionHost,
): NodeViewConstructor {
  return (node) => {
        const dom = document.createElement('span')
        dom.className = 'user-mention'
        dom.contentEditable = 'false'
        const render = (current: typeof node) => {
          const id =
            typeof current.attrs[MENTION_USER_ATTR] === 'string'
              ? current.attrs[MENTION_USER_ATTR]
              : ''
          const label =
            typeof current.attrs.label === 'string' ? current.attrs.label : ''
          const groupName = groupNameFromMentionId(id)
          const users = host.getUsers()
          const isSelf = isSelfOrMemberGroupMention(
            id,
            host.getCurrentUser?.() ?? null,
            users,
          )
          if (groupName) {
            dom.className = isSelf
              ? 'user-mention group-mention user-mention-self'
              : 'user-mention group-mention'
            dom.textContent = `@${groupName}`
          } else {
            dom.className = isSelf
              ? 'user-mention user-mention-self'
              : 'user-mention'
            const username = users.find((user) => user.id === id)?.username
            dom.textContent = `@${username || label || 'user'}`
          }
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

export function extractReferencesFromNode(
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

export function syncReferenceLabels(
  editor: Editor | null,
  ready: boolean,
  referenceValues: Record<string, string>,
): void {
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
    const docId =
      typeof node.attrs[REF_DOC_ATTR] === 'string'
        ? node.attrs[REF_DOC_ATTR]
        : ''
    const docSection =
      typeof node.attrs[REF_SECTION_ATTR] === 'string' &&
      node.attrs[REF_SECTION_ATTR] !== ''
        ? node.attrs[REF_SECTION_ATTR]
        : null
    const docProperty =
      typeof node.attrs[REF_PROPERTY_ATTR] === 'string' &&
      node.attrs[REF_PROPERTY_ATTR] !== ''
        ? node.attrs[REF_PROPERTY_ATTR]
        : null
    if (docId === '') return
    const next =
      referenceValues[`${docId}|${docSection ?? ''}|${docProperty ?? ''}`]
    if (
      next === undefined ||
      next === '' ||
      next === node.attrs.label ||
      next === OFFLINE_REFERENCE ||
      brokenReferenceInfo(next) !== null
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
  for (const replacement of replacements.toSorted(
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

export function decorateReferenceLabels(
  editor: Editor | null,
  ready: boolean,
  referenceValues: Record<string, string>,
  storedReferenceLabels: WeakMap<HTMLElement, string>,
): void {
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
    const offline = resolved === OFFLINE_REFERENCE
    const broken = brokenReferenceInfo(resolved)
    element.classList.toggle('reference-redacted', redacted)
    element.classList.toggle('reference-circular', circular)
    element.classList.toggle('reference-offline', offline)
    element.classList.toggle('reference-broken', broken !== null)
    const label = element.querySelector<HTMLElement>(
      '.document-reference-label',
    )
    if (label) {
      showReferenceLabel(
        storedReferenceLabels,
        label,
        offline
          ? 'offline'
          : redacted
            ? 'redacted'
            : broken
              ? 'broken'
              : 'normal',
        broken?.suffix ?? '',
      )
    }
    const nextTitle = redacted
      ? REDACTED_REASON
      : offline
        ? OFFLINE_REASON
        : circular
          ? 'This reference points back to itself.'
          : broken
            ? broken.reason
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

export function decorateUserMentionLabels(
  editor: Editor | null,
  ready: boolean,
  users: MentionUser[],
  currentUser: MentionUser | null = null,
): void {
  if (!ready || !editor || !docHasNodeType(editor.state.doc, MENTION_NODE)) {
    return
  }
  for (const element of editor.view.dom.querySelectorAll<HTMLElement>(
    'span[data-user-id]',
  )) {
    const id = element.getAttribute('data-user-id') ?? ''
    if (id === '') continue
    const isSelf = isSelfOrMemberGroupMention(id, currentUser, users)
    element.classList.toggle('user-mention-self', isSelf)
    const groupName = groupNameFromMentionId(id)
    if (groupName) {
      element.classList.add('group-mention')
      const nextText = `@${groupName}`
      if (element.textContent !== nextText) element.textContent = nextText
      continue
    }
    element.classList.remove('group-mention')
    const username = users.find((user) => user.id === id)?.username
    if (username) {
      const nextText = `@${username}`
      if (element.textContent !== nextText) element.textContent = nextText
    }
  }
}

export function selectionTouchesReference(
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
