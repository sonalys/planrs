import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  createProperty,
  declarePage,
  derivedPropertyId,
  initWasm,
  parseSnapshot,
  propertiesById,
  WasmAccessControl,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import type { LinkPreview } from '@/lib/models/page/link'

/*
 * Requirements: a page property saved with a `url` value whose `href` is new
 * is stored without a preview at once; its preview is asked for with the page
 * as the document and stored only while the property still holds that
 * `href`, also once the writer has left the page. Saving the same `href`, or
 * renaming the property, asks for nothing (FR-PROP-068).
 */

const server = vi.hoisted(() => ({ requestLinkPreview: vi.fn() }))

// Pages other than the open one, as their own connections see them.
const elsewhere = vi.hoisted(() => ({
  documents: new Map<string, unknown>(),
  opened: [] as string[],
}))

// Only the server's answer is faked; the preview logic is the real one.
vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  requestLinkPreview: server.requestLinkPreview,
}))

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  withDocumentSocket: vi.fn(
    async (
      id: string,
      action: (
        document: WasmCrdtDocument,
        socket: { sendUpdate: (update: Uint8Array) => void },
      ) => void,
    ) => {
      elsewhere.opened.push(id)
      const document = elsewhere.documents.get(id) as WasmCrdtDocument
      action(document, { sendUpdate: vi.fn() })
    },
  ),
}))

const {
  addPageProperty,
  confirmRemovePageProperty,
  pagePropertiesState,
  propertyPathLabel,
  renamePageProperty,
  savePageProperties,
  savePropertyValue,
  startPropertyEdit,
} = await import('./pageProperties.svelte')
const { dialogsState } = await import('@/lib/app/core/dialogs.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { noticesState } = await import('@/lib/app/core/notices.svelte')
const { pageDocumentState, refreshSnapshot, watchOpenPageRow } = await import(
  './pageDocument.svelte'
)
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { linkPreviewKey, linkPreviewPending } = await import(
  './linkPreviews'
)

const HREF = 'https://example.com/'
const PREVIEW: LinkPreview = { title: 'Example Domain' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Open a page holding `properties`; returns its id. */
function openPage(properties: Record<string, unknown> = {}): DocumentId {
  const id = newDocumentId()
  const document = new WasmCrdtDocument()
  for (const [key, value] of Object.entries(properties)) {
    document.setProperty(key, JSON.stringify(value))
  }
  routingState.selectedId = id
  pageDocumentState.crdt = document
  pageDocumentState.socket = { sendUpdate: vi.fn() } as unknown as DocumentSocket
  refreshSnapshot()
  return id
}

function openProperty(key: string): unknown {
  if (!pageDocumentState.crdt) throw new Error('no page is open')
  return parseSnapshot(pageDocumentState.crdt).properties[key]
}

describe('saving a link page property', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    accessState.pageCanWrite = true
    server.requestLinkPreview.mockReset()
    elsewhere.documents.clear()
    elsewhere.opened = []
  })

  // FR-PROP-068
  it('stores a new href at once and its preview when the server answers', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    const page = openPage()
    const saved = { type: 'url', value: { href: HREF, display: 'preview' } }

    expect(await savePageProperties({ Docs: saved })).toBe(true)

    expect(openProperty('Docs')).toEqual(saved)
    expect(server.requestLinkPreview).toHaveBeenCalledWith(HREF, {
      document: page,
    })
    expect(linkPreviewPending(linkPreviewKey(page, 'Docs'))).toBe(true)

    answer.resolve(PREVIEW)
    await vi.waitFor(() =>
      expect(openProperty('Docs')).toEqual({
        type: 'url',
        value: { href: HREF, display: 'preview', preview: PREVIEW },
      }),
    )
    expect(linkPreviewPending(linkPreviewKey(page, 'Docs'))).toBe(false)
    expect(elsewhere.opened).toEqual([])
  })

  // FR-PROP-068
  it('asks for nothing when the href is the same or the property is renamed', async () => {
    const stored = {
      type: 'url',
      value: { href: HREF, display: 'compact', preview: PREVIEW },
    }
    openPage({ Docs: stored })

    const shown = { type: 'url', value: { ...stored.value, display: 'preview' } }
    expect(await savePageProperties({ Docs: shown })).toBe(true)
    expect(openProperty('Docs')).toEqual(shown)

    const linkOnly = { type: 'url', value: { href: HREF } }
    openPage({ Docs: linkOnly })
    expect(await savePageProperties({ Link: linkOnly }, true)).toBe(true)
    expect(openProperty('Link')).toEqual(linkOnly)
    expect(openProperty('Docs')).toBeUndefined()

    expect(server.requestLinkPreview).not.toHaveBeenCalled()
  })

  // FR-PROP-068
  it('stores no preview once the property holds another href', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    const page = openPage()

    await savePageProperties({ Docs: { type: 'url', value: { href: HREF } } })
    const other = { type: 'url', value: { href: 'https://other.test/' } }
    server.requestLinkPreview.mockResolvedValue(null)
    await savePageProperties({ Docs: other })
    answer.resolve(PREVIEW)

    await vi.waitFor(() =>
      expect(linkPreviewPending(linkPreviewKey(page, 'Docs'))).toBe(false),
    )
    expect(openProperty('Docs')).toEqual(other)
  })

  // FR-PROP-068: the preview is written into its own property alone, so a
  // property the page's view has not caught up with yet is kept.
  it('stores the preview without touching the other properties', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    openPage()
    await savePageProperties({ Docs: { type: 'url', value: { href: HREF } } })
    const remote = { type: 'string', value: 'added elsewhere' }
    pageDocumentState.crdt?.setProperty('Remote', JSON.stringify(remote))

    answer.resolve(PREVIEW)

    await vi.waitFor(() =>
      expect(openProperty('Docs')).toEqual({
        type: 'url',
        value: { href: HREF, preview: PREVIEW },
      }),
    )
    expect(openProperty('Remote')).toEqual(remote)
  })

  // FR-PROP-068
  it('stores the preview through the page itself once the writer has left it', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    const page = openPage()
    const saved = { type: 'url', value: { href: HREF } }
    await savePageProperties({ Docs: saved })
    // The page as its own connection reads it from the server.
    const left = new WasmCrdtDocument()
    left.setProperty('Docs', JSON.stringify(saved))
    elsewhere.documents.set(page, left)

    openPage()
    answer.resolve(PREVIEW)

    await vi.waitFor(() => expect(elsewhere.opened).toEqual([page]))
    expect(parseSnapshot(left).properties.Docs).toEqual({
      type: 'url',
      value: { href: HREF, preview: PREVIEW },
    })
    expect(openProperty('Docs')).toBeUndefined()
  })
})

