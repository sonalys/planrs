import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cacheDocumentInitial,
  queuedBlobCount,
  readDocumentMutations,
  readQueuedBlobKeys,
  removeDocumentMutation,
  removeJson,
  removeQueuedBlob,
  resetUnsyncedDocuments,
} from '@/lib/api/offline'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { WorkspaceClient } from '@/lib/api/workspaceSocket'
import { connectionState } from '@/lib/app/core/connection.svelte'
import { imageUploadState, pasteImageFiles } from '@/lib/app/page/imageUpload.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { applyTextSectionCommand } from '@/lib/app/page/sectionCommands.svelte'
import { readDeviceOwner } from '@/lib/app/core/session.svelte'
import { documentId, newSectionId } from '@/lib/models/ids'
import { SECTION_COMMANDS } from '@/lib/models/page/sectionCommands'
import type { PageSectionEntry } from '@/lib/models/types'
import PageStructureHarness from '@/test/PageStructureHarness.svelte'

/*
 * Requirements: an image pasted while offline gets its block at once, its
 * pending blob document queued before it, and its bytes kept on the device
 * (FR-IMAGE-030); the block shows the image from the device with a label,
 * also after the page is shown again (FR-IMAGE-031, FR-IMAGE-038); when the
 * connection returns, the document goes first and the image is uploaded
 * into it under the same id, after which the label goes and the device's
 * copy is deleted (FR-IMAGE-032). The server is stubbed at `fetch`;
 * everything above it is the app's own code. Showing the page again renders
 * a new page from the stored blocks, as a reload would; only the device's
 * storage carries the image across.
 */

const PAGE = documentId('0190a000-0000-7000-8000-0000000000e9')

let blocks: PageSectionEntry[] = []
let requests: string[] = []
let uploads: Array<{ url: URL; body: Blob }> = []
let holdUpload: Promise<void> | null = null
const fetchFromNetwork = globalThis.fetch

async function png(name: string, width: number, height: number): Promise<File> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/png'),
  )
  if (!blob) throw new Error('no image')
  return new File([blob], name, { type: 'image/png' })
}

function setup(sections: PageSectionEntry[]): HTMLElement {
  const { container } = render(PageStructureHarness, {
    sections,
    lists: {},
    onBlocks: (next: PageSectionEntry[]) => {
      blocks = next
    },
    editorCommands: SECTION_COMMANDS,
    onTextSectionCommand: applyTextSectionCommand,
    onPasteImageFiles: pasteImageFiles,
    imageUploads: () => imageUploadState.uploading,
  })
  return container
}

function flowEditor(container: HTMLElement): HTMLElement {
  const flow = container.querySelector<HTMLElement>('[data-flow-editor]')
  if (!flow) throw new Error('page editor missing')
  return flow
}

function shownImage(container: HTMLElement): Promise<HTMLImageElement> {
  return waitFor(() => {
    const found = container.querySelector<HTMLImageElement>(
      '.image-block[data-state="shown"] img.image-block-focus',
    )
    if (!found?.complete || found.naturalWidth === 0) {
      throw new Error('image not shown')
    }
    return found
  })
}

function label(container: HTMLElement): string | null {
  return container.querySelector('.image-block-badge')?.textContent?.trim() ?? null
}

async function clearQueue(): Promise<void> {
  for (const key of await readQueuedBlobKeys()) await removeQueuedBlob(key)
}

beforeEach(async () => {
  routingState.selectedId = PAGE
  blocks = []
  requests = []
  uploads = []
  holdUpload = null
  await clearQueue()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href)
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/graphql') {
        // The pending blob document, made under the id the device chose.
        const { variables } = JSON.parse(String(init?.body)) as {
          variables: { id: string }
        }
        requests.push(`graphql ${variables.id}`)
        return Response.json({
          data: {
            createDocument: {
              id: variables.id,
              createdAt: '2026-12-02T00:00:00Z',
              updatedAt: '2026-12-02T00:00:00Z',
              deletedAt: null,
              properties: '{}',
            },
          },
        })
      }
      if (!url.pathname.startsWith('/api/blobs')) return fetchFromNetwork(input, init)
      requests.push(`${method} ${url.pathname}`)
      if (method === 'POST') {
        const body = init?.body as Blob
        uploads.push({ url, body })
        if (holdUpload) await holdUpload
        return Response.json(
          {
            id: url.searchParams.get('id'),
            name: url.searchParams.get('name'),
            media_type: 'image/png',
            size: body.size,
            sha256: 'ab',
          },
          { status: 201 },
        )
      }
      return new Response(await png('stored.png', 40, 30), {
        headers: { 'Content-Type': 'image/png' },
      })
    }),
  )
})

afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  connectionState.networkOnline = true
  routingState.selectedId = null
  for (const entry of readDocumentMutations()) removeDocumentMutation(entry.id)
  removeJson('documents')
  resetUnsyncedDocuments()
  await clearQueue()
})

describe('an image added offline', () => {
  // FR-IMAGE-030, FR-IMAGE-031, FR-IMAGE-032, FR-IMAGE-038
  it('shows from the device, also after a reload, and uploads under its id on reconnect', async () => {
    connectionState.networkOnline = false
    const container = setup([
      { id: newSectionId(), type: 'text', value: '<p>Before</p>' },
    ])
    await waitFor(() => expect(flowEditor(container).textContent).toContain('Before'))
    const file = await png('offline.png', 40, 30)
    const data = new DataTransfer()
    data.items.add(file)
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: data })
    flowEditor(container).dispatchEvent(event)

    // The block is there at once, naming the blob the device made.
    await waitFor(() =>
      expect(blocks.filter((block) => block.type === 'image')).toHaveLength(1),
    )
    const blob = blocks.find((block) => block.type === 'image')?.image?.blob
    expect(blob).toBeDefined()
    // Its pending blob document waits in the document queue.
    expect(readDocumentMutations()).toEqual([
      expect.objectContaining({
        id: blob,
        properties: {
          content_type: 'blob',
          referrers: [PAGE],
          name: 'offline.png',
          media_type: 'image/png',
        },
      }),
    ])
    expect(await queuedBlobCount()).toBe(1)
    let image = await shownImage(container)
    expect(image.src.startsWith('blob:')).toBe(true)
    expect(image.naturalWidth).toBe(40)
    expect(image.alt).toBe('offline')
    expect(label(container)).toBe('Waiting to upload')
    expect(requests).toEqual([])

    // A reload: a new page from the stored blocks, still offline.
    const saved = blocks
    cleanup()
    const reloaded = setup(saved)
    image = await shownImage(reloaded)
    expect(image.naturalWidth).toBe(40)
    expect(label(reloaded)).toBe('Waiting to upload')
    expect(requests).toEqual([])

    // The connection returns: the document first, then the upload into it.
    // Replaying the document queue starts the upload itself, once the
    // content held for the document has gone (FR-SYNC-011).
    connectionState.networkOnline = true
    let release: () => void = () => {}
    holdUpload = new Promise((resolve) => {
      release = resolve
    })
    const client = new WorkspaceClient({
      isOnline: () => true,
      deviceOwner: () => readDeviceOwner()?.user_id ?? null,
    })
    await client.flushDocumentMutations()
    await waitFor(() => expect(label(reloaded)).toBe('Uploading…'))
    expect(requests).toEqual([`graphql ${blob}`, `POST /api/blobs`])
    release()
    const upload = uploads[0]
    expect(upload?.url.searchParams.get('id')).toBe(blob)
    expect(upload?.url.searchParams.get('document')).toBe(PAGE)
    expect(upload?.url.searchParams.get('name')).toBe('offline.png')
    expect(upload?.body.size).toBe(file.size)
    await waitFor(() => expect(label(reloaded)).toBeNull())
    expect(await queuedBlobCount()).toBe(0)
    expect(readDocumentMutations()).toEqual([])

    // The next reload reads it from the server, as any other image.
    cleanup()
    const online = setup(saved)
    await shownImage(online)
    expect(label(online)).toBeNull()
    expect(requests.at(-1)).toBe(`GET /api/blobs/${blob}`)
  })

  // FR-IMAGE-061, FR-IMAGE-062, FR-IMAGE-063, FR-IMAGE-065: after a blob is
  // uploaded, then cleaned up on the server while the client was offline,
  // syncing a second document that uses that blob re-uploads the bytes from
  // the device's hash-deduplicated local cache and shows the image immediately.
  it('re-syncs a server-cleaned blob from local cache when an offline document using it syncs', async () => {
    const page2 = documentId('0190a000-0000-7000-8000-0000000000ea')
    const file = await png('resync.png', 32, 24)
    const fileBytes = new Uint8Array(await file.arrayBuffer())
    const serverBlobs = new Map<string, { bytes: Uint8Array; referrers: Set<string> }>()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        const method = init?.method ?? 'GET'
        if (url.pathname === '/api/graphql') {
          const { variables } = JSON.parse(String(init?.body)) as {
            variables: { id: string }
          }
          return Response.json({
            data: {
              createDocument: {
                id: variables.id,
                createdAt: '2026-12-02T00:00:00Z',
                updatedAt: '2026-12-02T00:00:00Z',
                deletedAt: null,
                properties: '{}',
              },
            },
          })
        }
        if (!url.pathname.startsWith('/api/blobs')) return fetchFromNetwork(input, init)
        if (method === 'POST') {
          const id = url.searchParams.get('id') ?? ''
          const doc = url.searchParams.get('document') ?? ''
          const raw = init?.body
          const body =
            raw instanceof Blob
              ? new Uint8Array(await raw.arrayBuffer())
              : new Uint8Array()
          serverBlobs.set(id, { bytes: body, referrers: new Set([doc]) })
          return Response.json(
            {
              id,
              name: url.searchParams.get('name'),
              media_type: 'image/png',
              size: body.byteLength,
              sha256: 'ab',
            },
            { status: 201 },
          )
        }
        const refMatch = /^\/api\/blobs\/([^/]+)\/references\/([^/]+)$/.exec(
          url.pathname,
        )
        if (method === 'PUT' && refMatch) {
          const [, blobId, docId] = refMatch
          const existing = serverBlobs.get(blobId ?? '')
          if (!existing) return new Response('not found', { status: 404 })
          existing.referrers.add(docId ?? '')
          return new Response(null, { status: 204 })
        }
        const getMatch = /^\/api\/blobs\/([^/]+)$/.exec(url.pathname)
        if (method === 'GET' && getMatch) {
          const existing = serverBlobs.get(getMatch[1] ?? '')
          if (!existing) return new Response('not found', { status: 404 })
          return new Response(new Uint8Array(existing.bytes), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    // 1. Add image offline on PAGE and sync it so server stores it and device
    // retains its bytes in the SHA-256 local blob cache.
    connectionState.networkOnline = false
    const client = new WorkspaceClient({
      isOnline: () => connectionState.networkOnline,
      deviceOwner: () => readDeviceOwner()?.user_id ?? null,
    })
    const blob = await client.queueBlobUpload(file, PAGE)
    connectionState.networkOnline = true
    await client.flushDocumentMutations()
    await waitFor(() => expect(serverBlobs.has(blob)).toBe(true))
    await waitFor(async () => expect(await queuedBlobCount()).toBe(0))

    // 2. Client goes offline; server purges PAGE and cleans up unreferenced `blob`.
    connectionState.networkOnline = false
    serverBlobs.delete(blob)

    // 3. Offline, client creates/edits `page2` using `blob` (no queued reference
    // needed — syncing the document itself discovers and reconciles `blob`).
    await client.createDocument({ content_type: 'page' }, page2)
    await initWasm()
    const doc = new WasmCrdtDocument()
    const page2Blocks: PageSectionEntry[] = [
      {
        id: newSectionId(),
        type: 'image',
        image: { blob, width: 32, height: 24, alt: 'resync' },
      },
    ]
    doc.setPageBlocks(JSON.stringify(page2Blocks))
    await cacheDocumentInitial(page2, doc.encodeState())
    doc.free()

    // Render `page2` while online before sync completes so it hits 404 -> redacted.
    routingState.selectedId = page2
    connectionState.networkOnline = true
    const container = setup(page2Blocks)
    await waitFor(() =>
      expect(
        container.querySelector('.image-block')?.getAttribute('data-state'),
      ).toBe('redacted'),
    )

    // 4. Syncing offline `page2` detects 404 on `blob`, re-uploads the cached
    // bytes under the original id for `page2`, and the open image block reloads
    // and displays the restored image automatically.
    await client.flushDocumentMutations()
    await waitFor(() => expect(serverBlobs.has(blob)).toBe(true))
    expect(serverBlobs.get(blob)?.referrers.has(page2)).toBe(true)
    expect(serverBlobs.get(blob)?.bytes).toEqual(fileBytes)
    const restored = await shownImage(container)
    expect(restored.naturalWidth).toBe(32)
    expect(restored.naturalHeight).toBe(24)
  })
})
