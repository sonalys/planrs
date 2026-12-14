import type { createExpressionEditor } from './expressionEditor'

export function loadExpressionEditor(): Promise<{
  createExpressionEditor: typeof createExpressionEditor
}> {
  return import('./expressionEditor')
}
