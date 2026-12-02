import { SvelteSet } from 'svelte/reactivity'
import { addBlobReference, requestLinkPreview } from '@/lib/api/client'
import type { DocumentId } from '@/lib/models/ids'
import type { LinkPreview } from '@/lib/models/link'

/**
 * Asking for link previews (DR-0045). The member who adds a link asks the
 * server once and stores the answer in the document; readers never ask.
 */

/** Requests in flight, so one link added twice at once is fetched once. */
const inFlight = new Map<string, Promise<LinkPreview | null>>()

/**
 * The places waiting for a preview, by a key their owner chooses (a block id,
 * or a document and property path), so they can show a loading state
 * (FR-LINK-005).
 */
const pending = new SvelteSet<string>()

/** Whether the place `key` is waiting for its preview. */
export function linkPreviewPending(key: string): boolean {
  return pending.has(key)
}

function requestKey(href: string, document: DocumentId): string {
  return `${document}\n${href}`
}

/**
 * The preview of `href` for a link added to `document`, or `null` when there
 * is none: offline, previews turned off, a link the server will not fetch, or
 * a page without one (FR-LINK-004, FR-PROP-068). `key` names the place that
 * shows the loading state while the request runs.
 */
export async function fetchLinkPreview(
  href: string,
  document: DocumentId,
  key?: string,
): Promise<LinkPreview | null> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return null
  }
  const id = requestKey(href, document)
  let request = inFlight.get(id)
  if (!request) {
    request = requestLinkPreview(href, { document }).finally(() => {
      inFlight.delete(id)
    })
    inFlight.set(id, request)
  }
  if (key !== undefined) pending.add(key)
  try {
    return await request
  } finally {
    if (key !== undefined) pending.delete(key)
  }
}

/**
 * Let the readers of `document` read the thumbnails `blobs` of links copied
 * into it (FR-LINK-032, FR-PROP-070). Best effort: resolves to false when a
 * reference could not be added; the links stay either way.
 */
export async function shareLinkImagesWith(
  blobs: Iterable<DocumentId>,
  document: DocumentId,
): Promise<boolean> {
  const unique = [...new Set(blobs)]
  if (unique.length === 0) return true
  const results = await Promise.allSettled(
    unique.map((blob) => addBlobReference(blob, document)),
  )
  return results.every((result) => result.status === 'fulfilled')
}
