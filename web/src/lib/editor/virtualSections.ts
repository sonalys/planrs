import type { Extensions } from '@tiptap/core'
import { mergeAttributes, Node } from '@tiptap/core'
import { isChangeOrigin } from '@tiptap/extension-collaboration'
import { generateJSON } from '@tiptap/html'
import {
  DOMSerializer,
  type Node as ProseMirrorNode,
  Slice,
} from '@tiptap/pm/model'
import {
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import { mount, unmount } from 'svelte'
import PageSectionHost from '@/lib/components/page/PageSectionHost.svelte'
import type { PageSectionHostContext } from '@/lib/components/page/pageSectionHostContext'
import {
  headingLevel as storedHeadingLevel,
  nonEmptyString,
  OFFERED_HEADING_LEVELS,
} from './formatConstraints'
import {
  BULLET_LIST_NODE,
  CODE_BLOCK_NODE,
  HEADING_LEVEL_ATTR,
  HEADING_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  QUOTE_NODE,
  RULE_NODE,
  SECTION_NODE,
  WIDGET_NODE,
} from './storedNames'

type FlowSectionKind = 'text' | 'heading' | 'widget'

/**
 * Opaque page section kinds rendered as atom nodes in the page document. A
 * block of a type the app does not know is an opaque section of its own kind:
 * it is kept, moved, and removed like the others, and drawn as a placeholder
 * (FR-SECTION-118).
 */
type WidgetSectionKind =
  | 'checklist'
  | 'table'
  | 'view'
  | 'canvas'
  | 'image'
  | 'link'
  | (string & {})

/**
 * The kind a widget node holds; another kind than the known ones stays apart.
 * A type that is no text, or empty, is the kind `unknown`, never empty, so a
 * widget is always told from a text section.
 */
export function widgetKind(kind: unknown): WidgetSectionKind {
  return typeof kind === 'string' && kind !== '' ? kind : 'unknown'
}

/** A stored value of another type reads as no text (FR-SECTION-120). */
function sectionText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * A heading block's level as its record stores it (`page_blocks`, until
 * DR-0068 package 8): another type, or out of range, reads as 2, the level
 * a heading block is made with.
 */
function recordHeadingLevel(level: unknown): number {
  return typeof level === 'number' &&
    Number.isInteger(level) &&
    level >= 1 &&
    level <= 6
    ? level
    : 2
}

/**
 * The level of a heading section: its `h`'s (DR-0068 (d)); the section
 * itself holds none. A section whose first block is no heading reads as 1,
 * the format's default.
 */
function sectionHeadingLevel(section: ProseMirrorNode): number {
  const heading = section.firstChild
  return heading?.type.name === HEADING_NODE
    ? storedHeadingLevel(heading.attrs[HEADING_LEVEL_ATTR])
    : 1
}

export const flowStructureUpdate = new PluginKey('flowStructureUpdate')

export interface FlowSectionInput {
  id: string
  type: FlowSectionKind
  value?: string
  level?: number
  /** Present when `type` is `widget`; names the opaque Svelte block. */
  widget?: WidgetSectionKind
}

export interface SerializedFlowSection {
  id: string
  type: FlowSectionKind
  /** Text sections use HTML; heading sections use plain text; widgets use ''. */
  value: string
  level?: number
  widget?: WidgetSectionKind
}

/**
 * Top-level virtual section. The browser sees one contenteditable (the editor
 * root); the section node supplies the per-section DOM identity that focus,
 * TOC, drag, and persistence still expect.
 */
export interface SectionChromeOptions {
  context: PageSectionHostContext | null
}

interface SectionHostMount {
  dom: HTMLDivElement
  destroy: () => void
}

/**
 * Mount one page-chrome host inside a NodeView. The mounted component renders a
 * snippet owned by `PageSections`, so the DOM stays exactly what the page
 * rendered before the single-root editor existed while the editor treats it as
 * non-editable decoration.
 */
