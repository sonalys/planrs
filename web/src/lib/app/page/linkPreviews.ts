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

const inFlight = new Map<string, Promise<LinkPreview | null>>()

const pending = new SvelteSet<string>()

export function linkPreviewPending(key: string): boolean {
  return pending.has(key)
}

function requestKey(href: string, document: DocumentId): string {
  return `${document}\n${href}`
}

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

export function linkPreviewKey(document: DocumentId, path: string): string {
  return `${document}\n${path}`
}

export function newLinkHref(previous: unknown, next: unknown): string | null {
  const link = urlPropertyLink(next)
  if (!link || link.preview) return null
  return urlPropertyLink(previous)?.href === link.href ? null : link.href
}

export type StoredValueUpdate = (
  apply: (current: unknown) => unknown,
) => void | Promise<void>

export async function storeLinkPreview(
  href: string,
  document: DocumentId,
  key: string,
  update: StoredValueUpdate,
): Promise<boolean> {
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
