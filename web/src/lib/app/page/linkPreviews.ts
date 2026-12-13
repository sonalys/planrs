import { SvelteSet } from 'svelte/reactivity'
import { requestLinkPreview } from '@/lib/api/client'
import type { DocumentId } from '@/lib/models/ids'
import {
  type LinkPreview,
  linkImageBlob,
  parseLinkValue,
} from '@/lib/models/page/link'
import { propertyEntry, urlPropertyLink } from '@/lib/models/page/properties'
import { workspace } from '@/lib/app/core/connection.svelte'

/**
 * Asking for link previews (DR-0047). The member who adds a link asks the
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
 * The loading key of the `url` value stored at `path` (a property name or a
 * table cell's property path) of `document`, while its preview is asked for
 * (FR-PROP-068).
 */
export function linkPreviewKey(document: DocumentId, path: string): string {
  return `${document}\n${path}`
}

/**
 * The `href` to ask a preview for once `next` is saved over `previous`: that
 * of a `url` value whose `href` is new, or `null` when there is none to ask
 * for. An unchanged `href` keeps its preview (FR-PROP-068), and a link that
 * comes with one, as a pasted link does (FR-PROP-070), keeps it.
 */
export function newLinkHref(previous: unknown, next: unknown): string | null {
  const link = urlPropertyLink(next)
  if (!link || link.preview) return null
  return urlPropertyLink(previous)?.href === link.href ? null : link.href
}

/**
 * Change the value stored at one place: `apply` is given the value stored
 * there now and answers the value to store, or `undefined` to leave it.
 */
export type StoredValueUpdate = (
  apply: (current: unknown) => unknown,
) => void | Promise<void>

/**
 * Ask for the preview of the link `href` just saved in `document`, and store
 * it in the value only while that value is still a `url` value with this
 * `href` (FR-PROP-068). `key` names the place that shows the loading state.
 * Resolves to whether the preview was stored; a link without a preview,
 * offline or after a failed request, stays as it is and nothing is reported.
 */
export async function storeLinkPreview(
  href: string,
  document: DocumentId,
  key: string,
  update: StoredValueUpdate,
): Promise<boolean> {
  // The place shows its loading state until the preview is stored, not only
  // while it is fetched, so it never falls back to the bare link in between.
  hold(key)
  try {
    const preview = await fetchLinkPreview(href, document)
    if (!preview) return false
    let stored = false
    await update((current) => {
      const link = urlPropertyLink(current)
      if (!link || link.href !== href) return undefined
      stored = true
      return { type: 'url', value: { ...link, preview } }
    })
    return stored
  } catch {
    return false
  } finally {
    release(key)
  }
}

/** How many saves of each place are waiting for a preview. */
const holds = new Map<string, number>()

function hold(key: string): void {
  holds.set(key, (holds.get(key) ?? 0) + 1)
  pending.add(key)
}

function release(key: string): void {
  const count = (holds.get(key) ?? 1) - 1
  if (count > 0) {
    holds.set(key, count)
    return
  }
  holds.delete(key)
  pending.delete(key)
}

/**
 * Let the readers of `document` read the thumbnails `blobs` of links copied
 * into it (FR-LINK-032, FR-PROP-070, FR-REL-047). Routes through
 * `WorkspaceClient` so offline copies queue and replay automatically.
 */
export async function shareLinkImagesWith(
  blobs: Iterable<DocumentId>,
  document: DocumentId,
): Promise<boolean> {
  const unique = [...new Set(blobs)]
  if (unique.length === 0) return true
  const results = await Promise.allSettled(
    unique.map((blob) => workspace.addBlobReference(blob, document)),
  )
  return results.every((result) => result.status === 'fulfilled')
}

/**
 * The thumbnails of the links a document's properties hold: `url` values and
 * the items of `url` lists (FR-PROP-071).
 */
export function propertyLinkImages(
  properties: Record<string, unknown>,
): DocumentId[] {
  const blobs: DocumentId[] = []
  for (const value of Object.values(properties)) {
    const entry = propertyEntry(value)
    const links =
      entry.type === 'url'
        ? [entry.value]
        : entry.type === 'list' &&
            entry.itemType === 'url' &&
            Array.isArray(entry.value)
          ? entry.value
          : []
    for (const link of links) {
      const blob = linkImageBlob(parseLinkValue(link))
      if (blob) blobs.push(blob)
    }
  }
  return blobs
}