function mountSectionHost(
  context: PageSectionHostContext | null,
  sectionId: string,
  role: 'widget' | 'dropzone' | 'draft' | 'caret',
): SectionHostMount | null {
  if (!context) return null
  const dom = document.createElement('div')
  dom.className = `page-section-${role}-host`
  // The editor's widget frame is already non-editable; adding
  // contenteditable=false here would block one browser selection from crossing
  // into the nested checklist or table editor when the bridge opens.
  dom.dataset.sectionHost = role
  let instance: ReturnType<typeof mount> | null = null
  let destroyed = false
  // A NodeView is often created while a Svelte effect is running (the editor
  // syncs its document from one). Mounting there would make this root a child
  // of that effect; when the effect runs again Svelte detaches such roots but
  // leaves them linked to each other, and two of them updating in one flush
  // then leaves one permanently marked as pending, so its block stops
  // re-rendering. A microtask runs outside every effect.
  queueMicrotask(() => {
    if (destroyed) return
    instance = mount(PageSectionHost, {
      target: dom,
      props: { ctx: context, sectionId, role },
    })
  })
  return {
    dom,
    destroy: () => {
      destroyed = true
      if (instance) void unmount(instance)
    },
  }
}

export const FlowSectionNode = Node.create<SectionChromeOptions>({
  name: SECTION_NODE,
  group: 'block',
  content: `(${PARAGRAPH_NODE} | ${HEADING_NODE} | ${BULLET_LIST_NODE} | ${ORDERED_LIST_NODE} | ${QUOTE_NODE} | ${CODE_BLOCK_NODE} | ${RULE_NODE})+`,
  defining: true,
  // Sections stay isolated so Backspace/Delete cannot merge across a boundary.
  // Vertical caret movement across sections is handled explicitly instead;
  // otherwise ProseMirror would place its gap cursor (the black line) between
  // the two isolated nodes.
  isolating: true,
  addAttributes() {
    return {
      // The block's id: required by the format, never empty.
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-section-id'),
        validate: nonEmptyString(`${SECTION_NODE}.id`, { nullable: false }),
      },
      // DR-0068 5d-2: the format's `kind`, `text` or `heading`; a heading
      // section's level is its `h`'s, and the section holds none.
      kind: {
        default: 'text',
        parseHTML: (element) =>
          element.getAttribute('data-section-kind') === 'heading'
            ? 'heading'
            : 'text',
        validate: nonEmptyString(`${SECTION_NODE}.kind`, {
          nullable: false,
          oneOf: ['text', 'heading'],
        }),
      },
    }
  },
  parseHTML() {
    return [{ tag: 'section[data-section-id]:not([data-section-widget])' }]
  },
  renderHTML({ node, HTMLAttributes }) {
    const kind = node.attrs.kind === 'heading' ? 'heading' : 'text'
    const level = kind === 'heading' ? sectionHeadingLevel(node) : null
    const classes =
      kind === 'heading'
        ? 'block heading-block page-block flow-section flow-heading'
        : 'block text-block page-block flow-section flow-text'
    return [
      'section',
      mergeAttributes(HTMLAttributes, {
        class: classes,
        'data-section-id': node.attrs.id,
        'data-section-kind': kind,
        'data-page-section': node.attrs.id,
        'data-focus-key': node.attrs.id,
        ...(level ? { 'data-heading-level': String(level) } : {}),
      }),
      [
        'div',
        { class: 'page-block-content' },
        [
          'div',
          {
            class: kind === 'heading' ? 'heading-editor' : 'section-editor',
          },
          [
            'div',
            {
              class: kind === 'heading' ? 'heading-input' : 'rich-text-section',
              'data-selection-key': node.attrs.id,
              ...(level ? { 'data-heading-level': String(level) } : {}),
            },
            0,
          ],
        ],
      ],
    ]
  },
  addOptions() {
    return { context: null }
  },
  addNodeView() {
    const context = this.options.context
    return ({ node, editor, getPos }) => {
      let current = node
      const dom = document.createElement('section')
      const contentWrapper = document.createElement('div')
      contentWrapper.className = 'page-block-content'
      const editorWrapper = document.createElement('div')
      const contentDOM = document.createElement('div')
      const dropzoneHost = mountSectionHost(
        context,
        String(node.attrs.id ?? ''),
        'dropzone',
      )
      const draftHost = mountSectionHost(
        context,
        String(node.attrs.id ?? ''),
        'draft',
      )
      const caretHost = mountSectionHost(
        context,
        String(node.attrs.id ?? ''),
        'caret',
      )
      const menu = document.createElement('div')
      menu.className = 'heading-level-menu'
      menu.contentEditable = 'false'
      menu.style.userSelect = 'none'
      const trigger = document.createElement('button')
      trigger.type = 'button'
      trigger.className = 'heading-level-trigger'
      trigger.setAttribute('aria-haspopup', 'menu')
      const options = document.createElement('div')
      options.className = 'heading-level-options'
      options.setAttribute('role', 'menu')
      options.setAttribute('aria-label', 'Heading level')
      // The writer is offered levels 1 to 3; a stored 4 to 6 is shown as it
      // is, with none of these checked.
      const levelButtons = OFFERED_HEADING_LEVELS.map((level) => {
        const button = document.createElement('button')
        button.type = 'button'
        button.dataset.level = String(level)
        button.setAttribute('role', 'menuitemradio')
        button.textContent = `H${level}`
        button.title = `Heading ${level}`
        button.setAttribute('aria-label', `Heading ${level}`)
        button.addEventListener('mousedown', (event) => event.preventDefault())
        button.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          setLevel(level)
        })
        return button
      })
      options.append(...levelButtons)
      menu.append(trigger, options)
      editorWrapper.append(contentDOM, menu)
      contentWrapper.append(editorWrapper)
      if (dropzoneHost) dom.append(dropzoneHost.dom)
      dom.append(contentWrapper)
      if (draftHost) dom.append(draftHost.dom)
      if (caretHost) dom.append(caretHost.dom)

      const setLevel = (level: number): void => {
        const position = getPos?.()
        if (typeof position !== 'number') return
        if (current.firstChild?.type.name !== HEADING_NODE) return
        // Only the `h` holds the level (DR-0068 (d)); it keeps its other
        // attributes, such as its alignment (FR-EDITOR-046).
        const transaction = editor.state.tr
        transaction.setNodeMarkup(position + 1, undefined, {
          ...current.firstChild.attrs,
          [HEADING_LEVEL_ATTR]: level,
        })
        editor.view.dispatch(transaction)
      }

      const render = (next: typeof node): void => {
        current = next
        const kind = next.attrs.kind === 'heading' ? 'heading' : 'text'
        const level = sectionHeadingLevel(next)
        dom.className =
          kind === 'heading'
            ? 'block heading-block page-block flow-section flow-heading'
            : 'block text-block page-block flow-section flow-text'
        dom.dataset.sectionId = String(next.attrs.id ?? '')
        dom.dataset.sectionKind = kind
        dom.dataset.pageSection = String(next.attrs.id ?? '')
        dom.dataset.focusKey = String(next.attrs.id ?? '')
        contentDOM.dataset.selectionKey = String(next.attrs.id ?? '')
        dom.setAttribute('role', 'group')
        dom.setAttribute(
          'aria-label',
          kind === 'heading' ? `Heading ${level}` : 'Text section',
        )
        editorWrapper.className =
          kind === 'heading' ? 'heading-editor' : 'section-editor'
        contentDOM.className =
          kind === 'heading' ? 'heading-input' : 'rich-text-section'
        if (kind === 'heading') {
          dom.dataset.headingLevel = String(level)
          contentDOM.dataset.headingLevel = String(level)
          trigger.textContent = `H${level}`
          trigger.title = 'Heading level'
          trigger.setAttribute('aria-label', `Heading level: H${level}`)
          for (const button of levelButtons) {
            const buttonLevel = Number(button.dataset.level)
            button.classList.toggle('active', buttonLevel === level)
            button.setAttribute(
              'aria-checked',
              buttonLevel === level ? 'true' : 'false',
            )
          }
        } else {
          delete dom.dataset.headingLevel
          delete contentDOM.dataset.headingLevel
        }
        menu.hidden = kind !== 'heading' || !editor.isEditable
      }

      render(node)
      return {
        dom,
        contentDOM,
        stopEvent: (event) =>
          event.target instanceof globalThis.Node &&
          (menu.contains(event.target) ||
            dropzoneHost?.dom.contains(event.target) === true ||
            draftHost?.dom.contains(event.target) === true ||
            caretHost?.dom.contains(event.target) === true),
        ignoreMutation: (mutation) =>
          mutation.type !== 'selection' &&
          (dropzoneHost?.dom.contains(mutation.target) === true ||
            draftHost?.dom.contains(mutation.target) === true ||
            caretHost?.dom.contains(mutation.target) === true),
        update: (next) => {
          if (next.type !== current.type) return false
          if (next.attrs.id !== current.attrs.id) return false
          render(next)
          return true
        },
        destroy: () => {
          dropzoneHost?.destroy()
          draftHost?.destroy()
          caretHost?.destroy()
        },
      }
    }
  },
  addProseMirrorPlugins() {
    const key = new PluginKey('flowSectionGuard')
    // Any top-level page section node, text or opaque widget, must survive
    // keyboard edits: each one is also a page_blocks entry. Remote Yjs
    // updates and programmatic content swaps bypass this guard.
    const ids = (doc: ProseMirrorNode): string[] => {
      const result: string[] = []
      doc.forEach((section) => {
        if (
          section.type.name === SECTION_NODE ||
          section.type.name === WIDGET_NODE
        ) {
          result.push(String(section.attrs.id ?? ''))
        }
      })
      return result
    }
    return [
      new Plugin({
        key,
        filterTransaction: (transaction) => {
          if (!transaction.docChanged) return true
          // Remote Yjs structure changes are authoritative. Only local keyboard
          // edits must preserve the app-owned section list.
          if (isChangeOrigin(transaction)) return true
          const uiEvent = transaction.getMeta('uiEvent')
          if (this.options.context) {
            if (transaction.getMeta(flowStructureUpdate)) return true
          } else if (typeof uiEvent !== 'string') return true
          const before = ids(transaction.before)
          const after = ids(transaction.doc)
          return (
            before.length === after.length &&
            before.every((id, index) => id === after[index])
          )
        },
      }),
    ]
  },
})

