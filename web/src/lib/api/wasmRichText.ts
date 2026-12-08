import {
  richTextConform,
  richTextFromPmJson,
  richTextIsCanonicalV1,
  richTextNames as wasmRichTextNames,
  richTextParse,
  richTextPlain as wasmRichTextPlain,
  richTextSerialize,
  richTextToPmJson,
} from '@/wasm/planrs.js'

/**
 * DR-0068: a rich-text value's tree as stored, as its JSON spells it: an
 * element with its attributes and children, or a Yjs text, its runs each
 * with its marks.
 */
export type RichTextNode =
  | {
      element: string
      attrs?: Record<string, unknown>
      children?: RichTextNode[]
    }
  | { text: { insert: string; attributes?: Record<string, unknown> }[] }

/**
 * DR-0068 (b): what holds a value, and so how deep it may nest: nothing (a
 * root's own tree), a body's `section`, or a label's `doc` (the keys of
 * `names.json`'s `depth`).
 */
export type RichTextLimits = 'root' | 'body' | 'label'

/** DR-0068 (b): where a tree lies: a value, a body root, or a labels root. */
export type RichTextScope = 'value' | 'body' | 'labels'

/** Why a tree's JSON text is not read: not a tree, or nested too deep. */
type RichTextTreeError = { error: 'malformed' | 'tooDeep' }

/** A node of the editor's ProseMirror JSON, with the format's names. */
type RichTextPmNode = {
  type: string
  attrs?: Record<string, unknown>
  content?: RichTextPmNode[]
  text?: string
  marks?: { type: string; attrs?: Record<string, unknown> }[]
}

/** DR-0068 (i): an attribute as `names.json` lists it. */
type RichTextAttribute = {
  type: string
  default: unknown
  required: boolean
  alwaysStored: boolean
  [constraint: string]: unknown
}

/** DR-0068 (i): the vocabulary, as `names.json` freezes it. */
type RichTextNames = {
  elements: Record<
    string,
    {
      kind: string
      holds: string
      attributes: Record<string, RichTextAttribute>
    }
  >
  marks: Record<
    string,
    { keys: Record<string, { type: string; [constraint: string]: unknown }> }
  >
  markOrder: string[]
  excludes: Record<string, string>
  [key: string]: unknown
}

/*
 * DR-0068 (b): the rich-text format, read and written by the core's one
 * implementation (the crate `planrs-richtext`) through WASM; there is no
 * TypeScript parser or serializer. Each wrapper is one call into the core
 * per string, tree, or document, never per node. A tree goes in as its JSON
 * text (`JSON.stringify` of a `RichTextNode[]`), read by the core's bounded
 * reader; what a member hands is answered, never thrown: only a name of no
 * limits or scope throws.
 */

/**
 * What a string a writer hands reads as under `limits`: rich text when it is
 * a `<rich-text v="1">` document, literal text otherwise (its text and the
 * value a writer stores for it), or refused, nothing to be stored, when it
 * is past the size limit or the mark budget.
 */
export function parseRichText(
  input: string,
  limits: RichTextLimits,
):
  | { kind: 'richText'; tree: RichTextNode[] }
  | { kind: 'literal'; text: string; tree: RichTextNode[] }
  | { kind: 'refused' } {
  return JSON.parse(richTextParse(input, limits)) as
    | { kind: 'richText'; tree: RichTextNode[] }
    | { kind: 'literal'; text: string; tree: RichTextNode[] }
    | { kind: 'refused' }
}

/** A tree's XML text form: canonical when the tree is. */
export function serializeRichText(
  tree: string,
): { xml: string } | RichTextTreeError {
  return JSON.parse(richTextSerialize(tree)) as
    | { xml: string }
    | RichTextTreeError
}

/** What a tree reads as in the format, as the core writes it: canonical. */
export function conformRichText(
  tree: string,
): { tree: RichTextNode[] } | RichTextTreeError {
  return JSON.parse(richTextConform(tree)) as
    | { tree: RichTextNode[] }
    | RichTextTreeError
}

/**
 * Whether a tree lying where `scope` says is the format, version 1,
 * exactly; one that is not read, or holds an embed, is not.
 */
export function isCanonicalV1(tree: string, scope: RichTextScope): boolean {
  return richTextIsCanonicalV1(tree, scope)
}

/** A tree's plain text, a line break between blocks and at each `br`. */
export function richTextPlain(
  tree: string,
): { text: string } | RichTextTreeError {
  return JSON.parse(wasmRichTextPlain(tree)) as
    | { text: string }
    | RichTextTreeError
}

/**
 * A tree's ProseMirror JSON: what it reads as, every attribute an element
 * declares present, with the format's names.
 */
export function richTextToPm(
  tree: string,
): { doc: RichTextPmNode } | RichTextTreeError {
  return JSON.parse(richTextToPmJson(tree)) as
    | { doc: RichTextPmNode }
    | RichTextTreeError
}

/**
 * ProseMirror JSON text read as a tree under `limits`, as its XML spelling
 * reads, or why it is not.
 */
export function richTextFromPm(
  json: string,
  limits: RichTextLimits,
): { tree: RichTextNode[] } | { error: 'malformed' | 'tooDeep' | 'tooLarge' } {
  return JSON.parse(richTextFromPmJson(json, limits)) as
    | { tree: RichTextNode[] }
    | { error: 'malformed' | 'tooDeep' | 'tooLarge' }
}

/** DR-0068 (i): the vocabulary, as `names.json` freezes it. */
export function richTextNames(): RichTextNames {
  return JSON.parse(wasmRichTextNames()) as RichTextNames
}
