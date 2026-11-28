import type { Extensions } from '@tiptap/core'
import { mergeAttributes, Node } from '@tiptap/core'
import { generateJSON } from '@tiptap/html'
import { DOMSerializer, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'

type FlowSectionKind = 'text' | 'heading'

export interface FlowSectionInput {
  id: string
  type: FlowSectionKind
  value: string
  level?: number
}

export interface SerializedFlowSection {
  id: string
  type: FlowSectionKind
  /** Text sections use HTML; heading sections use plain text. */
  value: string
  level?: number
}

/**
 * Top-level virtual section. The browser sees one contenteditable (the editor
 * root); the section node supplies the per-section DOM identity that focus,
 * TOC, drag, and persistence still expect.
 */
export const FlowSectionNode = Node.create({
  name: 'flowSection',
  group: 'block',
  content:
    '(paragraph | heading | bulletList | orderedList | blockquote | codeBlock | horizontalRule)+',
  defining: true,
  // Sections stay isolated so Backspace/Delete cannot merge across a boundary.
  // Vertical caret movement across sections is handled explicitly instead;
  // otherwise ProseMirror would place its gap cursor (the black line) between
  // the two isolated nodes.
  isolating: true,
  addAttributes() {
    return {
      id: { default: null },
      kind: { default: 'text' },
      level: { default: null },
    }
  },
  parseHTML() {
    return [{ tag: '[data-section-id]' }]
  },
  renderHTML({ node, HTMLAttributes }) {
    const kind = node.attrs.kind === 'heading' ? 'heading' : 'text'
    const level = kind === 'heading' ? Number(node.attrs.level) || 2 : null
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
              ...(level ? { 'data-heading-level': String(level) } : {}),
            },
            0,
          ],
        ],
      ],
    ]
  },
  addNodeView() {
    return ({ node, editor, getPos }) => {
      let current = node
      const dom = document.createElement('section')
      const contentWrapper = document.createElement('div')
      contentWrapper.className = 'page-block-content'
      const editorWrapper = document.createElement('div')
      const contentDOM = document.createElement('div')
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
      const levelButtons = [1, 2, 3].map((level) => {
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
      dom.append(contentWrapper)

      const setLevel = (level: number): void => {
        const position = getPos?.()
        if (typeof position !== 'number') return
        if (current.firstChild?.type.name !== 'heading') return
        const transaction = editor.state.tr
        transaction.setNodeMarkup(position, undefined, {
          ...current.attrs,
          level,
        })
        transaction.setNodeMarkup(position + 1, undefined, { level })
        editor.view.dispatch(transaction)
      }

      const render = (next: typeof node): void => {
        current = next
        const kind = next.attrs.kind === 'heading' ? 'heading' : 'text'
        const level = Number(next.attrs.level) || 2
        dom.className =
          kind === 'heading'
            ? 'block heading-block page-block flow-section flow-heading'
            : 'block text-block page-block flow-section flow-text'
        dom.dataset.sectionId = String(next.attrs.id ?? '')
        dom.dataset.sectionKind = kind
        dom.dataset.pageSection = String(next.attrs.id ?? '')
        dom.dataset.focusKey = String(next.attrs.id ?? '')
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
        update: (next) => {
          if (next.type !== current.type) return false
          render(next)
          return true
        },
      }
    }
  },
  addProseMirrorPlugins() {
    const key = new PluginKey('flowSectionGuard')
    const ids = (doc: ProseMirrorNode): string[] => {
      const result: string[] = []
      doc.forEach((section) => {
        if (section.type.name === 'flowSection') {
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
          // Keyboard edits and cut must not delete a virtual section node:
          // every flow section is also a page_sections entry. Remote Yjs
          // updates and programmatic content swaps bypass this guard.
          const uiEvent = transaction.getMeta('uiEvent')
          if (typeof uiEvent !== 'string') return true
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

function textSectionContent(value: string, extensions: Extensions): unknown[] {
  if (value.trim() === '') return [{ type: 'paragraph' }]
  try {
    const doc = generateJSON(value, extensions) as {
      content?: unknown[]
    }
    return doc.content && doc.content.length > 0
      ? doc.content
      : [{ type: 'paragraph' }]
  } catch {
    return [{ type: 'paragraph' }]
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
      if (section.type === 'heading') {
        return {
          type: 'flowSection',
          attrs: {
            id: section.id,
            kind: 'heading',
            level: section.level ?? 2,
          },
          content: [
            {
              type: 'heading',
              attrs: { level: section.level ?? 2 },
              ...(section.value.trim() === ''
                ? {}
                : {
                    content: [{ type: 'text', text: section.value }],
                  }),
            },
          ],
        }
      }
      return {
        type: 'flowSection',
        attrs: { id: section.id, kind: 'text', level: null },
        content: textSectionContent(section.value, extensions),
      }
    }),
  }
}

function headingValue(section: ProseMirrorNode): {
  value: string
  level: number
} {
  const heading = section.firstChild
  return {
    value: section.textBetween(0, section.content.size, ' '),
    level: Number(heading?.attrs.level) || Number(section.attrs.level) || 2,
  }
}

/** Serialize one editor doc back to the per-section values the app saves. */
export function serializeFlowSections(
  doc: ProseMirrorNode,
): SerializedFlowSection[] {
  const serializer = DOMSerializer.fromSchema(doc.type.schema)
  const sections: SerializedFlowSection[] = []
  doc.forEach((section) => {
    if (section.type.name !== 'flowSection') return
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
    if (section.type.name !== 'flowSection') return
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
}

/** Locate a section node by id. */
export function sectionRange(
  doc: ProseMirrorNode,
  id: string,
): SectionRange | null {
  let found: SectionRange | null = null
  doc.forEach((section, offset) => {
    if (found) return
    if (section.type.name !== 'flowSection') return
    if (String(section.attrs.id ?? '') !== id) return
    found = {
      from: offset,
      to: offset + section.nodeSize,
      contentFrom: offset + 1,
      contentTo: offset + section.nodeSize - 1,
    }
  })
  return found
}
