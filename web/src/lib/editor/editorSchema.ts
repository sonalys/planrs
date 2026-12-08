import {
  type AnyExtension,
  type Extensions,
  mergeAttributes,
  Node,
} from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { nonEmptyString, withoutForbidden } from '@/lib/editor/formatConstraints'
import {
  atomLabel,
  FormatBold,
  FormatBreak,
  FormatBulletList,
  FormatCode,
  FormatCodeBlock,
  FormatColor,
  FormatHeading,
  FormatItalic,
  FormatLink,
  FormatListItem,
  FormatListKeymap,
  FormatOrderedList,
  FormatParagraph,
  FormatQuote,
  FormatRule,
  FormatStrike,
  FormatUnderline,
} from '@/lib/editor/formatExtensions'
import { formatWriteCheck } from '@/lib/editor/formatWriteCheck'
import {
  REF_DOC_ATTR,
  REF_NODE,
  REF_PATH_ATTR,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
} from '@/lib/editor/storedNames'
import { TextAlign } from '@/lib/editor/textAlign'
import { UserMentionNode } from '@/lib/editor/userMentionNode'
import { FlowSectionNode, SectionWidgetNode } from '@/lib/editor/virtualSections'

/**
 * The extensions that define the rich-text editor's document schema: every
 * node and mark it can hold, under the rich-text format's names (DR-0068
 * (c)). `RichTextEditor.svelte` builds its editors from them, and
 * `schemaFingerprint.ts` describes them so that a schema change cannot ship
 * without a new wire version (FR-WS-016).
 */

/** An optional id a reference names, read from its HTML; absent when empty. */
function referenceId(element: HTMLElement, attribute: string): string | null {
  const value = withoutForbidden(element.getAttribute(attribute) ?? '')
  return value === '' ? null : value
}

/**
 * A reference to another page, one of its sections, or one of its
 * properties (with the `path` of a value inside it). The editor extends it
 * with the node view that shows it.
 */
export const DocumentReferenceNode = Node.create({
  name: REF_NODE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  marks: '',
  addAttributes() {
    return {
      [REF_DOC_ATTR]: {
        default: null,
        parseHTML: (element) => referenceId(element, 'data-doc-ref'),
        renderHTML: (attributes) => ({
          'data-doc-ref': attributes[REF_DOC_ATTR],
        }),
        validate: nonEmptyString(`${REF_NODE}.${REF_DOC_ATTR}`, {
          nullable: false,
        }),
      },
      [REF_SECTION_ATTR]: {
        default: null,
        parseHTML: (element) => referenceId(element, 'data-doc-section'),
        renderHTML: (attributes) =>
          attributes[REF_SECTION_ATTR]
            ? { 'data-doc-section': attributes[REF_SECTION_ATTR] }
            : {},
        validate: nonEmptyString(`${REF_NODE}.${REF_SECTION_ATTR}`, {
          nullable: true,
        }),
      },
      [REF_PROPERTY_ATTR]: {
        default: null,
        parseHTML: (element) => referenceId(element, 'data-doc-property'),
        renderHTML: (attributes) =>
          attributes[REF_PROPERTY_ATTR]
            ? { 'data-doc-property': attributes[REF_PROPERTY_ATTR] }
            : {},
        validate: nonEmptyString(`${REF_NODE}.${REF_PROPERTY_ATTR}`, {
          nullable: true,
        }),
      },
      // DR-0068 (a): a property's value inside it; kept as stored, offered
      // by no command until package 6a-4.
      [REF_PATH_ATTR]: {
        default: null,
        parseHTML: (element) => referenceId(element, 'data-doc-path'),
        renderHTML: (attributes) =>
          attributes[REF_PATH_ATTR]
            ? { 'data-doc-path': attributes[REF_PATH_ATTR] }
            : {},
        validate: nonEmptyString(`${REF_NODE}.${REF_PATH_ATTR}`, {
          nullable: true,
        }),
      },
      label: {
        default: '',
        parseHTML: (element) => withoutForbidden(element.textContent ?? ''),
        renderHTML: () => ({}),
        validate: atomLabel(REF_NODE),
      },
    }
  },
  parseHTML() {
    // A reference that names no page is no reference: its text is kept.
    return [
      {
        tag: '[data-doc-ref]',
        getAttrs: (element) =>
          referenceId(element, 'data-doc-ref') === null ? false : null,
      },
    ]
  },
  renderHTML({ node, HTMLAttributes }) {
    const label = typeof node.attrs.label === 'string' ? node.attrs.label : ''
    const { label: _label, ...attributes } = HTMLAttributes
    return [
      'span',
      mergeAttributes(attributes, {
        class: 'document-reference',
      }),
      label,
    ]
  },
})

export { UserMentionNode }

export interface EditorSchemaOptions {
  /** A page body: its text is split into flow sections. */
  flow?: boolean
  /** Native headings; on for a page body. */
  heading?: boolean
  /** Opaque blocks (checklists, tables, canvases, …) in a page body. */
  sectionWidgets?: boolean
  /** StarterKit's own history; off when collaboration brings its own. */
  undoRedo?: boolean
  /**
   * Configured stand-ins for the schema-only defaults, with the same name and
   * schema: the mounted editor's node views and section contexts.
   */
  nodes?: {
    documentReference?: AnyExtension
    userMention?: AnyExtension
    flowSection?: AnyExtension
    sectionWidget?: AnyExtension
  }
}

/** The schema-defining extensions of one kind of rich-text editor. */
export function editorSchemaExtensions({
  flow = false,
  heading = flow,
  sectionWidgets = false,
  undoRedo = true,
  nodes = {},
}: EditorSchemaOptions = {}): Extensions {
  return [
    // StarterKit brings the document, the text, the drop cursor, and the
    // history; every node and mark it would name as Tiptap does is the
    // format's own below.
    StarterKit.configure({
      blockquote: false,
      bold: false,
      bulletList: false,
      code: false,
      codeBlock: false,
      hardBreak: false,
      heading: false,
      horizontalRule: false,
      italic: false,
      link: false,
      listItem: false,
      listKeymap: false,
      orderedList: false,
      paragraph: false,
      strike: false,
      underline: false,
      // Page sections have explicit focus/navigation. ProseMirror's gap
      // cursor only adds the black line at flow and checklist boundaries.
      gapcursor: false,
      trailingNode: false,
      ...(undoRedo ? {} : { undoRedo: false }),
    }),
    FormatParagraph,
    ...(heading ? [FormatHeading] : []),
    FormatBulletList,
    FormatOrderedList,
    FormatListItem,
    FormatListKeymap,
    FormatQuote,
    FormatCodeBlock,
    FormatRule,
    FormatBreak,
    ...(flow ? [nodes.flowSection ?? FlowSectionNode] : []),
    ...(sectionWidgets ? [nodes.sectionWidget ?? SectionWidgetNode] : []),
    nodes.documentReference ?? DocumentReferenceNode,
    nodes.userMention ?? UserMentionNode,
    // In the format's mark order: link, color, b, i, u, s, code.
    FormatLink,
    FormatColor,
    FormatBold,
    FormatItalic,
    FormatUnderline,
    FormatStrike,
    FormatCode,
    // FR-EDITOR-046, DR-0049: alignment is part of every page schema.
    TextAlign,
    // DR-0068 5d-2: what this editor writes holds to the format.
    formatWriteCheck,
  ]
}