/**
 * Opaque page section: checklist, table, view, or canvas.
 *
 * The node stores only the page section identity and kind. Its NodeView mounts
 * the page-owned block, which keeps its own content, CRDT documents, controls,
 * and access checks. The page document never sees that content and never
 * mirrors its updates.
 */
export const SectionWidgetNode = Node.create<SectionChromeOptions>({
  name: WIDGET_NODE,
  group: 'block',
  atom: true,
  selectable: false,
  draggable: false,
  isolating: true,
  addOptions() {
    return { context: null }
  },
  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-section-id'),
      },
      kind: {
        default: 'checklist',
        parseHTML: (element) =>
          element.getAttribute('data-section-widget') ?? 'checklist',
      },
    }
  },
  parseHTML() {
    return [{ tag: 'section[data-section-widget]', priority: 60 }]
  },
  renderHTML({ node, HTMLAttributes }) {
    const id = String(node.attrs.id ?? '')
    const kind = String(node.attrs.kind ?? 'checklist')
    return [
      'section',
      mergeAttributes(HTMLAttributes, {
        class: 'block page-block page-section-widget',
        'data-section-widget': kind,
        'data-section-id': id,
        'data-page-section': id,
        'data-focus-key': id,
      }),
    ]
  },
  addNodeView() {
    const context = this.options.context
    return ({ node }) => {
      let current = node
      const sectionId = String(node.attrs.id ?? '')
      const dom = document.createElement('div')
      dom.className = 'page-section-widget-frame'
      dom.dataset.sectionWidgetFrame = sectionId
      dom.contentEditable = 'false'
      const dropzoneHost = mountSectionHost(context, sectionId, 'dropzone')
      const widgetHost = mountSectionHost(context, sectionId, 'widget')
      const draftHost = mountSectionHost(context, sectionId, 'draft')
      // The widget block renders its own caret position inside its section,
      // which also gives that caret the block's height to stand against.
      if (dropzoneHost) dom.append(dropzoneHost.dom)
      if (widgetHost) dom.append(widgetHost.dom)
      if (draftHost) dom.append(draftHost.dom)
      return {
        dom,
        stopEvent: () => true,
        ignoreMutation: () => true,
        update: (next) => {
          if (next.type !== current.type) return false
          if (String(next.attrs.id ?? '') !== sectionId) return false
          current = next
          return true
        },
        destroy: () => {
          dropzoneHost?.destroy()
          widgetHost?.destroy()
          draftHost?.destroy()
        },
      }
    }
  },
})

