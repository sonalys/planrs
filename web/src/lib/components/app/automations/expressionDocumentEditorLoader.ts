import type { createExpressionDocumentEditor } from './expressionDocumentEditor'

/**
 * Loads the expression field's editor on documents, with every Tiptap
 * import of it (DR-0074 decision 7). A module of its own, so the page's
 * first load does not carry Tiptap, and a test can make one load fail.
 */
export function loadExpressionDocumentEditor(): Promise<{
  createExpressionDocumentEditor: typeof createExpressionDocumentEditor
}> {
  return import('./expressionDocumentEditor')
}
