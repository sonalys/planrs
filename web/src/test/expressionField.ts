import type { Editor } from '@tiptap/core'
import { screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { vi } from 'vitest'

/*
 * The automation editor's expression field is a Tiptap editor loaded when
 * it mounts (DR-0069); until then it is a static line. These helpers wait
 * for the editor and write in it as typing does, one transaction.
 */

export type LoadedExpressionField = HTMLElement & { editor: Editor }

/** The expression field named `name`, once its editor is loaded. */
export async function loadedExpressionField(name: string): Promise<LoadedExpressionField> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const field = screen.getByRole('textbox', { name }) as HTMLElement & { editor?: Editor }
    if (field.editor) return field as LoadedExpressionField
    await vi.dynamicImportSettled()
    await tick()
  }
  throw new Error(`the expression field “${name}” has no editor`)
}

/** Writes `text` over the whole field, as typing it does, with the caret after it. */
export async function writeExpression(field: LoadedExpressionField, text: string): Promise<void> {
  const { state, view } = field.editor
  view.dispatch(state.tr.insertText(text, 1, state.doc.content.size - 1))
  await tick()
}

/** The text the field shows: a mention as its name. */
export function expressionFieldText(name: string): string {
  return screen.getByRole('textbox', { name }).textContent ?? ''
}
