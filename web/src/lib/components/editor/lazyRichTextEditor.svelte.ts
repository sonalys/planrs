import type RichTextEditor from './RichTextEditor.svelte'

type RichTextEditorComponent = typeof RichTextEditor

let component = $state.raw<RichTextEditorComponent | null>(null)
let loading: Promise<RichTextEditorComponent> | null = null

export function loadRichTextEditor(): Promise<RichTextEditorComponent> {
  if (component !== null) return Promise.resolve(component)
  loading ??= import('./RichTextEditor.svelte').then((module) => {
    component = module.default
    return module.default
  })
  return loading
}

export function loadedRichTextEditor(): RichTextEditorComponent | null {
  if (component === null && loading === null) {
    void loadRichTextEditor()
  }
  return component
}
