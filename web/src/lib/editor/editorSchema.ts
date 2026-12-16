import {
  type AnyExtension,
  type Extensions,
  getSchema,
  mergeAttributes,
  Node,
} from '@tiptap/core'
import {
  DOMParser as ProseMirrorDOMParser,
  type Node as ProseMirrorNode,
  type Schema,
} from '@tiptap/pm/model'
import StarterKit from '@tiptap/starter-kit'
import { nonEmptyString, withoutForbidden } from './formatConstraints'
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
} from './formatExtensions'
import { formatWriteCheck } from './formatWriteCheck'
import {
  REF_DOC_ATTR,
  REF_NODE,
  REF_PATH_ATTR,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
} from './storedNames'
import { TextAlign } from './textAlign'
import { UserMentionNode } from './userMentionNode'
import { FlowSectionNode, SectionWidgetNode } from './virtualSections'

function referenceId(element: HTMLElement, attribute: string): string | null {
  const value = withoutForbidden(element.getAttribute(attribute) ?? '')
  return value === '' ? null : value
}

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
  flow?: boolean

  heading?: boolean

  sectionWidgets?: boolean

  undoRedo?: boolean

  nodes?: {
    documentReference?: AnyExtension
    userMention?: AnyExtension
    flowSection?: AnyExtension
    sectionWidget?: AnyExtension
  }
}

export function editorSchemaExtensions({
  flow = false,
  heading = flow,
  sectionWidgets = false,
  undoRedo = true,
  nodes = {},
}: EditorSchemaOptions = {}): Extensions {
  return [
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
    FormatLink,
    FormatColor,
    FormatBold,
    FormatItalic,
    FormatUnderline,
    FormatStrike,
    FormatCode,
    TextAlign,
    formatWriteCheck,
  ]
}

const cachedSchemas = new Map<string, Schema>()
const cachedSchemasByExtensions = new WeakMap<Extensions, Schema>()
const cachedParsersBySchema = new WeakMap<Schema, ProseMirrorDOMParser>()

export function cachedEditorSchema(
  flow = false,
  sectionWidgets = false,
): Schema {
  const key = `${flow ? 1 : 0}:${sectionWidgets ? 1 : 0}`
  let schema = cachedSchemas.get(key)
  if (!schema) {
    schema = getSchema(editorSchemaExtensions({ flow, sectionWidgets }))
    cachedSchemas.set(key, schema)
  }
  return schema
}

export function schemaForExtensions(extensions: Extensions): Schema {
  let schema = cachedSchemasByExtensions.get(extensions)
  if (!schema) {
    schema = getSchema(extensions)
    cachedSchemasByExtensions.set(extensions, schema)
  }
  return schema
}

export function parseHtmlWithSchema(
  html: string,
  schema: Schema,
  htmlParser?: globalThis.DOMParser,
): ProseMirrorNode {
  if (typeof window === 'undefined') {
    throw new Error('parseHtmlWithSchema requires a browser environment')
  }
  let pmParser = cachedParsersBySchema.get(schema)
  if (!pmParser) {
    pmParser = ProseMirrorDOMParser.fromSchema(schema)
    cachedParsersBySchema.set(schema, pmParser)
  }
  const parser = htmlParser ?? new window.DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  if (!doc) throw new Error('Failed to parse HTML string')
  return pmParser.parse(doc.body)
}
