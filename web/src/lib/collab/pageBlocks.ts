import type * as Y from 'yjs'

/**
 * The page's block list in the page document (DR-0014, DR-0026).
 *
 * `page_blocks` is an array of JSON strings, one per block, in page order. It
 * lives in the same CRDT document as the page text. Writing it through the
 * same replica the editor is bound to lets one transaction change the text and
 * the block list together.
 *
 * These helpers mirror the Rust document API (`insert_page_block`,
 * `remove_page_block`, `set_page_block`, `set_page_blocks` in `src/crdt.rs`).
 */
const PAGE_BLOCKS_ROOT = 'page_blocks'

/** Origin of a structural write the app makes to the page document. */
export const PAGE_STRUCTURE_ORIGIN = 'planrs-page-structure'

/** Origin under which an update made by another replica is applied. */
export const REMOTE_ORIGIN = 'remote'

export function pageBlocksOf(doc: Y.Doc): Y.Array<string> {
  return doc.getArray<string>(PAGE_BLOCKS_ROOT)
}

function encoded(block: object): string {
  return JSON.stringify(block)
}

/** Insert a block at `index`, or at the end when the index is beyond it. */
export function insertPageBlock(
  blocks: Y.Array<string>,
  index: number,
  block: object,
): void {
  blocks.insert(Math.max(0, Math.min(index, blocks.length)), [encoded(block)])
}

function checkIndex(blocks: Y.Array<string>, index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= blocks.length) {
    throw new Error(`page block index ${index} is out of range`)
  }
}

export function removePageBlock(blocks: Y.Array<string>, index: number): void {
  checkIndex(blocks, index)
  blocks.delete(index, 1)
}

/** Replace the block at `index`; the position is the block's identity. */
export function setPageBlock(
  blocks: Y.Array<string>,
  index: number,
  block: object,
): void {
  checkIndex(blocks, index)
  blocks.delete(index, 1)
  blocks.insert(index, [encoded(block)])
}

/** Replace the whole list. */
export function setPageBlocks(
  blocks: Y.Array<string>,
  next: readonly object[],
): void {
  if (blocks.length > 0) blocks.delete(0, blocks.length)
  blocks.insert(0, next.map(encoded))
}
