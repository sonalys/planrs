/**
 * The bytes of the images the page shows now, by blob document id, so a copy
 * can put an image on the clipboard while the key press still counts as the
 * member's own, without downloading it again (FR-IMAGE-025, DR-0045).
 *
 * An image block registers what it shows and takes it back when it shows
 * something else or goes away. Several blocks can show the same blob; the
 * last one registered is kept until it leaves.
 */
const shown = new Map<string, Blob>()

/** Remember `bytes` as what the page shows for `blob`; call the returned
 * function when the block stops showing them. */
export function rememberShownImage(blob: string, bytes: Blob): () => void {
  shown.set(blob, bytes)
  return () => {
    if (shown.get(blob) === bytes) shown.delete(blob)
  }
}

/** The bytes the page shows for `blob`, if any block shows it now. */
export function shownImage(blob: string): Blob | undefined {
  return shown.get(blob)
}
