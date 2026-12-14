import type { createExpressionDocumentEditor } from './expressionDocumentEditor'

export function loadExpressionDocumentEditor(): Promise<{
  createExpressionDocumentEditor: typeof createExpressionDocumentEditor
}> {
  return import('./expressionDocumentEditor')
}