function textSectionContent(value: string, extensions: Extensions): unknown[] {
  if (value.trim() === '') return [{ type: PARAGRAPH_NODE }]
  try {
    const doc = generateJSON(value, extensions) as {
      content?: unknown[]
    }
    return doc.content && doc.content.length > 0
      ? doc.content
      : [{ type: PARAGRAPH_NODE }]
  } catch {
    return [{ type: PARAGRAPH_NODE }]
  }
}

/** Build the JSON doc for one flow run. */
export function flowDocumentJSON(
  sections: readonly FlowSectionInput[],
  extensions: Extensions,
): Record<string, unknown> {
  return {
    type: 'doc',
    content: sections.map((section) => {
      if (section.type === 'widget') {
        return {
          type: WIDGET_NODE,
          attrs: {
            id: section.id,
            kind: widgetKind(section.widget),
          },
        }
      }
      // The section's value and level come from a stored block another
      // writer may have filled with any type: read them as their kind's zero.
      const value = sectionText(section.value)
      if (section.type === 'heading') {
        return {
          type: SECTION_NODE,
          attrs: { id: section.id, kind: 'heading' },
          content: [
            {
              type: HEADING_NODE,
              attrs: { [HEADING_LEVEL_ATTR]: recordHeadingLevel(section.level) },
              ...(value.trim() === ''
                ? {}
                : {
                    content: [{ type: 'text', text: value }],
                  }),
            },
          ],
        }
      }
      return {
        type: SECTION_NODE,
        attrs: { id: section.id, kind: 'text' },
        content: textSectionContent(value, extensions),
      }
    }),
  }
}

