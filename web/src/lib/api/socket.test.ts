import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import {
  DocumentSocket,
  documentSynced,
  replayPendingContent,
  setReplayEnabled,
  subscribeConnectionStatus,
} from './socket'
import { referenceSection, type PageReference } from '@/lib/models/references'
import {
  cacheDocumentInitial,
  cacheLocalUpdate,
  DOCUMENT_MUTATIONS_STORAGE_KEY,
  newUpdateKey,
  queueDocumentMutation,
  removeDocumentMutation,
  readCachedState,
  readPendingUpdates,
  snapshotFromState,
} from './offline'
import { indexTreeOf, indexStateWithFolder } from '@/test/crdtFixtures'
import { renameResolvedFolders, treeStructureKey } from '@/lib/models/indexTree'
import { resolveFolderTree } from '@/lib/models/folders'

/*
 * Requirements: the client opens one physical WebSocket at `/api/ws` and
 * multiplexes every document subscription over it: the open page, workspace
 * index, checklist item documents, and reference labels. Subscriptions are
 * refcounted per document and mode; the hub keeps a small Yjs replica so a new
 * subscriber is served without another full-state transfer. Binary frames
 * carry the 16-byte document id before the Yrs update or `YRSCHNK1` chunks.
 * Local updates fan out to other subscriptions and tabs. Offline edits queue
 * as pending Yrs updates and replay on reconnect; the server acknowledgement
 * clears them. Writes require a current write grant, and revoked
 * subscriptions are dropped.
 */

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING
  binaryType = 'blob'
  readonly sent: Array<string | ArrayBuffer> = []
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
    queueMicrotask(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return
      this.readyState = FakeWebSocket.OPEN
      this.onopen?.(new Event('open'))
    })
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data)
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.(
      new CloseEvent('close', { code: 1000, reason: 'client closed' }),
    )
  }

  receiveJSON(message: unknown): void {
    this.onmessage?.(
      new MessageEvent('message', { data: JSON.stringify(message) }),
    )
  }

  receiveBinary(frame: ArrayBuffer): void {
    this.onmessage?.(new MessageEvent('message', { data: frame }))
  }

  jsonMessages(): Array<Record<string, unknown>> {
    return this.sent
      .filter((message): message is string => typeof message === 'string')
      .map((message) => JSON.parse(message) as Record<string, unknown>)
  }

  binaryFrames(): Uint8Array[] {
    return this.sent
      .filter((message): message is ArrayBuffer => message instanceof ArrayBuffer)
      .map((message) => new Uint8Array(message))
  }
}

