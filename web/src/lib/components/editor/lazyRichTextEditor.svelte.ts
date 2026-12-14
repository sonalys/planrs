import type RichTextEditor from './RichTextEditor.svelte'

type RichTextEditorComponent = typeof RichTextEditor

let component = $state.raw<RichTextEditorComponent | null>(null)
let loading: Promise<void> | null = null

export function loadedRichTextEditor(): RichTextEditorComponent | null {
  if (component === null && loading === null) {
    loading = import('./RichTextEditor.svelte').then((module) => {
      component = module.default
    })
  }
  return component
}