function headingValue(section: ProseMirrorNode): {
  value: string
  level: number
} {
  return {
    value: section.textBetween(0, section.content.size, ' '),
    level: sectionHeadingLevel(section),
  }
}

/** Serialize one editor doc back to the per-section values the app saves. */
export function serializeFlowSections(
  doc: ProseMirrorNode,
): SerializedFlowSection[] {
  const serializer = DOMSerializer.fromSchema(doc.type.schema)
  const sections: SerializedFlowSection[] = []
  doc.forEach((section) => {
    if (section.type.name === WIDGET_NODE) {
      const id = String(section.attrs.id ?? '')
      if (id === '') return
      const kind = section.attrs.kind
      sections.push({
        id,
        type: 'widget',
        value: '',
        widget: widgetKind(kind),
      })
      return
    }
    if (section.type.name !== SECTION_NODE) return
    const id = String(section.attrs.id ?? '')
    if (id === '') return
    if (section.attrs.kind === 'heading') {
      const heading = headingValue(section)
      sections.push({
        id,
        type: 'heading',
        value: heading.value,
        level: heading.level,
      })
      return
    }
    const host = document.createElement('div')
    host.appendChild(serializer.serializeFragment(section.content))
    sections.push({ id, type: 'text', value: host.innerHTML })
  })
  return sections
}

