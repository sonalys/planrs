import { mergeAttributes, Node } from '@tiptap/core'
import { isChangeOrigin } from '@tiptap/extension-collaboration'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { nonEmptyString, OFFERED_HEADING_LEVELS } from './formatConstraints'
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
import { sectionHeadingLevel } from './virtualSectionRange'

export const flowStructureUpdate = new PluginKey('flowStructureUpdate')

export type SectionHostRole = 'widget' | 'dropzone' | 'draft' | 'caret'

export interface SectionHostMount {
  dom: HTMLDivElement
  destroy: () => void
}

type SectionHostMounter<Context> = (
  context: Context | null,
  sectionId: string,
  role: SectionHostRole,
) => SectionHostMount | null

/**
 * Top-level virtual section. The browser sees one contenteditable (the editor
 * root); the section node supplies the per-section DOM identity that focus,
 * TOC, drag, and persistence still expect.
 */
interface SectionChromeOptions<Context = unknown> {
  context: Context | null
}

/**
 * Create the `flowSection` TipTap node with an injected host mounter so this
 * module stays free of component imports (DR-0083).
 */
export function createFlowSectionNode<Context>(
  mountSectionHost: SectionHostMounter<Context>,
) {
  return Node.create<SectionChromeOptions<Context>>({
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
                class:
                  kind === 'heading' ? 'heading-input' : 'rich-text-section',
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
          button.addEventListener('mousedown', (event) =>
            event.preventDefault(),
          )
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
            // Remote Yjs structure changes are authoritative. Only local
            // keyboard edits must preserve the app-owned section list.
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
}

/**
 * Opaque page section: checklist, table, view, or canvas.
 *
 * The node stores only the page section identity and kind. Its NodeView mounts
 * the page-owned block, which keeps its own content, CRDT documents, controls,
 * and access checks. The page document never sees that content and never
 * mirrors its updates.
 */
export function createSectionWidgetNode<Context>(
  mountSectionHost: SectionHostMounter<Context>,
) {
  return Node.create<SectionChromeOptions<Context>>({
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
        // FR-EDITOR-073: absorb pointer focus on non-focusable widget chrome so
        // clicks inside an opaque block do not focus the enclosing editable
        // page flow editor or paint a stray caret inside the widget, while
        // keeping the frame out of the Tab order.
        dom.tabIndex = -1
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
}