function documentIdBytes(id: string): Uint8Array {
  const compact = id.replaceAll('-', '')
  const bytes = new Uint8Array(16)
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

function binaryFrame(id: string, update: Uint8Array): ArrayBuffer {
  const bytes = new Uint8Array(16 + update.length)
  bytes.set(documentIdBytes(id), 0)
  bytes.set(update, 16)
  return bytes.buffer
}

async function openedSocket(): Promise<FakeWebSocket> {
  await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  const socket = FakeWebSocket.instances.at(-1)
  if (!socket) throw new Error('WebSocket was not created')
  await vi.waitFor(() => expect(socket.readyState).toBe(FakeWebSocket.OPEN))
  return socket
}

async function subscriptions(
  socket: FakeWebSocket,
): Promise<Array<Record<string, unknown>>> {
  await vi.waitFor(() => {
    expect(socket.jsonMessages().some((message) => message.type === 'subscribe')).toBe(
      true,
    )
  })
  return socket.jsonMessages().filter((message) => message.type === 'subscribe')
}

function titlePageReference(id: ReturnType<typeof documentId>): PageReference {
  return { id, section: null, property: null }
}

describe('document sockets', () => {
  const tracked: DocumentSocket[] = []

  function open(socket: DocumentSocket): DocumentSocket {
    tracked.push(socket)
    socket.connect()
    return socket
  }

  beforeEach(() => {
    FakeWebSocket.instances = []
    vi.stubGlobal('WebSocket', FakeWebSocket)
    // The app confirmed the signed-in account owns the device data.
    setReplayEnabled(true)
  })

  afterEach(() => {
    for (const socket of tracked.splice(0)) socket.close()
    vi.unstubAllGlobals()
  })

  it('reports the physical socket status without a document subscription', async () => {
    const statuses: string[] = []
    const unsubscribe = subscribeConnectionStatus((status) => {
      statuses.push(status)
    })

    try {
      await openedSocket()
      await vi.waitFor(() => expect(statuses.at(-1)).toBe('open'))
      expect(statuses).toContain('connecting')
    } finally {
      unsubscribe()
    }
  })

  it('subscribes reference watchers to the section that holds the value', async () => {
    const titleTarget = documentId('0190a000-0000-7000-8000-000000000201')
    const propertyTarget = documentId('0190a000-0000-7000-8000-000000000202')
    const sectionTarget = documentId('0190a000-0000-7000-8000-000000000203')
    const references: PageReference[] = [
      titlePageReference(titleTarget),
      { id: propertyTarget, section: null, property: 'status' },
      { id: sectionTarget, section: 'overview', property: null },
    ]
    const sockets = references.map(
      (reference) =>
        new DocumentSocket(
          reference.id,
          { kind: 'sections', sections: [referenceSection(reference)] },
          { canWrite: () => false },
        ),
    )
    for (const socket of sockets) open(socket)

    const transport = await openedSocket()
    const messages = await subscriptions(transport)
    expect(messages).toEqual([
      {
        type: 'subscribe',
        document_id: titleTarget,
        mode: { kind: 'sections', sections: ['title'] },
      },
      {
        type: 'subscribe',
        document_id: propertyTarget,
        mode: { kind: 'sections', sections: ['properties'] },
      },
      {
        type: 'subscribe',
        document_id: sectionTarget,
        mode: { kind: 'sections', sections: ['overview'] },
      },
    ])

  })

  it('receives reference label values from the subscribed section', async () => {
    const target = documentId('0190a000-0000-7000-8000-000000000204')
    const values: Array<{ section: string; value: unknown }> = []
    open(
      new DocumentSocket(
        target,
        { kind: 'sections', sections: ['title'] },
        {
          canWrite: () => false,
          onSectionEvent(event) {
            values.push({ section: event.section, value: event.value })
          },
        },
      ),
    )

    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: target,
      scope: 'sections',
      last_event_id: 0,
    })
    transport.receiveJSON({
      type: 'section_event',
      document_id: target,
      id: 1,
      section: 'title',
      present: true,
      value: 'Cached title',
    })
    await vi.waitFor(() => {
      expect(values).toContainEqual({ section: 'title', value: 'Cached title' })
    })

    transport.receiveJSON({
      type: 'section_event',
      document_id: target,
      id: 1,
      section: 'title',
      present: true,
      value: 'Renamed title',
    })
    await vi.waitFor(() => {
      expect(values.at(-1)).toEqual({
        section: 'title',
        value: 'Renamed title',
      })
    })
  })

  it('applies indexed folder renames received over the index stream', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000205')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const initialStates: Uint8Array[] = []
    const updates: Uint8Array[] = []
    open(
      new DocumentSocket(
        indexId,
        { kind: 'stream' },
        {
          canWrite: () => true,
          onInitial(state) {
            initialStates.push(state)
          },
          onUpdate(update) {
            updates.push(update)
          },
        },
      ),
    )

    const transport = await openedSocket()
    expect(await subscriptions(transport)).toEqual([
      {
        type: 'subscribe',
        document_id: indexId,
        mode: { kind: 'stream' },
      },
    ])
    transport.receiveJSON({
      type: 'subscribed',
      document_id: indexId,
      scope: 'stream',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(indexId, rename.initial))
    await vi.waitFor(() => expect(initialStates).toHaveLength(1))
    expect(folderName(await snapshotFromState(initialStates[0]))).toBe('Projects')

    transport.receiveBinary(binaryFrame(indexId, rename.renamed))
    await vi.waitFor(() => expect(updates).toHaveLength(1))

    const replica = await snapshotFromState(initialStates[0])
    const merged = await snapshotFromState(
      await mergeStates(initialStates[0], updates[0]),
    )
    expect(folderName(replica)).toBe('Projects')
    expect(folderName(merged)).toBe('Programs')
    expect(structureOf(replica)).toBe(structureOf(merged))

    const before = resolveFolderTree(
      indexTreeOf(JSON.parse(replica.sections.tree as string)).nodes,
      [],
    )
    const afterTree = indexTreeOf(JSON.parse(merged.sections.tree as string))
    const renamed = renameResolvedFolders(afterTree.nodes, before.folders)
    expect(renamed[0]?.children?.[0]?.name).toBe('Programs')
    expect(renamed[0]?.children?.[0]?.pages).toEqual(
      before.folders[0]?.children?.[0]?.pages,
    )
  })

  it('passes subscription event actor and timestamp to document updates', async () => {
    // FR-COLLAB-007
    const target = documentId('0190a000-0000-7000-8000-000000000209')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const events: Array<{ actor_id?: string; created_at?: string } | null> = []
    let initialized = 0
    open(
      new DocumentSocket(target, { kind: 'document' }, {
        canWrite: () => true,
        onInitial() {
          initialized += 1
        },
        onUpdate(_update, event) {
          events.push(event)
        },
      }),
    )

    const transport = await openedSocket()
    expect(await subscriptions(transport)).toEqual([
      {
        type: 'subscribe',
        document_id: target,
        mode: { kind: 'document' },
      },
    ])
    transport.receiveJSON({
      type: 'subscribed',
      document_id: target,
      scope: 'document',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(target, rename.initial))
    await vi.waitFor(() => expect(initialized).toBe(1))
    const actorId = '0190a000-0000-7000-8000-0000000002aa'
    transport.receiveJSON({
      type: 'document_event',
      document_id: target,
      id: 7,
      actor_id: actorId,
      created_at: '2026-11-29T10:00:00+00:00',
      resync: false,
    })
    transport.receiveBinary(binaryFrame(target, rename.renamed))

    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toMatchObject({
      actor_id: actorId,
      created_at: '2026-11-29T10:00:00+00:00',
    })
  })

  it('applies a frame that arrives during the first state as an update', async () => {
    // FR-COLLAB-014
    const target = documentId('0190a000-0000-7000-8000-00000000020a')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const initials: Uint8Array[] = []
    const updates: Uint8Array[] = []
    open(
      new DocumentSocket(target, { kind: 'document' }, {
        canWrite: () => true,
        onInitial(state) {
          initials.push(state)
        },
        onUpdate(update) {
          updates.push(update)
        },
      }),
    )

    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: target,
      scope: 'document',
      last_event_id: 0,
    })
    // Two frames back to back: the second lands before the first is installed.
    transport.receiveBinary(binaryFrame(target, rename.initial))
    transport.receiveBinary(binaryFrame(target, rename.renamed))

    await vi.waitFor(() => expect(updates).toHaveLength(1))
    expect(initials).toHaveLength(1)
    expect(updates[0]).toEqual(rename.renamed)
  })

  it('takes its first state from the frame after the acknowledgement', async () => {
    // FR-COLLAB-016
    const target = documentId('0190a000-0000-7000-8000-00000000020b')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    // The open page: it keeps the transport up between the two subscribers.
    open(
      new DocumentSocket(
        documentId('0190a000-0000-7000-8000-00000000020c'),
        { kind: 'document' },
        {},
      ),
    )
    const first = open(new DocumentSocket(target, { kind: 'stream' }, {}))
    const transport = await openedSocket()
    await subscriptions(transport)
    const acknowledged = {
      type: 'subscribed',
      document_id: target,
      scope: 'stream',
      last_event_id: 0,
    }
    transport.receiveJSON(acknowledged)
    transport.receiveBinary(binaryFrame(target, rename.initial))
    await first.waitForInitial()
    first.close()

    // The next subscriber is waiting when the server still relays an update
    // to the subscription that just ended.
    const updates: Uint8Array[] = []
    const second = open(
      new DocumentSocket(target, { kind: 'stream' }, {
        onUpdate(update) {
          updates.push(update)
        },
      }),
    )
    const state = second.waitForInitial()
    await vi.waitFor(() =>
      expect(
        transport
          .jsonMessages()
          .filter(
            (message) =>
              message.type === 'subscribe' && message.document_id === target,
          ),
      ).toHaveLength(2),
    )
    transport.receiveBinary(binaryFrame(target, rename.update))
    // A third subscriber joins while the second still waits. The update is
    // not what the hub hands a late joiner either.
    const third = open(new DocumentSocket(target, { kind: 'stream' }, {}))
    const joined = third.waitForInitial()
    await Promise.resolve()
    transport.receiveJSON(acknowledged)
    transport.receiveBinary(binaryFrame(target, rename.renamed))

    // The update alone is not a document: it has no shape and no title.
    for (const bytes of [await state, await joined]) {
      const snapshot = await snapshotFromState(bytes)
      expect(snapshot.shape?.name).toBe('workspace-index')
      expect(snapshot.sections.title).toBe('planrs')
      expect(folderName(snapshot)).toBe('Programs')
    }
    expect(updates).toEqual([])
    // Nor did it replace what this device keeps of the document.
    const cached = await readCachedState(target)
    if (!cached) throw new Error('the document is not cached')
    expect((await snapshotFromState(cached)).shape?.name).toBe(
      'workspace-index',
    )
  })

  it('sends folder rename updates as binary index document updates', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000206')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const socket = open(
      new DocumentSocket(indexId, { kind: 'stream' }, {
        canWrite: () => true,
      }),
    )

    const transport = await openedSocket()
    expect(await subscriptions(transport)).toEqual([
      {
        type: 'subscribe',
        document_id: indexId,
        mode: { kind: 'stream' },
      },
    ])
    transport.receiveJSON({
      type: 'subscribed',
      document_id: indexId,
      scope: 'stream',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(indexId, rename.initial))
    await vi.waitFor(() => expect(socket.hasInitialState()).toBe(true))

    socket.sendUpdate(rename.update)
    await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))
    const [frame] = transport.binaryFrames()
    expect([...frame.subarray(0, 16)]).toEqual([...documentIdBytes(indexId)])
    const merged = await mergeStates(rename.initial, frame.subarray(16))
    expect(folderName(await snapshotFromState(merged))).toBe('Programs')
  })

  it('relays awareness for read-only section subscriptions', async () => {
    const target = documentId('0190a000-0000-7000-8000-000000000208')
    const updates: Uint8Array[] = []
    let requests = 0
    const socket = open(
      new DocumentSocket(
        target,
        { kind: 'sections', sections: ['title'] },
        {
          canWrite: () => false,
          onAwareness(update) {
            updates.push(update)
          },
          onAwarenessRequest() {
            requests += 1
          },
        },
      ),
    )

    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: target,
      scope: 'sections',
      last_event_id: 0,
    })

    transport.receiveJSON({
      type: 'awareness',
      document_id: target,
      update: 'AQIDBA==',
    })
    await vi.waitFor(() => expect(updates).toHaveLength(1))
    expect([...updates[0]]).toEqual([1, 2, 3, 4])

    transport.receiveJSON({
      type: 'awareness_request',
      document_id: target,
    })
    await vi.waitFor(() => expect(requests).toBe(1))

    // Read-only sockets still publish presence, but never document writes.
    socket.sendAwareness(new Uint8Array([5, 6, 7]))
    await vi.waitFor(() => {
      expect(transport.jsonMessages().at(-1)).toEqual({
        type: 'awareness',
        document_id: target,
        update: 'BQYH',
      })
    })
  })

  // FR-SYNC-013
  it('serves a document that is queued for creation locally and subscribes once it is synced', async () => {
    const known = documentId('0190a000-0000-7000-8000-000000000220')
    const local = documentId('0190a000-0000-7000-8000-000000000221')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    await cacheDocumentInitial(local, rename.initial)
    queueDocumentMutation({ kind: 'create', id: local, properties: {} })
    const initial = vi.fn()

    open(new DocumentSocket(known, { kind: 'stream' }, {}))
    const socket = open(
      new DocumentSocket(local, { kind: 'stream' }, { onInitial: initial }),
    )
    const transport = await openedSocket()
    const subscribedIds = async () =>
      (await subscriptions(transport)).map((message) => message.document_id)

    await vi.waitFor(() => expect(initial).toHaveBeenCalled())
    expect(await subscribedIds()).toEqual([known])
    // Written while the server does not know the document: kept, not sent.
    socket.sendUpdate(rename.update)
    await vi.waitFor(async () =>
      expect(await readPendingUpdates(local)).toHaveLength(1),
    )
    expect(transport.binaryFrames()).toHaveLength(0)

    removeDocumentMutation(local)
    documentSynced(local)

    expect(await subscribedIds()).toEqual([known, local])
  })

  /** A synced document with a pending edit, subscribed and given its state. */
  async function subscribedWithPending(
    id: ReturnType<typeof documentId>,
    statuses: string[] = [],
  ) {
    const rename = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(id, newUpdateKey(), rename.update)
    const socket = open(
      new DocumentSocket(id, { kind: 'stream' }, {
        canWrite: () => true,
        onStatus: (status) => statuses.push(status),
      }),
    )
    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: id,
      scope: 'stream',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(id, rename.initial))
    await vi.waitFor(() => expect(socket.hasInitialState()).toBe(true))
    return { socket, transport, rename }
  }

  // FR-SYNC-011
  it("holds every document's content while any creation is queued, and sends it after", async () => {
    const page = documentId('0190a000-0000-7000-8000-000000000230')
    const created = documentId('0190a000-0000-7000-8000-000000000231')
    queueDocumentMutation({ kind: 'create', id: created, properties: {} })
    try {
      const statuses: string[] = []
      const { socket, transport, rename } = await subscribedWithPending(
        page,
        statuses,
      )
      await new Promise((resolve) => setTimeout(resolve, 25))
      // Neither the edit made offline nor one made now: the page may name
      // the document the server does not have yet.
      socket.sendUpdate(rename.update)
      await vi.waitFor(async () =>
        expect(await readPendingUpdates(page)).toHaveLength(2),
      )
      expect(transport.binaryFrames()).toHaveLength(0)
      // Held is not offline.
      expect(statuses).not.toContain('offline')

      removeDocumentMutation(created)
      await replayPendingContent()

      expect(transport.binaryFrames()).toHaveLength(2)
      for (const frame of transport.binaryFrames()) {
        expect([...frame.subarray(0, 16)]).toEqual([...documentIdBytes(page)])
        expect([...frame.subarray(16)]).toEqual([...rename.update])
      }
    } finally {
      removeDocumentMutation(created)
    }
  })

  // FR-SYNC-011: another tab replayed the queue.
  it('sends the held content when another tab empties the creation queue', async () => {
    const page = documentId('0190a000-0000-7000-8000-000000000232')
    const created = documentId('0190a000-0000-7000-8000-000000000233')
    queueDocumentMutation({ kind: 'create', id: created, properties: {} })
    try {
      const { transport } = await subscribedWithPending(page)
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(transport.binaryFrames()).toHaveLength(0)

      removeDocumentMutation(created)
      window.dispatchEvent(
        new StorageEvent('storage', { key: DOCUMENT_MUTATIONS_STORAGE_KEY }),
      )

      await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))
    } finally {
      removeDocumentMutation(created)
    }
  })

  it('replays a pending offline update when write access is still present', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000210')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(indexId, newUpdateKey(), rename.update)

    open(
      new DocumentSocket(indexId, { kind: 'stream' }, {
        canWrite: () => true,
      }),
    )

    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: indexId,
      scope: 'stream',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(indexId, rename.initial))

    await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))
    const [frame] = transport.binaryFrames()
    expect([...frame.subarray(0, 16)]).toEqual([...documentIdBytes(indexId)])
    expect([...frame.subarray(16)]).toEqual([...rename.update])
  })

  // FR-SESSION-020
  it("holds the device owner's pending updates until the app enables replay", async () => {
    setReplayEnabled(false)
    const indexId = documentId('0190a000-0000-7000-8000-000000000213')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(indexId, newUpdateKey(), rename.update)

    // The transport carries whichever account signed in last; nothing of the
    // owner's is sent before that account is confirmed.
    const socket = open(
      new DocumentSocket(indexId, { kind: 'stream' }, {
        canWrite: () => true,
      }),
    )
    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: indexId,
      scope: 'stream',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(indexId, rename.initial))

    await vi.waitFor(() => expect(socket.hasInitialState()).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(transport.binaryFrames()).toHaveLength(0)
    expect(await readPendingUpdates(indexId)).toHaveLength(1)

    setReplayEnabled(true)
    expect(await socket.replayPendingWhenSubscribed()).toBe(true)
    await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))
    const [frame] = transport.binaryFrames()
    expect([...frame.subarray(16)]).toEqual([...rename.update])
  })

  it('holds queued offline updates when the fresh access snapshot is read-only', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000211')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(indexId, newUpdateKey(), rename.update)

    // The client reconnects with a pending edit from when it had write
    // access, but the socket now reports the authoritative read-only grant.
    const socket = open(
      new DocumentSocket(indexId, { kind: 'stream' }, {
        canWrite: () => false,
      }),
    )

    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: indexId,
      scope: 'stream',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(indexId, rename.initial))

    await vi.waitFor(() => expect(socket.hasInitialState()).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(transport.binaryFrames()).toHaveLength(0)
    // The edit stays durable so it can sync if write access is restored; it is
    // not silently replayed under an outdated authorization decision.
    expect(await readPendingUpdates(indexId)).toHaveLength(1)
  })

  it('surfaces a rejected stale write and drops the document subscription', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000212')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const errors: string[] = []
    const statuses: string[] = []
    const socket = open(
      new DocumentSocket(indexId, { kind: 'stream' }, {
        canWrite: () => true,
        onError(message) {
          errors.push(message)
        },
        onStatus(status, detail) {
          statuses.push(`${status}:${detail ?? ''}`)
        },
      }),
    )

    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: indexId,
      scope: 'stream',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(indexId, rename.initial))
    await vi.waitFor(() => expect(socket.hasInitialState()).toBe(true))

    socket.sendUpdate(rename.update)
    await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))

    transport.receiveJSON({
      type: 'error',
      document_id: indexId,
      message: 'Forbidden',
    })

    await vi.waitFor(() => {
      expect(errors).toContain('Forbidden')
      expect(
        statuses.some(
          (status) =>
            status === 'closed:The document is no longer available',
        ),
      ).toBe(true)
    })
  })

  it('does not send updates for read-only subscriptions', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000207')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const socket = open(
      new DocumentSocket(indexId, { kind: 'stream' }, {
        canWrite: () => false,
      }),
    )

    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: indexId,
      scope: 'stream',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(indexId, rename.initial))
    await vi.waitFor(() => expect(socket.hasInitialState()).toBe(true))

    socket.sendUpdate(rename.update)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(transport.binaryFrames()).toHaveLength(0)
  })
})

function folderName(snapshot: Awaited<ReturnType<typeof snapshotFromState>>): string {
  const raw = snapshot.sections.tree
  if (typeof raw !== 'string') return ''
  return indexTreeOf(JSON.parse(raw)).nodes[0]?.children?.[0]?.name ?? ''
}

function structureOf(
  snapshot: Awaited<ReturnType<typeof snapshotFromState>>,
): string {
  const raw = snapshot.sections.tree
  if (typeof raw !== 'string') return ''
  return treeStructureKey(indexTreeOf(JSON.parse(raw)).nodes)
}

async function mergeStates(left: Uint8Array, right: Uint8Array): Promise<Uint8Array> {
  const { WasmCrdtDocument } = await import('./wasm')
  const document = new WasmCrdtDocument()
  document.loadSnapshot(left)
  document.applyUpdate(right)
  return document.encodeState()
}
