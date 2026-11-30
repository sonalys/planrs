import type RichTextEditor from './RichTextEditor.svelte'

type RichTextEditorComponent = typeof RichTextEditor

let component = $state.raw<RichTextEditorComponent | null>(null)
let loading: Promise<void> | null = null

/**
 * The rich text editor component once its chunk has loaded, or `null` until
 * then.
 *
 * Checklist rows used to `{#await import(...)}` the editor one by one. Every
 * such block keeps its own pending render, so a row added while another was
 * still settling could be left unrendered and unfocused. Sharing one loaded
 * component lets every row after the first render in the same pass as its list.
 */
export function loadedRichTextEditor(): RichTextEditorComponent | null {
  if (component === null && loading === null) {
    loading = import('./RichTextEditor.svelte').then((module) => {
      component = module.default
    })
  }
  return component
}
