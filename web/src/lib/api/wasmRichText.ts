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

export type RichTextNode =
  | {
      element: string
      attrs?: Record<string, unknown>
      children?: RichTextNode[]
    }
  | { text: { insert: string; attributes?: Record<string, unknown> }[] }

export type RichTextLimits = 'root' | 'body' | 'label'

export type RichTextScope = 'value' | 'body' | 'labels'

type RichTextTreeError = { error: 'malformed' | 'tooDeep' }

type RichTextPmNode = {
  type: string
  attrs?: Record<string, unknown>
  content?: RichTextPmNode[]
  text?: string
  marks?: { type: string; attrs?: Record<string, unknown> }[]
}

type RichTextAttribute = {
  type: string
  default: unknown
  required: boolean
  alwaysStored: boolean
  [constraint: string]: unknown
}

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

export function serializeRichText(
  tree: string,
): { xml: string } | RichTextTreeError {
  return JSON.parse(richTextSerialize(tree)) as
    | { xml: string }
    | RichTextTreeError
}

export function conformRichText(
  tree: string,
): { tree: RichTextNode[] } | RichTextTreeError {
  return JSON.parse(richTextConform(tree)) as
    | { tree: RichTextNode[] }
    | RichTextTreeError
}

export function isCanonicalV1(tree: string, scope: RichTextScope): boolean {
  return richTextIsCanonicalV1(tree, scope)
}

export function richTextPlain(
  tree: string,
): { text: string } | RichTextTreeError {
  return JSON.parse(wasmRichTextPlain(tree)) as
    | { text: string }
    | RichTextTreeError
}

export function richTextToPm(
  tree: string,
): { doc: RichTextPmNode } | RichTextTreeError {
  return JSON.parse(richTextToPmJson(tree)) as
    | { doc: RichTextPmNode }
    | RichTextTreeError
}

export function richTextFromPm(
  json: string,
  limits: RichTextLimits,
): { tree: RichTextNode[] } | { error: 'malformed' | 'tooDeep' | 'tooLarge' } {
  return JSON.parse(richTextFromPmJson(json, limits)) as
    | { tree: RichTextNode[] }
    | { error: 'malformed' | 'tooDeep' | 'tooLarge' }
}

export function richTextNames(): RichTextNames {
  return JSON.parse(wasmRichTextNames()) as RichTextNames
}
