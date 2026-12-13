import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, newDocumentId } from '@/lib/models/ids'
import type { DocumentSummary, PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: a page that pasted image blocks (FR-IMAGE-022), or a page
 * made by duplicating one (FR-IMAGE-023), is added as a referrer of each of
 * their blobs once; when that fails the blocks stay and one warning says
 * some images may not be visible to the page's other readers. These run the
 * app's own paste and duplication code, stubbed at `fetch` and at the page
 * documents.
 */

const fake = vi.hoisted(() => ({
  sourceBlocks: [] as unknown[],
  copyId: '',
}))

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/access.svelte')>()),
  requirePageWrite: () => true,
  canCreateFolderKey: () => true,
}))
vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: async () => new Uint8Array(),
}))
vi.mock('@/lib/api/wasm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/wasm')>()),
  WasmCrdtDocument: class {
    loadSnapshot(): void {}
  },
  parseSnapshot: () => ({
    properties: { title: 'Plans' },
    blocks: fake.sourceBlocks,
  }),
}))
vi.mock('@/lib/collab/deepClone', () => ({
  planDeepClone: async () => ({ rootId: fake.copyId, operations: [] }),
}))
vi.mock('@/lib/app/workspace/workspaceIndex.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/workspace/workspaceIndex.svelte')>()),
  resolvePageTree: async () => {},
}))