describe('propertyPathLabel', () => {
  // FR-PROP-065: a reference to a link shows the link's text, never the
  // stored object.
  it('names a link by its title, else its href, and a url list by its links', () => {
    expect(
      propertyPathLabel(
        { Docs: { type: 'url', value: { href: HREF, preview: PREVIEW } } },
        'Docs',
      ),
    ).toBe('Example Domain')
    expect(
      propertyPathLabel({ Docs: { type: 'url', value: { href: HREF } } }, 'Docs'),
    ).toBe(HREF)
    expect(
      propertyPathLabel({ Docs: { type: 'url', value: null } }, 'Docs'),
    ).toBe('')
    expect(
      propertyPathLabel(
        {
          Links: {
            type: 'list',
            item_type: 'url',
            value: [{ href: HREF, preview: PREVIEW }, null, { href: 'https://b.test/' }],
          },
        },
        'Links',
      ),
    ).toBe('Example Domain, https://b.test/')
  })
})

/*
 * DR-0068 6a-3c: on a page read by id the panel lists its properties by id,
 * oldest first, and creates, renames, and removes them through the core's
 * calls by id.
 */
describe('the properties of a page read by id', () => {
  beforeAll(() => initWasm())

  let clock = 0
  let sent: Uint8Array[] = []

  beforeEach(() => {
    accessState.pageCanWrite = true
    noticesState.notices = []
    sent = []
    clock = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => (clock += 10))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** Open a page declared as its loader declares it; returns its id. */
  function openDeclaredPage(): DocumentId {
    const id = newDocumentId()
    const document = new WasmCrdtDocument()
    declarePage(document, id)
    routingState.selectedId = id
    pageDocumentState.crdt = document
    pageDocumentState.socket = {
      sendUpdate: (update: Uint8Array) => sent.push(update),
    } as unknown as DocumentSocket
    refreshSnapshot()
    return id
  }

  /** Add `name` holding the text `value` from the new-property row. */
  async function add(name: string, value = ''): Promise<void> {
    pageDocumentState.newPropertyName = name
    pagePropertiesState.newPropertyType = 'string'
    pagePropertiesState.newPropertyValue = value
    await addPageProperty()
  }

  function rows(): Array<{ key: string; name: string; value: unknown }> {
    return pagePropertiesState.userPageProperties.map(
      ({ key, name, value }) => ({ key, name, value }),
    )
  }

  function errors(): string[] {
    return noticesState.notices.map((notice) => notice.message)
  }

  // FR-COLLAB-066, FR-COLLAB-072, FR-PROP-102 (oldest first)
  it('creates a property under its derived id in one update, oldest first', async () => {
    const page = openDeclaredPage()

    await add(' Status ', 'Open')
    await add('Area', 'Docs')

    expect(rows()).toEqual([
      {
        key: derivedPropertyId(page, 'Status'),
        name: 'Status',
        value: { type: 'string', value: 'Open' },
      },
      {
        key: derivedPropertyId(page, 'Area'),
        name: 'Area',
        value: { type: 'string', value: 'Docs' },
      },
    ])
    expect(sent).toHaveLength(2)
    expect(pageDocumentState.newPropertyName).toBe('')
  })

  // FR-PROP-088, FR-COLLAB-070
  it('renames only the name, keeping the id and the value', async () => {
    openDeclaredPage()
    await add('Status', 'Open')
    const [status] = rows()
    if (!status) throw new Error('no property')

    await renamePageProperty(status.key, ' State ', false)

    expect(rows()).toEqual([{ ...status, name: 'State' }])
    expect(pageDocumentState.snapshot.properties.State).toEqual(status.value)
    expect(pageDocumentState.snapshot.properties.Status).toBeUndefined()
    expect(errors()).toEqual([])
  })

  // FR-PROP-100
  it('refuses a name the page already shows, on a rename and on a create', async () => {
    openDeclaredPage()
    await add('Status', 'Open')
    await add('Area', 'Docs')
    const before = rows()
    const area = before[1]
    if (!area) throw new Error('no property')
    sent = []

    await renamePageProperty(area.key, 'Status', false)
    expect(errors()).toEqual(['That property already exists.'])
    noticesState.notices = []
    await add('Status', 'Closed')
    expect(errors()).toEqual(['That property already exists.'])

    // FR-PROP-107: when inline validation already shows the problem on the row,
    // no duplicate error toast is added.
    noticesState.notices = []
    pageDocumentState.newPropertyName = 'Status'
    pagePropertiesState.newPropertyType = 'string'
    pagePropertiesState.newPropertyValue = 'Closed'
    await addPageProperty({ suppressValidationNotice: true })
    expect(errors()).toEqual([])

    expect(rows()).toEqual(before)
    expect(sent).toEqual([])
  })

  // FR-PROP-012: a value is written by the property's id.
  it('saves a value by the id the row shows', async () => {
    openDeclaredPage()
    await add('Status', 'Open')
    const [status] = rows()
    if (!status) throw new Error('no property')

    expect(
      await savePropertyValue(status.key, { type: 'string', value: 'Done' }),
    ).toBe(true)

    expect(rows()).toEqual([
      { ...status, value: { type: 'string', value: 'Done' } },
    ])
  })

  // FR-PROP-098, FR-COLLAB-073
  it('removes a property, and a create of its name then makes a new one', async () => {
    const page = openDeclaredPage()
    await add('Status', 'Open')
    const [removed] = rows()
    if (!removed) throw new Error('no property')

    confirmRemovePageProperty(removed.key)
    expect(dialogsState.confirmDialog?.title).toBe('Delete property "Status"?')
    await dialogsState.confirmDialog?.action()
    expect(rows()).toEqual([])

    await add('Status', 'Again')
    const [created] = rows()
    expect(created?.name).toBe('Status')
    expect(created?.key).not.toBe(removed.key)
    expect(removed.key).toBe(derivedPropertyId(page, 'Status'))
  })

  // FR-PROP-089
  it('keeps one property when two tabs create one name at once', async () => {
    const page = openDeclaredPage()
    const other = new WasmCrdtDocument()
    declarePage(other, page)
    const theirs = createProperty(
      other,
      page,
      'Status',
      { type: 'string', value: 'Theirs' },
      5,
    )

    await add('Status', 'Mine')
    pageDocumentState.crdt?.applyUpdate(theirs.update)
    for (const update of sent) other.applyUpdate(update)
    refreshSnapshot()

    expect(rows().map(({ key, name }) => ({ key, name }))).toEqual([
      { key: theirs.id, name: 'Status' },
    ])
    expect(propertiesById(other).map(({ id }) => id)).toEqual([theirs.id])
  })

  // FR-PROP-095 (DR-0068 6a-3c review): a title saved on a page read by id
  // writes the title alone; a name only the tab's listing still holds (a
  // listing from before the reset) is never created as a property.
  it('saves a title without creating what a stale listing holds', async () => {
    const page = openDeclaredPage()
    // A row the tab holds brings the access model in; this member writes.
    vi.spyOn(WasmAccessControl.prototype, 'canWriteDocumentById').mockReturnValue(
      true,
    )
    documentsState.documentMetadata = {
      [page]: {
        id: page,
        created_at: '2026-12-05T00:00:00Z',
        updated_at: '2026-12-05T00:00:00Z',
        deleted_at: null,
        properties: { content_type: 'page', title: 'Old', Stale: 'by name' },
      },
    } as never
    expect(pagePropertiesState.pageProperties.Stale).toBe('by name')

    expect(await savePageProperties({ title: 'New' })).toBe(true)

    expect(rows()).toEqual([])
    expect(pageDocumentState.snapshot.properties).toEqual({ title: 'New' })
    expect(sent).toHaveLength(1)
    documentsState.documentMetadata = {}
  })

  // FR-COLLAB-065 (DR-0068 6a-3c review): a page opened from this
  // device's cache before its row is known reads by name; once the row
  // arrives it is declared, and the next edit writes by id.
  it('declares a page opened before its row once the row arrives', async () => {
    vi.spyOn(WasmAccessControl.prototype, 'canWriteDocumentById').mockReturnValue(
      true,
    )
    const page = newDocumentId()
    routingState.selectedId = page
    pageDocumentState.crdt = new WasmCrdtDocument()
    pageDocumentState.socket = {
      sendUpdate: (update: Uint8Array) => sent.push(update),
    } as unknown as DocumentSocket
    const stopWatch = $effect.root(() => {
      $effect(watchOpenPageRow)
    })
    try {
      refreshSnapshot()
      expect(pageDocumentState.readsById).toBe(false)

      documentsState.documentMetadata = {
        [page]: {
          id: page,
          created_at: '2026-12-05T00:00:00Z',
          updated_at: '2026-12-05T00:00:00Z',
          deleted_at: null,
          properties: { content_type: 'page', title: 'Plan' },
        },
      } as never
      await vi.waitFor(() => expect(pageDocumentState.readsById).toBe(true))

      await add('Status', 'Open')
      expect(rows().map(({ key, name }) => ({ key, name }))).toEqual([
        { key: derivedPropertyId(page, 'Status'), name: 'Status' },
      ])
    } finally {
      stopWatch()
      documentsState.documentMetadata = {}
    }
  })

  // FR-COLLAB-067, FR-PROP-103: an entry with no name is labelled
  // "Unnamed property" and can be renamed.
  it('shows an entry with no name by its id and renames it', async () => {
    openDeclaredPage()
    await add('Status', 'Open')
    const [status] = rows()
    const crdt = pageDocumentState.crdt
    if (!status || !crdt) throw new Error('no property')
    const replica = new Y.Doc()
    Y.applyUpdate(replica, crdt.encodeState())
    const before = Y.encodeStateVector(replica)
    replica.getMap('map:property-names').set(status.key, { created: 1 })
    crdt.applyUpdate(Y.encodeStateAsUpdate(replica, before))
    refreshSnapshot()
    expect(rows()).toEqual([{ ...status, name: status.key }])
    expect(pagePropertiesState.userPageProperties[0]?.unnamed).toBe(true)
    // FR-PROP-103: its name field starts empty, and left empty it stays
    // unnamed; its removal names no id.
    await startPropertyEdit(status.key)
    expect(pagePropertiesState.propertyNameDraft).toBe('')
    await renamePageProperty(status.key, '', false)
    expect(errors()).toEqual([])
    confirmRemovePageProperty(status.key)
    expect(dialogsState.confirmDialog?.title).toBe(
      'Delete property "Unnamed property"?',
    )
    dialogsState.confirmDialog = null

    await renamePageProperty(status.key, 'Named', false)

    expect(rows()).toEqual([{ ...status, name: 'Named' }])
    expect(pagePropertiesState.userPageProperties[0]?.unnamed).toBe(false)
  })
})
