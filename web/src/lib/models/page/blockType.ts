/**
 * Every kind of page block. The stored block type (`PageSectionEntry['type']`)
 * is the string value of one of these members, so this enum is the one list
 * of block kinds: code and tests that must handle every kind iterate
 * `BLOCK_TYPES` or key a `Record<BlockType, …>`, and a new member fails to
 * compile until each of them handles it.
 */
export enum BlockType {
  Text = 'text',
  Heading = 'heading',
  Checklist = 'checklist',
  View = 'view',
  Table = 'table',
  Canvas = 'canvas',
  Image = 'image',
  Link = 'link',
  Poll = 'poll',
  Map = 'map',
  File = 'file',
  Math = 'math',
  Embed = 'embed',
  Comments = 'comments',
}

/** Every block type, in declaration order. */
export const BLOCK_TYPES: readonly BlockType[] = Object.values(BlockType)

/**
 * Whether a view block may show a block of each kind (DR-0037, DR-0099,
 * FR-SECTION-078, FR-IMAGE-014, FR-LINK-015). Every member of `BlockType`
 * must answer here so adding a new block kind decides up front whether views
 * can show it, and `PageSections.arrowKeys.browser.test.ts` walks it if so.
 */
const VIEWABLE: Readonly<Record<BlockType, boolean>> = {
  [BlockType.Text]: true,
  [BlockType.Heading]: true,
  [BlockType.Checklist]: true,
  [BlockType.View]: false,
  [BlockType.Table]: true,
  [BlockType.Canvas]: true,
  [BlockType.Image]: false,
  [BlockType.Link]: false,
  [BlockType.Poll]: false,
  [BlockType.Map]: false,
  [BlockType.File]: false,
  [BlockType.Math]: false,
  [BlockType.Embed]: false,
  [BlockType.Comments]: false,
}

/** Every kind of block a view can show, in declaration order. */
export const VIEWABLE_BLOCK_TYPES: readonly BlockType[] = BLOCK_TYPES.filter(
  (kind) => VIEWABLE[kind],
)

/** Whether a view block may show a block of `kind`. */
export function isViewable(kind: string): boolean {
  return VIEWABLE[kind as BlockType] === true
}