/** Resolve the virtual section that owns a ProseMirror position. */
export function sectionIdAt(
  doc: ProseMirrorNode,
  position: number,
): string | null {
  return sectionAt(doc, position)?.id ?? null
}

export interface FlowSectionAt {
  id: string
  kind: FlowSectionKind
}

/** Resolve the virtual section and its kind at a ProseMirror position. */
export function sectionAt(
  doc: ProseMirrorNode,
  position: number,
): FlowSectionAt | null {
  let found: FlowSectionAt | null = null
  doc.forEach((section, offset) => {
    if (section.type.name === WIDGET_NODE) {
      if (offset <= position) {
        found = { id: String(section.attrs.id ?? ''), kind: 'widget' }
      }
      return
    }
    if (section.type.name !== SECTION_NODE) return
    if (offset <= position) {
      found = {
        id: String(section.attrs.id ?? ''),
        kind: section.attrs.kind === 'heading' ? 'heading' : 'text',
      }
    }
  })
  return found
}

export interface SectionRange {
  /** Position before the section node. */
  from: number
  /** Position after the section node. */
  to: number
  /** First selectable position inside the section. */
  contentFrom: number
  /** Last selectable position inside the section. */
  contentTo: number
  /** Opaque atom section: it has no editable content of its own. */
  atom: boolean
}

/** Locate a section node by id. */
export function sectionRange(
  doc: ProseMirrorNode,
  id: string,
): SectionRange | null {
  let found: SectionRange | null = null
  doc.forEach((section, offset) => {
    if (found) return
    const isWidget = section.type.name === WIDGET_NODE
    if (!isWidget && section.type.name !== SECTION_NODE) return
    if (String(section.attrs.id ?? '') !== id) return
    found = {
      from: offset,
      to: offset + section.nodeSize,
      contentFrom: isWidget ? offset : offset + 1,
      contentTo: isWidget ? offset + 1 : offset + section.nodeSize - 1,
      atom: isWidget,
    }
  })
  return found
}

export interface CrossSectionReplace {
  /** Text and heading sections wholly inside the range, in page order. */
  covered: string[]
  /** Opaque widget sections wholly inside the range, in page order. */
  widgets?: string[]
  /**
   * Set when the range covered every block of the page: the id of the empty
   * text section the transaction added in their place.
   */
  placeholder?: string
}

/** One block of the page inside a range of the page document. */
export interface PageRangeSection {
  id: string
  /** Rich-text HTML of the selected part of a text or heading section. */
  html: string
  /** Set for an opaque section, which is listed only when wholly covered. */
  widget?: WidgetSectionKind
}

/**
 * What a selection in one block of the page holds, as content: the form it
 * is copied in.
 *
 * A slice cut out of the page document carries the block around it as an
 * open node. The block is where the content was, not part of it: left in,
 * a paste takes the block for the thing to keep, and a copied heading ends
 * up as plain text in the paragraph that holds the caret. A block the
 * selection only touches at an edge holds nothing of it and is left out
 * (FR-SECTION-057).
 *
 * FR-EDITOR-043: a heading, or the selected part of one, is copied as a
 * heading of its own, so a paste makes a heading of it and not a run of text.
 *
 * A slice that reaches into more than one block is returned as it is; such a
 * copy also carries the page's own format, which a paste uses first.
 */