const { pastePageBlocks } = await import('./pageSections.svelte')
const { duplicatePages } = await import('@/lib/app/workspace/duplicate')
const { workspace } = await import('@/lib/app/core/connection.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { clearNotices, noticesState } = await import('@/lib/app/core/notices.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')

const PAGE = documentId('0190a000-0000-7000-8000-0000000000e1')
const BLOB = documentId('0190a000-0000-7000-8000-0000000000e2')
const OTHER = documentId('0190a000-0000-7000-8000-0000000000e3')
const FILE_BLOB = documentId('0190a000-0000-7000-8000-0000000000e4')

let fetchMock: ReturnType<typeof vi.fn>

/** The GraphQL `AddBlobReference` mutations sent, as `blob → page`. */
function references(): string[] {
  return fetchMock.mock.calls.flatMap(([url, init]) => {
    if (String(url) !== '/api/graphql') return []
    const body = JSON.parse(String((init as RequestInit).body ?? '{}')) as {
      query?: string
      variables?: { blobId?: string; documentId?: string }
    }
    if (!body.query?.includes('AddBlobReference')) return []
    return [`${body.variables?.blobId} → ${body.variables?.documentId}`]
  })
}

function graphqlOk(): Response {
  return new Response(JSON.stringify({ data: { addBlobReference: true } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  fetchMock = vi.fn(async () => graphqlOk())
  vi.stubGlobal('fetch', fetchMock)
  clearNotices()
  routingState.selectedId = PAGE
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  routingState.selectedId = null
})

describe('pasting image blocks', () => {
  function pasteImages(
    insert = vi.fn(() => ({ replaced: false })),
  ): ReturnType<typeof vi.fn> {
    pastePageBlocks(
      'section',
      [
        { type: 'image', image: { blob: BLOB, alt: 'Plan' } },
        { type: 'text', html: '<p>Between</p>' },
        { type: 'image', image: { blob: BLOB, alt: 'Plan again' } },
        { type: 'image', image: { blob: OTHER } },
      ],
      false,
      insert,
    )
    return insert
  }

  // FR-IMAGE-022
  it('adds the page as a referrer of each pasted blob once', async () => {
    const insert = pasteImages()
    await vi.waitFor(() => expect(references()).toHaveLength(2))
    expect(insert).toHaveBeenCalledTimes(1)
    expect(references()).toEqual([`${BLOB} → ${PAGE}`, `${OTHER} → ${PAGE}`])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(noticesState.editorNotice).toBe('')
  })

  // FR-IMAGE-022
  it('keeps the paste and warns once when a reference fails', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    )
    const insert = pasteImages()
    await vi.waitFor(() => expect(noticesState.noticeTone).toBe('warning'))
    expect(noticesState.editorNotice).toBe(
      'Some images may not be visible to other readers of this page.',
    )
    expect(insert).toHaveBeenCalledTimes(1)
    expect(
      (insert.mock.calls[0]?.[0] as PageSectionEntry[] | undefined)?.filter(
        (section) => section.type === 'image',
      ),
    ).toHaveLength(3)
    expect(noticesState.editorError).toBe('')
  })

  // FR-CANVAS-237: pasting a canvas with image and link-thumbnail block objects
  // shares those blobs with the destination page.
  it('shares canvas image and link preview blobs with the destination page on canvas paste', async () => {
    const insert = vi.fn(() => ({ replaced: false }))
    pastePageBlocks(
      'section',
      [
        {
          type: 'canvas',
          canvas: {
            objects: [
              {
                id: '0190a000-0000-7000-8000-00000000f001' as never,
                type: 'canvas_object',
                fields: {
                  shape: { type: 'string', value: 'block' },
                  block: { type: 'image', image: { blob: BLOB, alt: 'Canvas pic' } },
                },
              },
              {
                id: '0190a000-0000-7000-8000-00000000f002' as never,
                type: 'canvas_object',
                fields: {
                  shape: { type: 'string', value: 'block' },
                  block: {
                    type: 'link',
                    link: {
                      href: 'https://example.com',
                      preview: { image: { blob: OTHER } },
                    },
                  },
                },
              },
            ],
          },
        },
      ],
      false,
      insert,
    )
    await vi.waitFor(() => expect(references()).toHaveLength(2))
    expect(references()).toEqual([`${BLOB} → ${PAGE}`, `${OTHER} → ${PAGE}`])
  })
})

describe('duplicating a page with image blocks', () => {
  const source = PAGE

  beforeEach(() => {
    fake.copyId = newDocumentId()
    fake.sourceBlocks = [
      { id: 'a', type: 'image', image: { blob: BLOB } },
      // A stored page is not trusted to hold valid blob ids.
      { id: 'b', type: 'image', image: { blob: '..' } },
      { id: 'c', type: 'image', image: { blob: '../users' } },
      { id: 'd', type: 'text', value: '<p>x</p>' },
      { id: 'e', type: 'image', image: { blob: OTHER } },
      {
        id: 'f',
        type: 'file',
        file: {
          blob: FILE_BLOB,
          name: 'brief.pdf',
          mediaType: 'application/pdf',
          size: 512,
        },
      },
    ]
    documentsState.documents = [
      {
        id: source,
        properties: { folder: 'plans' },
      } as unknown as DocumentSummary,
    ]
    vi.spyOn(workspace, 'applyDocumentBatch').mockResolvedValue([])
  })

  // FR-IMAGE-023, FR-FILE-015
  it('adds the copy as a referrer of each valid blob it holds', async () => {
    await duplicatePages([source])
    expect(references()).toEqual([
      `${BLOB} → ${fake.copyId}`,
      `${OTHER} → ${fake.copyId}`,
      `${FILE_BLOB} → ${fake.copyId}`,
    ])
    expect(noticesState.noticeTone).toBe('success')
    expect(noticesState.editorNotice).toBe('Duplicated 1 page.')
  })

  // FR-IMAGE-023: the warning comes with the success notice, not before it
  // where the notice would hide it.
  it('warns after the success notice when a reference fails', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      String(init.body ?? '').includes(OTHER)
        ? new Response(
            JSON.stringify({
              errors: [{ message: 'Conflict', extensions: { code: 'CONFLICT' } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        : graphqlOk(),
    )
    await duplicatePages([source])
    expect(noticesState.noticeTone).toBe('warning')
    expect(noticesState.editorNotice).toBe(
      'Duplicated 1 page. Some images may not be visible to other readers of this page.',
    )
  })
})
