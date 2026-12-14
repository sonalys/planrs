import { getSchema } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import {
  type EditorSchemaOptions,
  editorSchemaExtensions,
} from './editorSchema'

const SCHEMA_VARIANTS: Record<string, EditorSchemaOptions> = {
  page: { flow: true, heading: true, sectionWidgets: true },
  sectionContent: { flow: false, heading: true },
  text: { flow: false, heading: false },
}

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

function describeAttributes(attrs: AttributeSpecs): Record<string, unknown> {
  const described: Record<string, unknown> = {}
  for (const [name, spec] of Object.entries(attrs ?? {})) {
    described[name] =
      spec && 'default' in spec
        ? { default: spec.default ?? null }
        : { required: true }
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

export function editorSchemaDescription(): string {
  const variants: Record<string, unknown> = {}
  for (const [name, options] of Object.entries(SCHEMA_VARIANTS)) {
    variants[name] = describeSchema(getSchema(editorSchemaExtensions(options)))
  }
  return canonicalJSON(variants)
}

export async function editorSchemaFingerprint(): Promise<string> {
  const bytes = new TextEncoder().encode(editorSchemaDescription())
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}
