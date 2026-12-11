import {
  CANVAS_BLOCK_PROPERTY,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import { linkImageBlob, parseLinkValue } from '@/lib/models/page/link'
import { propertyEntry } from '@/lib/models/page/properties'
import { tableInsideCellValues } from '@/lib/models/page/tableView'
import type { Snapshot } from '@/lib/models/types'

function collectUrlBlobs(value: unknown, out: Set<DocumentId>): void {
  const entry = propertyEntry(value)
  if (entry.type === 'url') {
    const blob = linkImageBlob(parseLinkValue(entry.value))
    if (blob) out.add(blob)
    return
  }
  if (
    entry.type === 'list' &&
    entry.itemType === 'url' &&
    Array.isArray(entry.value)
  ) {
    for (const item of entry.value) {
      const blob = linkImageBlob(parseLinkValue(item))
      if (blob) out.add(blob)
    }
    return
  }
  if (
    entry.type === 'dict' &&
    entry.itemType === 'url' &&
    entry.value &&
    typeof entry.value === 'object' &&
    !Array.isArray(entry.value)
  ) {
    for (const item of Object.values(entry.value as Record<string, unknown>)) {
      const blob = linkImageBlob(parseLinkValue(item))
      if (blob) out.add(blob)
    }
  }
}

/**
 * FR-IMAGE-063, FR-FILE-015: every unique valid blob document id referenced by
 * a document snapshot — image blocks, file blocks, link block thumbnails, URL
 * properties (single, list, or dict), table inside URL cells, and canvas image
 * or link objects.
 */
export function snapshotBlobIds(snapshot: Snapshot): DocumentId[] {
  const blobs = new Set<DocumentId>()

  for (const block of snapshot.blocks ?? []) {
    if (block.type === 'image') {
      const id = tryDocumentId(block.image?.blob)
      if (id) blobs.add(id)
    } else if (block.type === 'file') {
      const id = tryDocumentId(block.file?.blob)
      if (id) blobs.add(id)
    } else if (block.type === 'link') {
      const id = tryDocumentId(linkImageBlob(block.link))
      if (id) blobs.add(id)
    }
  }

  for (const value of Object.values(snapshot.properties ?? {})) {
    collectUrlBlobs(value, blobs)
  }

  for (const blocks of Object.values(snapshot.inside ?? {})) {
    for (const block of blocks) {
      const canvasBlock = readCanvasBlock(block[CANVAS_BLOCK_PROPERTY])
      if (canvasBlock?.type === 'image') {
        const id = tryDocumentId(canvasBlock.image.blob)
        if (id) blobs.add(id)
      } else if (canvasBlock?.type === 'link') {
        const id = tryDocumentId(linkImageBlob(canvasBlock.link))
        if (id) blobs.add(id)
      }
    }
  }

  for (const value of Object.values(tableInsideCellValues(snapshot.inside))) {
    collectUrlBlobs(value, blobs)
  }

  return [...blobs]
}
