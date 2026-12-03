import { getSchema } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import {
  type EditorSchemaOptions,
  editorSchemaExtensions,
} from '@/lib/editor/editorSchema'

/**
 * FR-WS-016: a description of every document schema the rich-text editor
 * uses, so that a change to it is seen and cannot ship without a new wire
 * version. `schemaFingerprint.json` lists the fingerprint of each wire
 * version; `schemaFingerprint.test.ts` fails when the current one is not the
 * last entry.
 */

/**
 * The option sets the app builds editors with that give different schemas:
 * a page body (flow sections, headings and opaque blocks), one section's
 * content as it is parsed (headings, no sections), and a plain text field
 * (a checklist label, a property: no headings, no sections). `undoRedo` and
 * the node views do not change the schema.
 */
const SCHEMA_VARIANTS: Record<string, EditorSchemaOptions> = {
  page: { flow: true, heading: true, sectionWidgets: true },
  sectionContent: { flow: false, heading: true },
  text: { flow: false, heading: false },
}

/** JSON with every object's keys sorted, so the text depends on content only. */
function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJSON(entry)).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJSON(entry)}`)
      .join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

type AttributeSpecs = Record<string, { default?: unknown }> | undefined

/** Attribute names with their defaults; one without a default is required. */
function describeAttributes(attrs: AttributeSpecs): Record<string, unknown> {
  const described: Record<string, unknown> = {}
  for (const [name, spec] of Object.entries(attrs ?? {})) {
    described[name] =
      spec && 'default' in spec ? { default: spec.default ?? null } : { required: true }
  }
  return described
}

function describeSchema(schema: Schema): Record<string, unknown> {
  const nodes: Record<string, unknown> = {}
  for (const [name, type] of Object.entries(schema.nodes)) {
    const spec = type.spec
    nodes[name] = {
      atom: spec.atom ?? false,
      attrs: describeAttributes(spec.attrs),
      content: spec.content ?? null,
      group: spec.group ?? null,
      inline: spec.inline ?? false,
      marks: spec.marks ?? null,
    }
  }
  const marks: Record<string, unknown> = {}
  for (const [name, type] of Object.entries(schema.marks)) {
    const spec = type.spec
    marks[name] = {
      attrs: describeAttributes(spec.attrs),
      excludes: spec.excludes ?? null,
      group: spec.group ?? null,
    }
  }
  return { marks, nodes, topNode: schema.topNodeType.name }
}

/**
 * The canonical description of the editor's document schemas: for each
 * variant, every node and mark by name with its sorted attributes and
 * defaults, and a node's content, group, allowed marks, inline and atom.
 * Keys are sorted, so the order extensions are listed in does not matter.
 */
export function editorSchemaDescription(): string {
  const variants: Record<string, unknown> = {}
  for (const [name, options] of Object.entries(SCHEMA_VARIANTS)) {
    variants[name] = describeSchema(getSchema(editorSchemaExtensions(options)))
  }
  return canonicalJSON(variants)
}

/** SHA-256, in hex, of `editorSchemaDescription()`. */
export async function editorSchemaFingerprint(): Promise<string> {
  const bytes = new TextEncoder().encode(editorSchemaDescription())
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}
