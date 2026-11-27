/** Wraps arrow-key movement inside a folder's document list. */
export function nextFolderDocumentIndex(
  index: number,
  count: number,
  direction: -1 | 1,
): number {
  if (count <= 0) return -1
  return (index + direction + count) % count
}
