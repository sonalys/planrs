import type { Snippet } from 'svelte'

/** Which part of a section's page chrome a NodeView host renders. */
export type PageSectionHostRole =
  | 'widget'
  | 'dropzone'
  | 'draft'
  | 'rail'
  | 'caret'

/**
 * Stable bridge between the page root editor and the page component.
 *
 * The editor mounts `PageSectionHost` inside its NodeViews. Every field is a
 * getter or snippet over the page's own state, so a mounted host always reads
 * the current section, index, and handlers instead of a snapshot taken at mount
 * time. Opaque sections keep their content and controls in `PageSections`; the
 * page document only stores their identity and order.
 */
export interface PageSectionHostContext {
  /** Renders the opaque block for a section id. */
  widget: Snippet<[string]>
  /** Renders the drop slot before the section at the given page index. */
  dropzone: Snippet<[number]>
  /** Renders the drag rail for a section id. */
  rail: Snippet<[string]>
  /** Renders the trailing block caret for a section id. */
  caret: Snippet<[string]>
  /** Renders the new-section draft when it follows this section id. */
  draft: Snippet<[string]>
  /** Page index of a section id, or -1 when it is not on the page. */
  indexOf: (id: string) => number
}
