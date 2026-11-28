import { Editor, Node, mergeAttributes } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { DOMSerializer, type Node as ProseMirrorNode } from '@tiptap/pm/model'

/**
 * POC: one ProseMirror document owns the whole page body. Sections are
 * top-level `section` nodes, so they are virtual boundaries derived from node
 * attributes rather than separate DOM contenteditable roots. A native drag can
 * therefore cross sections, headings, and inline references.
 */

export const DocumentReferencePoc = Node.create({
  name: 'documentReference',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      docId: { default: null },
      label: { default: '' },
    }
  },
  parseHTML() {
    return [{ tag: '[data-doc-ref]' }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-doc-ref': node.attrs.docId,
        class: 'poc-reference',
        style: 'user-select: text',
      }),
      node.attrs.label,
    ]
  },
})

export const SectionPoc = Node.create({
  name: 'section',
  group: 'block',
  content:
    '(paragraph | heading | bulletList | orderedList | blockquote | codeBlock | horizontalRule)+',
  defining: true,
  addAttributes() {
    return {
      id: { default: null },
      kind: { default: 'text' },
    }
  },
  parseHTML() {
    return [{ tag: 'div[data-section-id]' }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'poc-section',
        'data-section-id': node.attrs.id,
        'data-section-kind': node.attrs.kind,
      }),
      0,
    ]
  },
})

export function createVirtualSectionEditor(
  element: HTMLElement,
  content: Record<string, unknown>,
): Editor {
  return new Editor({
    element,
    extensions: [
      StarterKit.configure({ link: false }),
      SectionPoc,
      DocumentReferencePoc,
    ],
    content,
  })
}

export interface SerializedSection {
  id: string
  kind: string
  html: string
}

/** Persist the single editor back into the existing per-section HTML map. */
export function serializeVirtualSections(editor: Editor): SerializedSection[] {
  const serializer = DOMSerializer.fromSchema(editor.schema)
  const sections: SerializedSection[] = []
  editor.state.doc.forEach((section) => {
    if (section.type.name !== 'section') return
    const host = document.createElement('div')
    host.appendChild(serializer.serializeFragment(section.content))
    sections.push({
      id: String(section.attrs.id ?? ''),
      kind: String(section.attrs.kind ?? 'text'),
      html: host.innerHTML,
    })
  })
  return sections
}

/** Resolve the virtual section that owns a ProseMirror position. */
export function sectionIdAt(
  doc: ProseMirrorNode,
  position: number,
): string | null {
  let found: string | null = null
  doc.forEach((section, offset) => {
    if (section.type.name !== 'section') return
    if (position >= offset && position <= offset + section.nodeSize) {
      found = String(section.attrs.id ?? '')
    }
  })
  return found
}
