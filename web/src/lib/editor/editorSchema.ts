import { dropCursor } from '@tiptap/pm/dropcursor'
import type { Schema } from '@tiptap/pm/model'
import type { Plugin } from '@tiptap/pm/state'
import { createFormatWriteCheckPlugin } from './formatWriteCheck'
import {
  createAutolinkPlugin,
  createCodeBlockPastePlugin,
  createFormatInputRulesPlugin,
  createLinkPastePlugin,
  createOrderedListPastePlugin,
} from './pmInputRules'
import { createEditorKeymapPlugins } from './pmKeymap'
import {
  cachedEditorSchema,
  createEditorSchema,
  type EditorSchemaOptions,
  generateJsonFromHtml,
  parseHtmlWithSchema,
} from './pmSchema'
import { SECTION_NODE } from './storedNames'
import { createFlowSectionGuardPlugin } from './virtualSectionNodes'

export interface EditorPluginOptions {
  writable?: boolean
  undoRedo?: boolean
  inputRules?: boolean
  pasteRules?: boolean
  autolink?: boolean
  linkOnPaste?: boolean
  dropCursor?: boolean
  listKeymap?: boolean
  flowSectionGuard?: boolean
  hasSectionHostContext?: boolean
}

export function createEditorPlugins(
  schema: Schema,
  options: EditorPluginOptions = {},
): Plugin[] {
  const writable = options.writable ?? true
  const plugins: Plugin[] = [createFormatWriteCheckPlugin()]
  if (schema.nodes[SECTION_NODE] && options.flowSectionGuard !== false) {
    plugins.push(
      createFlowSectionGuardPlugin(Boolean(options.hasSectionHostContext)),
    )
  }
  if (writable && options.inputRules !== false) {
    plugins.push(createFormatInputRulesPlugin(schema))
  }
  if (writable && options.pasteRules !== false) {
    plugins.push(createOrderedListPastePlugin())
    plugins.push(createCodeBlockPastePlugin())
    if (options.linkOnPaste !== false) {
      plugins.push(createLinkPastePlugin())
    }
  }
  if (writable && options.autolink !== false) {
    plugins.push(createAutolinkPlugin())
  }
  if (writable && options.dropCursor !== false) {
    plugins.push(dropCursor())
  }
  plugins.push(
    ...createEditorKeymapPlugins(schema, {
      undoRedo: options.undoRedo ?? writable,
      listKeymap: options.listKeymap ?? writable,
    }),
  )
  return plugins
}

export {
  cachedEditorSchema,
  createEditorSchema,
  type EditorSchemaOptions,
  generateJsonFromHtml,
  parseHtmlWithSchema,
}