export function sliceWithinSection(slice: Slice): Slice {
  const sections: ProseMirrorNode[] = []
  slice.content.forEach((node) => {
    sections.push(node)
  })
  if (
    sections.length === 0 ||
    sections.some((node) => node.type.name !== SECTION_NODE)
  ) {
    return slice
  }
  const holdsContent = (section: ProseMirrorNode | undefined): boolean =>
    section !== undefined && hasContent(section, 0, section.content.size)
  let { openStart, openEnd } = slice
  if (sections.length > 1 && openStart > 0 && !holdsContent(sections[0])) {
    sections.shift()
    openStart = 0
  }
  if (sections.length > 1 && openEnd > 0 && !holdsContent(sections.at(-1))) {
    sections.pop()
    openEnd = 0
  }
  const section = sections.length === 1 ? sections[0] : undefined
  if (!section) return slice
  const only =
    section.content.childCount === 1 ? section.content.firstChild : null
  if (only?.type.name === HEADING_NODE) return new Slice(section.content, 0, 0)
  return new Slice(
    section.content,
    Math.max(openStart - 1, 0),
    Math.max(openEnd - 1, 0),
  )
}

/**
 * Whether anything lies between two positions: text, a reference, a line
 * break, a rule. The blocks that only wrap such content do not count.
 */
function hasContent(
  parent: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  if (from >= to) return false
  let found = false
  parent.nodesBetween(from, to, (node) => {
    if (node.isLeaf) found = true
    return !found
  })
  return found
}

/**
 * The blocks a range of the page document covers, in page order.
 *
 * A text or heading section contributes the part of its content inside the
 * range; a section the range only touches at an edge, so that nothing of its
 * content is inside, contributes nothing. An opaque widget is listed only when it lies wholly inside the range, since the
 * page document holds none of its content.
 */
export function pageRangeSections(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): PageRangeSection[] {
  if (from < 0 || to > doc.content.size || from >= to) return []
  const serializer = DOMSerializer.fromSchema(doc.type.schema)
  const sections: PageRangeSection[] = []
  doc.forEach((section, offset) => {
    const end = offset + section.nodeSize
    if (end <= from || offset >= to) return
    const id = String(section.attrs.id ?? '')
    if (id === '') return
    if (section.type.name === WIDGET_NODE) {
      if (offset < from || end > to) return
      const kind = section.attrs.kind
      sections.push({
        id,
        html: '',
        widget: widgetKind(kind),
      })
      return
    }
    if (section.type.name !== SECTION_NODE) return
    const whole = offset >= from && end <= to
    const start = Math.max(from, offset + 1)
    const stop = Math.min(to, end - 1)
    // A section the range merely reaches the edge of holds nothing selected:
    // the range ends before its first character or starts after its last. A
    // wholly covered one is kept even when it is an empty paragraph.
    if (!whole && !hasContent(doc, start, stop)) return
    const host = document.createElement('div')
    host.appendChild(
      serializer.serializeFragment(
        whole ? section.content : doc.slice(start, stop).content,
      ),
    )
    sections.push({ id, html: host.innerHTML })
  })
  return sections
}

/**
 * Replace a range that starts in one text or heading section and ends in a
 * later one, without changing the section list.
 *
 * Every section is also a `page_blocks` entry, so the section guard rejects a
 * plain replace over such a range: it would merge the last section into the
 * first. This instead trims the selected tail of the first section and the
 * selected head of the last one, so both keep their identity, and reports the
 * sections in between for the app to remove through its own section path.
 *
 * Returns null, leaving the transaction untouched, when the range stays in one
 * section, an endpoint is outside text, or the range covers an opaque widget.
 */
export function replaceAcrossSections(
  transaction: Transaction,
  from: number,
  to: number,
  text = '',
): CrossSectionReplace | null {
  const doc = transaction.doc
  if (from < 0 || to > doc.content.size || from >= to) return null
  const $from = doc.resolve(from)
  const $to = doc.resolve(to)
  if (!$from.parent.inlineContent || !$to.parent.inlineContent) return null
  const first = $from.index(0)
  const last = $to.index(0)
  if (first >= last) return null
  const covered: string[] = []
  for (let index = first; index <= last; index += 1) {
    const section = doc.child(index)
    if (section.type.name !== SECTION_NODE) return null
    if (index > first && index < last) {
      covered.push(String(section.attrs.id ?? ''))
    }
  }
  const tailEnd = Selection.findFrom(doc.resolve($from.end(1)), -1, true)
  const headStart = Selection.findFrom(doc.resolve($to.start(1)), 1, true)
  if (!tailEnd || !headStart) return null
  // Trim the later section first so the earlier positions stay valid.
  if (to > headStart.from) transaction.delete(headStart.from, to)
  if (from < tailEnd.to) transaction.delete(from, tailEnd.to)
  if (text !== '') transaction.insertText(text, from)
  transaction.setSelection(
    TextSelection.create(transaction.doc, from + text.length),
  )
  return { covered }
}

