/**
 * The section key of a page's authored body. Every live page editor binds to
 * this section; per-run fragments are no longer used. Its Yjs root is
 * `richTextRoot(PAGE_BODY_ROOT)`. It is a stored name, kept with the others
 * in `storedNames.ts` (DR-0068 package 5).
 */
export { PAGE_BODY_ROOT } from '@/lib/editor/storedNames'

/**
 * The name of the Yjs root that holds one section's rich text, such as
 * `text:page-body` or `text:checklist:<id>` (NFR-RELIABILITY-025). The name
 * of every root starts with its kind, which is all the server knows of a
 * root: it refuses an element or text in a root without the `text:` prefix,
 * so every XML fragment the client creates or reads is named through this.
 */
export function richTextRoot(section: string): string {
  return `text:${section}`
}

/**
 * The name of a Yjs root that is a flat map of plain values, such as
 * `map:canvas-objects` (NFR-RELIABILITY-025, DR-0058). An object with an
 * identity is an entry of such a map, keyed by its id; no entry is a shared
 * type. Every `Y.Map` root the client creates or reads is named through
 * this.
 */
export function mapRoot(name: string): string {
  return `map:${name}`
}

/**
 * The name of a Yjs root that is a list of plain values, such as
 * `list:display-order`. Every `Y.Array` root the client creates or reads
 * is named through this.
 */
export function listRoot(name: string): string {
  return `list:${name}`
}
