const shown = new Map<string, Blob>()

export function rememberShownImage(blob: string, bytes: Blob): () => void {
  shown.set(blob, bytes)
  return () => {
    if (shown.get(blob) === bytes) shown.delete(blob)
  }
}

export function shownImage(blob: string): Blob | undefined {
  return shown.get(blob)
}
