import type { Snippet } from 'svelte'

export type PageSectionHostRole = 'widget' | 'dropzone' | 'draft' | 'caret'

export interface PageSectionHostContext {
  widget: Snippet<[string]>

  dropzone: Snippet<[number]>

  caret: Snippet<[string]>

  draft: Snippet<[string]>

  indexOf: (id: string) => number
}