/**
 * Delete the page text inside a range that may also cover, start in, or end in
 * opaque widget sections, without changing the section list.
 *
 * Widgets own their content, so the transaction never changes one. A text or
 * heading section that holds an endpoint of the range is trimmed and survives;
 * one that lies wholly between the endpoints is reported for the app to
 * remove, and so is a widget the range wholly covers.
 *
 * A range that covers the whole page needs `newSectionId`: the transaction
 * then only adds one empty text section, named in the result, and every
 * original block is reported as covered.
 *
 * Returns null, leaving the transaction untouched, when the range holds no
 * page text and covers no widget.
 */
export function deleteTextAcrossSections(
  transaction: Transaction,
  from: number,
  to: number,
  newSectionId?: () => string,
): CrossSectionReplace | null {
  const doc = transaction.doc
  if (from < 0 || to > doc.content.size || from >= to) return null
  const covered: string[] = []
  const widgets: string[] = []
  const trims: Array<{ from: number; to: number }> = []
  let outside = 0
  doc.forEach((section, offset) => {
    const end = offset + section.nodeSize
    const isWidget = section.type.name === WIDGET_NODE
    const isText = section.type.name === SECTION_NODE
    if (end <= from || offset >= to) {
      if (isWidget || isText) outside += 1
      return
    }
    if (isWidget) {
      if (offset >= from && end <= to) {
        widgets.push(String(section.attrs.id ?? ''))
      } else {
        outside += 1
      }
      return
    }
    if (!isText) return
    const first = Selection.findFrom(doc.resolve(offset + 1), 1, true)
    const last = Selection.findFrom(doc.resolve(end - 1), -1, true)
    if (!first || !last) {
      outside += 1
      return
    }
    const holdsEndpoint = (from > offset && from < end) || (to > offset && to < end)
    if (!holdsEndpoint) {
      covered.push(String(section.attrs.id ?? ''))
      return
    }
    outside += 1
    const trimFrom = Math.max(from, first.from)
    const trimTo = Math.min(to, last.to)
    if (trimFrom < trimTo) trims.push({ from: trimFrom, to: trimTo })
  })
  if (trims.length === 0 && covered.length === 0 && widgets.length === 0) {
    return null
  }
  // A page never has zero blocks. When the range covers every one of them, a
  // new empty text section takes their place and holds the caret. Every
  // original block is reported, so the app restores each one with its own
  // content and nothing depends on this editor's history for it.
  if (outside === 0) {
    const flowSection = doc.type.schema.nodes[SECTION_NODE]
    const paragraph = doc.type.schema.nodes[PARAGRAPH_NODE]
    if (!newSectionId || !flowSection || !paragraph) return null
    const placeholder = newSectionId()
    transaction.insert(
      0,
      flowSection.create(
        { id: placeholder, kind: 'text' },
        paragraph.create(),
      ),
    )
    const caret = Selection.findFrom(transaction.doc.resolve(1), 1, true)
    if (caret) transaction.setSelection(caret)
    return { covered, widgets, placeholder }
  }
  // Trim later sections first so the earlier positions stay valid.
  for (const trim of trims.reverse()) transaction.delete(trim.from, trim.to)
  if (from <= transaction.doc.content.size) {
    const $from = transaction.doc.resolve(from)
    if ($from.parent.inlineContent) {
      transaction.setSelection(TextSelection.create(transaction.doc, from))
    }
  }
  return { covered, widgets }
}
