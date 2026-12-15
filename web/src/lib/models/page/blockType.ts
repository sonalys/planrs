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
  Recurring = 'recurring',
}

export const BLOCK_TYPES: readonly BlockType[] = Object.values(BlockType)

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
  [BlockType.Recurring]: false,
}

export const VIEWABLE_BLOCK_TYPES: readonly BlockType[] = BLOCK_TYPES.filter(
  (kind) => VIEWABLE[kind],
)

export function isViewable(kind: string): boolean {
  return VIEWABLE[kind as BlockType] === true
}
