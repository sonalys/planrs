import type { PmEditor as Editor } from '@/lib/editor/pmEditor'
import { screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { vi } from 'vitest'

export type LoadedExpressionField = HTMLElement & { editor: Editor }

export async function loadedExpressionField(
  name: string,
): Promise<LoadedExpressionField> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const field = screen.getByRole('textbox', { name }) as HTMLElement & {
      editor?: Editor
    }
    if (field.editor) return field as LoadedExpressionField
    await vi.dynamicImportSettled()
    await tick()
  }
  throw new Error(`the expression field “${name}” has no editor`)
}

export async function writeExpression(
  field: LoadedExpressionField,
  text: string,
): Promise<void> {
  const { state, view } = field.editor
  view.dispatch(state.tr.insertText(text, 1, state.doc.content.size - 1))
  await tick()
}

export function expressionFieldText(name: string): string {
  return screen.getByRole('textbox', { name }).textContent ?? ''
}
