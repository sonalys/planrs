import type { Snippet } from 'svelte'

export type PageSectionHostRole = 'widget' | 'draft'

export interface PageSectionHostContext {
  widget: Snippet<[string]>

  draft: Snippet<[string]>

  registerDraftHost?: (sectionId: string, container: HTMLElement) => () => void

  disposed?: boolean

  registerHost?: (teardown: () => void) => () => void
}
