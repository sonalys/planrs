import {
  type AnyExtension,
  type Extensions,
  mergeAttributes,
  Node,
} from '@tiptap/core'
import { Color } from '@tiptap/extension-color'
import Link from '@tiptap/extension-link'
import { TextStyle } from '@tiptap/extension-text-style'
import StarterKit from '@tiptap/starter-kit'
import { TextAlign } from '@/lib/editor/textAlign'
import { FlowSectionNode, SectionWidgetNode } from '@/lib/editor/virtualSections'

/**
 * The extensions that define the rich-text editor's document schema: every
 * node and mark it can hold. `RichTextEditor.svelte` builds its editors from
 * them, and `schemaFingerprint.ts` describes them so that a schema change
 * cannot ship without a new wire version (FR-WS-016).
 */

/** A link whose rendered `title` falls back to its address. */
const LinkWithTitle = Link.extend({
  renderHTML({ HTMLAttributes }) {
    const allowed = this.options.isAllowedUri(HTMLAttributes.href, {
      defaultValidate: (href: string) =>
        /^(https?:|mailto:|tel:|sms:|ftp:|ftps:|#|\/)/i.test(href),
      protocols: this.options.protocols,
      defaultProtocol: this.options.defaultProtocol,
    })
    if (!allowed) {
      return [
        'a',
        mergeAttributes(this.options.HTMLAttributes, {
          ...HTMLAttributes,
          href: '',
        }),
        0,
      ]
    }
    const title =
      typeof HTMLAttributes.title === 'string' && HTMLAttributes.title !== ''
        ? HTMLAttributes.title
        : typeof HTMLAttributes.href === 'string'
          ? HTMLAttributes.href
          : undefined
    return [
      'a',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        title,
      }),
      0,
    ]
  },
})

/**
 * A reference to another page, one of its sections, or one of its
 * properties. The editor extends it with the node view that shows it.
 */
export const DocumentReferenceNode = Node.create({
  name: 'documentReference',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  marks: '',
  addAttributes() {
    return {
      docId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-doc-ref'),
        renderHTML: (attributes) => ({
          'data-doc-ref': attributes.docId,
        }),
      },
      docSection: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-doc-section'),
        renderHTML: (attributes) =>
          attributes.docSection
            ? { 'data-doc-section': attributes.docSection }
            : {},
      },
      docProperty: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-doc-property'),
        renderHTML: (attributes) =>
          attributes.docProperty
            ? { 'data-doc-property': attributes.docProperty }
            : {},
      },
      label: {
        default: '',
        parseHTML: (element) => element.textContent ?? '',
        renderHTML: () => ({}),
      },
    }
  },
  parseHTML() {
    return [{ tag: '[data-doc-ref]' }]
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

/** A mention of a member. The editor extends it with the node view. */
export const UserMentionNode = Node.create({
  name: 'userMention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes() {
    return {
      userId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-user-id'),
        renderHTML: (attributes) =>
          attributes.userId ? { 'data-user-id': attributes.userId } : {},
      },
      label: {
        default: '',
        parseHTML: (element) => element.textContent?.replace(/^@/, '') ?? '',
        renderHTML: () => ({}),
      },
    }
  },
  parseHTML() {
    return [{ tag: '[data-user-id]' }]
  },
  renderHTML({ HTMLAttributes }) {
    const label =
      typeof HTMLAttributes.label === 'string' ? HTMLAttributes.label : ''
    const { label: _label, ...attributes } = HTMLAttributes
    return [
      'span',
      mergeAttributes(attributes, { class: 'user-mention' }),
      `@${label}`,
    ]
  },
})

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
    StarterKit.configure({
      ...(heading ? {} : { heading: false }),
      // Page sections have explicit focus/navigation. ProseMirror's gap
      // cursor only adds the black line at flow and checklist boundaries.
      gapcursor: false,
      link: false,
      trailingNode: false,
      ...(undoRedo ? {} : { undoRedo: false }),
    }),
    ...(flow ? [nodes.flowSection ?? FlowSectionNode] : []),
    ...(sectionWidgets ? [nodes.sectionWidget ?? SectionWidgetNode] : []),
    nodes.documentReference ?? DocumentReferenceNode,
    nodes.userMention ?? UserMentionNode,
    LinkWithTitle.configure({
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
    }),
    TextStyle,
    Color,
    // FR-EDITOR-046, DR-0049: alignment is part of every page schema.
    TextAlign,
  ]
}
