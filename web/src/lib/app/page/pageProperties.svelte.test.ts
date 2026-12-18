import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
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
  WasmYrsDoc,
} from '@/lib/api/wasm'
import { type DocumentId, newDocumentId, userId } from '@/lib/models/ids'
import type { LinkPreview } from '@/lib/models/page/link'
import { formatTime } from '@/lib/utils/format'

const server = vi.hoisted(() => ({ requestLinkPreview: vi.fn() }))
const elsewhere = vi.hoisted(() => ({
  documents: new Map<string, unknown>(),
  opened: [] as string[],
}))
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
  changePropertyType,
  confirmRemovePageProperty,
  pagePropertiesState,
  PROJECTED_CREATED_AT_KEY,
  PROJECTED_CREATED_BY_KEY,
  PROJECTED_OFFLINE_POLICY_KEY,
  PROJECTED_UPDATED_AT_KEY,
  PROJECTED_UPDATED_BY_KEY,
  propertyPathLabel,
  renamePageProperty,
  savePageProperties,
  savePropertyValue,
  setPageWidth,
  startPropertyEdit,
} = await import('./pageProperties.svelte')
const { authState } = await import('@/lib/app/core/auth.svelte')
const { workspace } = await import('@/lib/app/core/connection.svelte')
const { dialogsState } = await import('@/lib/app/core/dialogs.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { noticesState } = await import('@/lib/app/core/notices.svelte')
const { offlinePolicyFor, offlineState } = await import(
  '@/lib/app/core/offline.svelte'
)
const { membersState } = await import('@/lib/app/workspace/members.svelte')
const { pageDocumentState, refreshSnapshot, watchOpenPageRow } = await import(
  './pageDocument.svelte'
)
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { linkPreviewKey, linkPreviewPending } = await import('./linkPreviews')

const HREF = 'https://example.com/'
const PREVIEW: LinkPreview = { title: 'Example Domain' }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function openPage(properties: Record<string, unknown> = {}): DocumentId {
  const id = newDocumentId()
  const document = new WasmCrdtDocument()
  for (const [key, value] of Object.entries(properties)) {
    document.setProperty(key, JSON.stringify(value))
  }
  routingState.selectedId = id
  pageDocumentState.crdt = document
  pageDocumentState.socket = {
    sendUpdate: vi.fn(),
  } as unknown as DocumentSocket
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
  it('asks for nothing when the href is the same or the property is renamed', async () => {
    const stored = {
      type: 'url',
      value: { href: HREF, display: 'compact', preview: PREVIEW },
    }
    openPage({ Docs: stored })

    const shown = {
      type: 'url',
      value: { ...stored.value, display: 'preview' },
    }
    expect(await savePageProperties({ Docs: shown })).toBe(true)
    expect(openProperty('Docs')).toEqual(shown)

    const linkOnly = { type: 'url', value: { href: HREF } }
    openPage({ Docs: linkOnly })
    expect(await savePageProperties({ Link: linkOnly }, true)).toBe(true)
    expect(openProperty('Link')).toEqual(linkOnly)
    expect(openProperty('Docs')).toBeUndefined()

    expect(server.requestLinkPreview).not.toHaveBeenCalled()
  })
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
  it('stores the preview through the page itself once the writer has left it', async () => {
    const answer = deferred<LinkPreview | null>()
    server.requestLinkPreview.mockReturnValue(answer.promise)
    const page = openPage()
    const saved = { type: 'url', value: { href: HREF } }
    await savePageProperties({ Docs: saved })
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
  it('names a link by its title, else its href, and a url list by its links', () => {
    expect(
      propertyPathLabel(
        { Docs: { type: 'url', value: { href: HREF, preview: PREVIEW } } },
        'Docs',
      ),
    ).toBe('Example Domain')
    expect(
      propertyPathLabel(
        { Docs: { type: 'url', value: { href: HREF } } },
        'Docs',
      ),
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
            value: [
              { href: HREF, preview: PREVIEW },
              null,
              { href: 'https://b.test/' },
            ],
          },
        },
        'Links',
      ),
    ).toBe('Example Domain, https://b.test/')
  })
})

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
    noticesState.notices = []
    pageDocumentState.newPropertyName = 'Status'
    pagePropertiesState.newPropertyType = 'string'
    pagePropertiesState.newPropertyValue = 'Closed'
    await addPageProperty({ suppressValidationNotice: true })
    expect(errors()).toEqual([])

    expect(rows()).toEqual(before)
    expect(sent).toEqual([])
  })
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
  it('saves a title without creating what a stale listing holds', async () => {
    const page = openDeclaredPage()
    vi.spyOn(
      WasmAccessControl.prototype,
      'canWriteDocumentById',
    ).mockReturnValue(true)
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
  it('declares a page opened before its row once the row arrives', async () => {
    vi.spyOn(
      WasmAccessControl.prototype,
      'canWriteDocumentById',
    ).mockReturnValue(true)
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
  it('shows an entry with no name by its id and renames it', async () => {
    openDeclaredPage()
    await add('Status', 'Open')
    const [status] = rows()
    const crdt = pageDocumentState.crdt
    if (!status || !crdt) throw new Error('no property')
    const replica = WasmYrsDoc.fromState(crdt.encodeState())
    const unnamedUpdate = replica.setMapJson(
      'map:property-names',
      status.key,
      JSON.stringify({ created: 1 }),
    )
    replica.free()
    crdt.applyUpdate(unnamedUpdate)
    refreshSnapshot()
    expect(rows()).toEqual([{ ...status, name: status.key }])
    expect(pagePropertiesState.userPageProperties[0]?.unnamed).toBe(true)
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
  it('updates document width optimistically and rolls back on failure', async () => {
    vi.spyOn(
      WasmAccessControl.prototype,
      'canWriteDocumentById',
    ).mockReturnValue(true)
    const page = newDocumentId()
    const initial = {
      id: page,
      created_at: '2026-12-18T00:00:00Z',
      updated_at: '2026-12-18T00:00:00Z',
      deleted_at: null,
      properties: { content_type: 'page', title: 'Spec', width: 'thin' },
    }
    documentsState.documents = [initial]
    routingState.selectedId = page

    const pending = deferred<typeof initial>()
    const spy = vi
      .spyOn(workspace, 'updateDocumentProperties')
      .mockReturnValueOnce(pending.promise)

    const savePromise = setPageWidth(page, 'wide')
    expect(documentsState.selectedDocument?.properties.width).toBe('wide')

    pending.resolve({
      ...initial,
      updated_at: '2026-12-18T00:01:00Z',
      properties: { ...initial.properties, width: 'wide' },
    })
    expect(await savePromise).toBe(true)
    expect(spy).toHaveBeenCalledWith(page, { width: 'wide' })
    expect(documentsState.selectedDocument?.properties.width).toBe('wide')

    spy.mockRejectedValueOnce(new Error('Network down'))
    expect(await setPageWidth(page, 'full')).toBe(false)
    expect(documentsState.selectedDocument?.properties.width).toBe('wide')
    expect(noticesState.editorError).toContain('Network down')
    documentsState.documents = []
  })
  it('projects width, per-user offline_policy, and activity metadata before custom properties', async () => {
    const canWriteSpy = vi
      .spyOn(WasmAccessControl.prototype, 'canWriteDocumentById')
      .mockReturnValue(true)
    const ana = userId('0190a000-0000-7000-8000-000000000001')
    const page = openDeclaredPage()
    const createdIso = '2026-12-01T08:00:00Z'
    const updatedIso = '2026-12-02T09:30:00Z'
    membersState.userDirectory = [{ id: ana, username: 'ana' }]
    authState.session = {
      user_id: ana,
      username: 'ana',
      groups: ['member'],
    }
    documentsState.documents = [
      {
        id: page,
        created_at: createdIso,
        updated_at: updatedIso,
        deleted_at: null,
        properties: { content_type: 'page', title: 'Notes', width: 'wide' },
      },
    ]
    documentsState.pageActivity = {
      author: { id: ana, username: 'ana' },
      author_at: createdIso,
      last_editor: { id: '*' as never, username: null },
      last_editor_at: updatedIso,
      deleted_by: null,
      deleted_at: null,
    }
    await add('Status', 'Open')

    const panel = pagePropertiesState.panelPageProperties
    expect(panel.map((row) => row.name)).toEqual([
      'width',
      'offline_policy',
      'created_by',
      'created_at',
      'updated_by',
      'updated_at',
      'Status',
    ])
    expect(panel.map((row) => row.displayName ?? row.name)).toEqual([
      'Width',
      'Offline policy',
      'Created by',
      'Created at',
      'Updated by',
      'Updated at',
      'Status',
    ])
    expect(panel[0]?.value).toEqual({ type: 'enum', value: 'wide' })
    expect(panel[1]).toMatchObject({
      key: PROJECTED_OFFLINE_POLICY_KEY,
      value: { type: 'enum', value: 'auto' },
      projected: true,
      locked: true,
      editable: true,
      enumOptions: ['auto', 'pinned', 'excluded'],
    })
    expect(panel[2]).toMatchObject({
      key: PROJECTED_CREATED_BY_KEY,
      value: { type: 'user', value: { $user: ana } },
      editable: false,
    })
    expect(panel[3]).toMatchObject({
      key: PROJECTED_CREATED_AT_KEY,
      value: { type: 'date', value: formatTime(createdIso) },
      editable: false,
    })
    expect(panel[4]).toMatchObject({
      key: PROJECTED_UPDATED_BY_KEY,
      value: { type: 'string', value: 'Guest' },
      editable: false,
    })
    expect(panel[5]).toMatchObject({
      key: PROJECTED_UPDATED_AT_KEY,
      value: { type: 'date', value: formatTime(updatedIso) },
      editable: false,
    })

    accessState.pageCanWrite = false
    canWriteSpy.mockReturnValue(false)
    const updateDocSpy = vi.spyOn(workspace, 'updateDocumentProperties')
    sent = []
    expect(
      await savePropertyValue(PROJECTED_OFFLINE_POLICY_KEY, {
        type: 'enum',
        value: 'pinned',
      }),
    ).toBe(true)
    expect(offlinePolicyFor(page)).toBe('pinned')
    expect(updateDocSpy).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(
      await savePropertyValue(PROJECTED_CREATED_AT_KEY, {
        type: 'date',
        value: '2026-01-01',
      }),
    ).toBe(false)

    await renamePageProperty('width', 'size', false)
    await changePropertyType('width', 'string')
    confirmRemovePageProperty('width')
    await renamePageProperty(PROJECTED_OFFLINE_POLICY_KEY, 'cache', false)
    await changePropertyType(PROJECTED_OFFLINE_POLICY_KEY, 'string')
    confirmRemovePageProperty(PROJECTED_OFFLINE_POLICY_KEY)
    expect(errors()).toEqual([
      'Property "width" is a structural property and cannot be renamed.',
      'Property "width" is a structural property and its type cannot be changed.',
      'Property "width" is a structural property and cannot be deleted.',
      'Property "offline_policy" is a projected property and cannot be renamed.',
      'Property "offline_policy" is a projected property and its type cannot be changed.',
      'Property "offline_policy" is a projected property and cannot be deleted.',
    ])

    documentsState.documentDeletedAt = { [page]: '2026-12-03T00:00:00Z' }
    expect(
      pagePropertiesState.panelPageProperties.some(
        (row) => row.key === PROJECTED_OFFLINE_POLICY_KEY,
      ),
    ).toBe(false)

    documentsState.documentDeletedAt = {}
    documentsState.documents = []
    documentsState.pageActivity = null
    membersState.userDirectory = []
    authState.session = null
    offlineState.offlinePolicies = {}
  })
})
