import type { createExpressionEditor } from './expressionEditor'

/**
 * Loads the expression field's editor, with every Tiptap import of it
 * (DR-0069). A module of its own, so the field can say a load that failed
 * and try again, and a test can make one fail.
 */
export function loadExpressionEditor(): Promise<{
  createExpressionEditor: typeof createExpressionEditor
}> {
  return import('./expressionEditor')
}
