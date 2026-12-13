import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import type { LinkPreview } from '@/lib/models/page/link'

/*
 * Requirements: a `url` value saved with a new `href` is stored without a
 * preview at once; its preview is asked for with the document holding it and
 * stored only while the value still has that `href`. Offline, or when the
 * server has no preview, the value stays as it is and nothing is reported
 * (FR-PROP-068, FR-LINK-004). A link pasted with a preview image lets the
 * readers of the document it lands in read that image (FR-PROP-070).
 */

const client = vi.hoisted(() => ({
  requestLinkPreview: vi.fn(),
  addBlobReference: vi.fn(),
}))

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  requestLinkPreview: client.requestLinkPreview,
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  workspace: {
    addBlobReference: client.addBlobReference,
  },
}))

const {
  linkPreviewKey,
  linkPreviewPending,
  newLinkHref,
  propertyLinkImages,
  shareLinkImagesWith,
  storeLinkPreview,
} = await import('./linkPreviews')

const HREF = 'https://example.com/'
const PREVIEW: LinkPreview = { title: 'Example Domain', site: 'Example' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** One stored value and the update that `storeLinkPreview` writes through. */
function storedValue(initial: unknown) {
  const place = { value: initial, writes: 0 }
  const update = (apply: (current: unknown) => unknown): void => {
    const next = apply(place.value)
    if (next === undefined) return
    place.value = next
    place.writes += 1
  }
  return { place, update }
}

describe('storeLinkPreview', () => {
  let document: DocumentId
  let key: string

  beforeEach(() => {
    document = newDocumentId()
    key = linkPreviewKey(document, 'Docs')
    client.requestLinkPreview.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // FR-PROP-068
  it('asks with the document holding the link and stores the answer', async () => {
    client.requestLinkPreview.mockResolvedValue(PREVIEW)
    const { place, update } = storedValue({
      type: 'url',
      value: { href: HREF, display: 'preview' },
    })

    await expect(storeLinkPreview(HREF, document, key, update)).resolves.toBe(
      true,
    )

    expect(client.requestLinkPreview).toHaveBeenCalledWith(HREF, { document })
    expect(place.value).toEqual({
      type: 'url',
      value: { href: HREF, display: 'preview', preview: PREVIEW },
    })
  })

  // FR-PROP-068
  it('stores nothing once the value has another href', async () => {
    const answer = deferred<LinkPreview | null>()
    client.requestLinkPreview.mockReturnValue(answer.promise)
    const { place, update } = storedValue({ type: 'url', value: { href: HREF } })

    const stored = storeLinkPreview(HREF, document, key, update)
    place.value = { type: 'url', value: { href: 'https://other.test/' } }
    answer.resolve(PREVIEW)

    await expect(stored).resolves.toBe(false)
    expect(place.writes).toBe(0)
    expect(place.value).toEqual({
      type: 'url',
      value: { href: 'https://other.test/' },
    })
  })

  // FR-PROP-068
  it('stores nothing once the value is no longer a link', async () => {
    client.requestLinkPreview.mockResolvedValue(PREVIEW)
    for (const current of [
      { type: 'url', value: null },
      { type: 'string', value: HREF },
      undefined,
    ]) {
      const { place, update } = storedValue(current)
      await expect(storeLinkPreview(HREF, document, key, update)).resolves.toBe(
        false,
      )
      expect(place.writes).toBe(0)
    }
  })

  // FR-PROP-068, FR-LINK-004
  it('keeps the link without a preview when the server has none', async () => {
    client.requestLinkPreview.mockResolvedValue(null)
    const { place, update } = storedValue({ type: 'url', value: { href: HREF } })

    await expect(storeLinkPreview(HREF, document, key, update)).resolves.toBe(
      false,
    )
    expect(place.writes).toBe(0)
    expect(linkPreviewPending(key)).toBe(false)
  })

  // FR-PROP-068, FR-LINK-004
  it('does not ask while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const { place, update } = storedValue({ type: 'url', value: { href: HREF } })

    await expect(storeLinkPreview(HREF, document, key, update)).resolves.toBe(
      false,
    )
    expect(client.requestLinkPreview).not.toHaveBeenCalled()
    expect(place.writes).toBe(0)
  })

  // FR-PROP-068: a failed write is not reported either.
  it('reports nothing when the value cannot be written', async () => {
    client.requestLinkPreview.mockResolvedValue(PREVIEW)
    const update = vi.fn(async () => {
      throw new Error('offline')
    })

    await expect(storeLinkPreview(HREF, document, key, update)).resolves.toBe(
      false,
    )
    expect(linkPreviewPending(key)).toBe(false)
  })

  // FR-PROP-068
  it('shows the place as loading until the preview is stored', async () => {
    const answer = deferred<LinkPreview | null>()
    client.requestLinkPreview.mockReturnValue(answer.promise)
    const write = deferred<void>()
    const { place, update } = storedValue({ type: 'url', value: { href: HREF } })
    let pendingWhileWriting: boolean | null = null

    const stored = storeLinkPreview(HREF, document, key, async (apply) => {
      pendingWhileWriting = linkPreviewPending(key)
      await write.promise
      update(apply)
    })
    expect(linkPreviewPending(key)).toBe(true)
    expect(linkPreviewPending(linkPreviewKey(document, 'Other'))).toBe(false)

    answer.resolve(PREVIEW)
    await vi.waitFor(() => expect(pendingWhileWriting).toBe(true))
    write.resolve()
    await expect(stored).resolves.toBe(true)
    expect(place.writes).toBe(1)
    expect(linkPreviewPending(key)).toBe(false)
  })

  // FR-PROP-068
  it('keeps the place loading while a later save still waits', async () => {
    const first = deferred<LinkPreview | null>()
    const second = deferred<LinkPreview | null>()
    client.requestLinkPreview
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const { update } = storedValue({
      type: 'url',
      value: { href: 'https://other.test/' },
    })

    const earlier = storeLinkPreview(HREF, document, key, update)
    const later = storeLinkPreview('https://other.test/', document, key, update)
    first.resolve(null)
    await earlier
    expect(linkPreviewPending(key)).toBe(true)

    second.resolve(PREVIEW)
    await expect(later).resolves.toBe(true)
    expect(linkPreviewPending(key)).toBe(false)
  })
})

describe('newLinkHref', () => {
  const link = { type: 'url', value: { href: HREF } }

  // FR-PROP-068
  it('asks for a link whose href is new', () => {
    expect(newLinkHref(undefined, link)).toBe(HREF)
    expect(newLinkHref({ type: 'url', value: null }, link)).toBe(HREF)
    expect(
      newLinkHref({ type: 'url', value: { href: 'https://other.test/' } }, link),
    ).toBe(HREF)
    expect(newLinkHref({ type: 'string', value: HREF }, link)).toBe(HREF)
  })

  // FR-PROP-068
  it('does not ask again for the same href', () => {
    expect(
      newLinkHref(
        { type: 'url', value: { href: HREF, preview: PREVIEW } },
        { type: 'url', value: { href: HREF, display: 'preview' } },
      ),
    ).toBeNull()
  })

  // FR-PROP-070: a pasted link keeps the preview it came with.
  it('does not ask for a link that comes with a preview', () => {
    expect(
      newLinkHref(undefined, {
        type: 'url',
        value: { href: HREF, preview: PREVIEW },
      }),
    ).toBeNull()
  })

  // FR-PROP-064
  it('does not ask for anything that is not a link', () => {
    expect(newLinkHref(undefined, { type: 'url', value: null })).toBeNull()
    expect(newLinkHref(undefined, { type: 'string', value: HREF })).toBeNull()
    expect(newLinkHref(undefined, { type: 'url', value: HREF })).toBeNull()
  })
})

describe('shareLinkImagesWith', () => {
  beforeEach(() => {
    client.addBlobReference.mockReset()
  })

  // FR-PROP-070
  it('adds the document as a referrer of each image once', async () => {
    client.addBlobReference.mockResolvedValue(undefined)
    const document = newDocumentId()
    const first = newDocumentId()
    const second = newDocumentId()

    await expect(
      shareLinkImagesWith([first, second, first], document),
    ).resolves.toBe(true)

    expect(client.addBlobReference).toHaveBeenCalledTimes(2)
    expect(client.addBlobReference).toHaveBeenCalledWith(first, document)
    expect(client.addBlobReference).toHaveBeenCalledWith(second, document)
  })

  // FR-PROP-070
  it('reports a reference that could not be added', async () => {
    client.addBlobReference
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('forbidden'))

    await expect(
      shareLinkImagesWith([newDocumentId(), newDocumentId()], newDocumentId()),
    ).resolves.toBe(false)
  })

  // FR-PROP-070
  it('asks for nothing without images', async () => {
    await expect(shareLinkImagesWith([], newDocumentId())).resolves.toBe(true)
    expect(client.addBlobReference).not.toHaveBeenCalled()
  })
})

describe('propertyLinkImages', () => {
  // FR-PROP-071
  it('lists the thumbnails of url values and url list items', () => {
    const value = newDocumentId()
    const item = newDocumentId()
    const preview = (blob: DocumentId) => ({
      href: HREF,
      preview: { title: 'Example', image: { blob } },
    })

    expect(
      propertyLinkImages({
        title: 'Page',
        link: { type: 'url', value: preview(value) },
        plain: { type: 'url', value: { href: HREF } },
        empty: { type: 'url', value: null },
        links: { type: 'list', item_type: 'url', value: [preview(item), null] },
        text: { type: 'string', value: 'https://example.com/' },
        fake: {
          type: 'string',
          value: preview(newDocumentId()),
        },
      }),
    ).toEqual([value, item])
  })
})
