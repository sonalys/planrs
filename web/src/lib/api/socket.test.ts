import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  sentCommands,
  sentUpdates,
  serverFrameEvent,
  updateFrameEvent,
} from '@/test/wireFrames'

// The size limit, scaled down so a test can go over it with a real update.
vi.mock('./chunks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chunks')>()),
  MAX_UPDATE_SIZE: 4096,
}))
import { chunkFrames } from './chunks'
import { documentId, newDocumentId } from '@/lib/models/ids'
import { decodeClientFrame } from '@/test/wireCodec'
import type { ClientMessage } from './wire'
import {
  discardUpdatesRequiring,
  DOCUMENT_UNAVAILABLE,
  DocumentSocket,
  documentSynced,
  onDocumentUpdatesSynced,
  onUpdatesRefused,
  markTransportOffline,
  markTransportOnline,
  replayDevicePendingUpdates,
  replayPendingContent,
  setReplayEnabled,
  type SocketHandlers,
  subscribeConnectionStatus,
  type UpdateOutcome,
  type UpdatesRefused,
  updateOutcome,
} from './socket'
import { initWasm, parseSnapshot, updateId, WasmCrdtDocument } from './wasm'
import { referenceSection, type PageReference } from '@/lib/models/page/references'
import {
  cacheDocumentInitial,
  cacheLocalUpdate,
  discardForRollback,
  DOCUMENT_MUTATIONS_STORAGE_KEY,
  newUpdateKey,
  queueDocumentMutation,
  removeDocumentMutation,
  readCachedState,
  readPendingUpdates,
  readRollbackMarker,
  snapshotFromState as snapshotOfDocument,
} from './offline'
import { indexTreeOf, indexStateWithFolder } from '@/test/crdtFixtures'
import { renameResolvedFolders, treeStructureKey } from '@/lib/models/workspace/indexTree'
import { resolveFolderTree } from '@/lib/models/workspace/folders'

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
  readonly sent: unknown[] = []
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

  /** A copy, as `WebSocket.send` takes one: the view it gets is reused. */
  send(data: unknown): void {
    this.sent.push(data instanceof Uint8Array ? data.slice() : data)
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.(
      new CloseEvent('close', { code: 1000, reason: 'client closed' }),
    )
  }

  receiveJSON(message: { type: string } & Record<string, unknown>): void {
    this.onmessage?.(serverFrameEvent(message))
  }

  /** Several messages in one frame (FR-WS-004). */
  receiveFrame(
    ...messages: Array<{ type: string } & Record<string, unknown>>
  ): void {
    this.onmessage?.(serverFrameEvent(...messages))
  }

  receiveBinary(frame: ArrayBuffer): void {
    this.onmessage?.(updateFrameEvent(frame))
  }

  jsonMessages(): Array<Record<string, unknown>> {
    return sentCommands(this.sent)
  }

  binaryFrames(): Uint8Array[] {
    return sentUpdates(this.sent)
  }

  private readonly answered = new Map<string, number>()

  /**
   * FR-COLLAB-018: the update id of the oldest update of the document this
   * fake server has not answered yet, computed from its bytes as the real
   * server does. It answers in the order it received the updates.
   */
  nextUpdateId(id: string): string {
    const prefix = [...documentIdBytes(id)].join()
    const frames = this.binaryFrames().filter(
      (frame) => [...frame.subarray(0, 16)].join() === prefix,
    )
    const answered = this.answered.get(id) ?? 0
    const frame = frames[answered]
    if (!frame) throw new Error('no update of the document awaits an answer')
    this.answered.set(id, answered + 1)
    return updateId(frame.subarray(16))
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
  await vi.waitFor(() =>
    expect(FakeWebSocket.instances.length).toBeGreaterThan(0),
  )
  const socket = FakeWebSocket.instances.at(-1)
  if (!socket) throw new Error('WebSocket was not created')
  await vi.waitFor(() => expect(socket.readyState).toBe(FakeWebSocket.OPEN))
  return socket
}

async function subscriptions(
  socket: FakeWebSocket,
): Promise<Array<Record<string, unknown>>> {
  await vi.waitFor(() => {
    expect(
      socket.jsonMessages().some((message) => message.type === 'subscribe'),
    ).toBe(true)
  })
  return socket.jsonMessages().filter((message) => message.type === 'subscribe')
}

function titlePageReference(id: ReturnType<typeof documentId>): PageReference {
  return { id, section: null, property: null }
}


/** A snapshot of the index documents these tests use, none of them a page. */
function snapshotFromState(state: Uint8Array) {
  return snapshotOfDocument(state, 'index')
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
        state_vector: new Uint8Array(),
      },
      {
        type: 'subscribe',
        document_id: propertyTarget,
        mode: { kind: 'sections', sections: ['properties'] },
        state_vector: new Uint8Array(),
      },
      {
        type: 'subscribe',
        document_id: sectionTarget,
        mode: { kind: 'sections', sections: ['overview'] },
        state_vector: new Uint8Array(),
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
        state_vector: new Uint8Array(),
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
    expect(folderName(await snapshotFromState(initialStates[0]))).toBe(
      'Projects',
    )

    transport.receiveBinary(binaryFrame(indexId, rename.renamed))
    await vi.waitFor(() => expect(updates).toHaveLength(1))

    const replica = await snapshotFromState(initialStates[0])
    const merged = await snapshotFromState(
      await mergeStates(initialStates[0], updates[0]),
    )
    expect(folderName(replica)).toBe('Projects')
    expect(folderName(merged)).toBe('Programs')
    expect(structureOf(replica)).toBe(structureOf(merged))

    const before = resolveFolderTree(indexTreeOf(replica).nodes, [])
    const afterTree = indexTreeOf(merged)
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
      new DocumentSocket(
        target,
        { kind: 'document' },
        {
          canWrite: () => true,
          onInitial() {
            initialized += 1
          },
          onUpdate(_update, event) {
            events.push(event)
          },
        },
      ),
    )

    const transport = await openedSocket()
    expect(await subscriptions(transport)).toEqual([
      {
        type: 'subscribe',
        document_id: target,
        mode: { kind: 'document' },
        state_vector: new Uint8Array(),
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
      new DocumentSocket(
        target,
        { kind: 'document' },
        {
          canWrite: () => true,
          onInitial(state) {
            initials.push(state)
          },
          onUpdate(update) {
            updates.push(update)
          },
        },
      ),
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
      new DocumentSocket(
        target,
        { kind: 'stream' },
        {
          onUpdate(update) {
            updates.push(update)
          },
        },
      ),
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
      expect(snapshot.properties.title).toBe('planrs')
      expect(folderName(snapshot)).toBe('Programs')
    }
    expect(updates).toEqual([])
    // Nor did it replace what this device keeps of the document.
    const cached = await readCachedState(target)
    if (!cached) throw new Error('the document is not cached')
    expect((await snapshotFromState(cached)).properties.title).toBe('planrs')
  })

  it('sends folder rename updates as binary index document updates', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000206')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const socket = open(
      new DocumentSocket(
        indexId,
        { kind: 'stream' },
        {
          canWrite: () => true,
        },
      ),
    )

    const transport = await openedSocket()
    expect(await subscriptions(transport)).toEqual([
      {
        type: 'subscribe',
        document_id: indexId,
        mode: { kind: 'stream' },
        state_vector: new Uint8Array(),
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
    // FR-WS-006: as raw bytes, not text.
    socket.sendAwareness(new Uint8Array([5, 6, 7]))
    await vi.waitFor(() => {
      expect(transport.jsonMessages().at(-1)).toEqual({
        type: 'awareness',
        document_id: target,
        update: new Uint8Array([5, 6, 7]),
      })
    })
    expect(transport.sent.every((data) => typeof data !== 'string')).toBe(true)
  })

  // FR-WS-004
  it('handles the messages of one frame in order', async () => {
    const target = documentId('0190a000-0000-7000-8000-000000000209')
    const states: Uint8Array[] = []
    const events: number[] = []
    open(
      new DocumentSocket(
        target,
        { kind: 'document' },
        {
          onInitial(state) {
            states.push(state)
          },
          onUpdate(_update, event) {
            if (event) events.push(event.id)
          },
        },
      ),
    )
    const transport = await openedSocket()
    await subscriptions(transport)
    const doc = new Y.Doc()
    doc.getMap('map:properties').set('title', 'First')
    const state = Y.encodeStateAsUpdate(doc)
    // The acknowledgement and the first state share a frame (FR-WS-008).
    transport.receiveFrame(
      {
        type: 'subscribed',
        document_id: target,
        scope: 'document',
        last_event_id: 1,
      },
      { type: 'update', document_id: target, payload: state },
    )
    await vi.waitFor(() => expect(states).toHaveLength(1))
    // An event and the update it announces share a frame (FR-WS-009).
    const before = Y.encodeStateVector(doc)
    doc.getMap('map:properties').set('title', 'Second')
    transport.receiveFrame(
      { type: 'document_event', document_id: target, id: 2, resync: false },
      {
        type: 'update',
        document_id: target,
        payload: Y.encodeStateAsUpdate(doc, before),
      },
    )
    await vi.waitFor(() => expect(events).toEqual([2]))
  })

  // FR-WS-011
  it('reports a frame it cannot read and handles none of its messages', async () => {
    const target = documentId('0190a000-0000-7000-8000-00000000020b')
    const errors: string[] = []
    const subscribed: string[] = []
    open(
      new DocumentSocket(
        target,
        { kind: 'stream' },
        {
          onError(message) {
            errors.push(message)
          },
          onSubscribed(scope) {
            subscribed.push(scope)
          },
        },
      ),
    )
    const transport = await openedSocket()
    await subscriptions(transport)
    const event = serverFrameEvent({
      type: 'subscribed',
      document_id: target,
      scope: 'stream',
      last_event_id: 1,
    })
    // A readable acknowledgement, then a message cut short.
    const frame = new Uint8Array(event.data as ArrayBuffer)
    const truncated = new Uint8Array(frame.length + 3)
    truncated.set(frame)
    truncated.set([7, 1, 2], frame.length)
    transport.onmessage?.(
      new MessageEvent('message', { data: truncated.buffer }),
    )
    await vi.waitFor(() => expect(errors).toHaveLength(1))
    expect(subscribed).toEqual([])
  })

  // FR-WS-004, FR-WS-008, FR-WS-012, FR-COLLAB-016
  it('installs the state that shares a frame with an acknowledgement whose subscriber failed', async () => {
    const target = documentId('0190a000-0000-7000-8000-00000000020a')
    const states: Uint8Array[] = []
    const failure = vi.spyOn(console, 'error').mockImplementation(() => {})
    open(
      new DocumentSocket(
        target,
        { kind: 'stream' },
        {
          onSubscribed() {
            throw new Error('subscriber failed')
          },
          onInitial(state) {
            states.push(state)
          },
        },
      ),
    )
    const transport = await openedSocket()
    await subscriptions(transport)
    const doc = new Y.Doc()
    doc.getMap('map:properties').set('title', 'State')
    transport.receiveFrame(
      {
        type: 'subscribed',
        document_id: target,
        scope: 'stream',
        last_event_id: 1,
      },
      {
        type: 'update',
        document_id: target,
        payload: Y.encodeStateAsUpdate(doc),
      },
    )
    await vi.waitFor(() => expect(states).toHaveLength(1))
    expect(failure).toHaveBeenCalledOnce()
    failure.mockRestore()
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
      new DocumentSocket(
        id,
        { kind: 'stream' },
        {
          canWrite: () => true,
          onStatus: (status) => statuses.push(status),
        },
      ),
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
      new DocumentSocket(
        indexId,
        { kind: 'stream' },
        {
          canWrite: () => true,
        },
      ),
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

  // FR-IMAGE-063: notify once all replayed offline updates are acknowledged,
  // and stay quiet on normal live online edits.
  it('notifies onDocumentUpdatesSynced only after replayed offline updates ack', async () => {
    const page = documentId('0190a000-0000-7000-8000-000000000219')
    const synced: string[] = []
    const unsubscribe = onDocumentUpdatesSynced((id) => synced.push(id))
    try {
      const { socket, transport, rename } = await subscribedWithPending(page)
      await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))
      expect(synced).toEqual([])

      transport.receiveJSON({
        type: 'update_ack',
        document_id: page,
        update_id: transport.nextUpdateId(page),
      })
      await vi.waitFor(() => expect(synced).toEqual([page]))

      // A live online edit afterwards does not fire onDocumentUpdatesSynced.
      const liveDoc = new Y.Doc()
      Y.applyUpdate(liveDoc, rename.initial)
      const before = Y.encodeStateVector(liveDoc)
      liveDoc.getMap('map:properties').set('title', 'Live edit')
      socket.sendUpdate(Y.encodeStateAsUpdate(liveDoc, before))
      await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(2))
      transport.receiveJSON({
        type: 'update_ack',
        document_id: page,
        update_id: transport.nextUpdateId(page),
      })
      await vi.waitFor(async () =>
        expect(await readPendingUpdates(page)).toHaveLength(0),
      )
      expect(synced).toEqual([page])
    } finally {
      unsubscribe()
    }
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
      new DocumentSocket(
        indexId,
        { kind: 'stream' },
        {
          canWrite: () => true,
        },
      ),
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

  /** The subscribe messages the fake server got for one document. */
  function subscribesFor(transport: FakeWebSocket, id: string): number {
    return transport
      .jsonMessages()
      .filter(
        (message) => message.type === 'subscribe' && message.document_id === id,
      ).length
  }

  // FR-SYNC-041, FR-SYNC-037: an edit held on the device is sent when the
  // document is next subscribed, whatever the device now believes about its
  // write access; the server's answer settles it.
  it('sends a queued offline update when the fresh access snapshot is read-only, and drops it when the server refuses it', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000211')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const key = newUpdateKey()
    await cacheLocalUpdate(indexId, key, rename.update)
    let shown: Uint8Array | null = null
    let resets = 0

    // The client reconnects with a pending edit from when it had write
    // access, but the socket now reports the authoritative read-only grant.
    const socket = open(
      new DocumentSocket(
        indexId,
        { kind: 'stream' },
        {
          canWrite: () => false,
          onInitial(state) {
            shown = state
          },
          onReset(state) {
            shown = state
            resets += 1
          },
        },
      ),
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

    // The edit is sent: only the server can say it is no longer allowed.
    await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))
    expect([...(transport.binaryFrames()[0]?.subarray(16) ?? [])]).toEqual([
      ...rename.update,
    ])

    // It is not: the edit leaves the device at once...
    transport.receiveJSON({
      type: 'update_rejected',
      document_id: indexId,
      update_id: transport.nextUpdateId(indexId),
      message: 'Forbidden',
      retry: false,
    })
    // ...and the view converges to the server's state in the same frame,
    // from the confirmed state this tab holds.
    expect(resets).toBe(1)
    expect(await updateOutcome(key)).toBe('refused')
    await vi.waitFor(async () =>
      expect(await readPendingUpdates(indexId)).toEqual([]),
    )
    if (!shown) throw new Error('nothing was shown')
    expect(folderName(await snapshotFromState(shown))).toBe('Projects')
    expect(transport.binaryFrames()).toHaveLength(1)
    expect(subscribesFor(transport, indexId)).toBe(1)
  })

  // FR-COLLAB-018, FR-SYNC-037: a stale write is answered with
  // `update_rejected`; the member is told, the write is rolled back, and the
  // document's subscription stays open.
  it('surfaces a refused stale write, rolls it back, and keeps the document subscribed', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000212')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const statuses: string[] = []
    const refused: string[] = []
    const stop = onUpdatesRefused((event) => refused.push(event.message))
    let resets = 0
    const socket = open(
      new DocumentSocket(
        indexId,
        { kind: 'stream' },
        {
          canWrite: () => true,
          onStatus(status, detail) {
            statuses.push(`${status}:${detail ?? ''}`)
          },
          onReset() {
            resets += 1
          },
        },
      ),
    )
    try {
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

      const key = socket.sendUpdate(rename.update)
      await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))

      transport.receiveJSON({
        type: 'update_rejected',
        document_id: indexId,
        update_id: transport.nextUpdateId(indexId),
        message: 'Forbidden',
        retry: false,
      })

      expect(resets).toBe(1)
      expect(await updateOutcome(key ?? '')).toBe('refused')
      await vi.waitFor(() => expect(refused).toEqual(['Forbidden']))
      expect(subscribesFor(transport, indexId)).toBe(1)
      expect(statuses).not.toContain(`closed:${DOCUMENT_UNAVAILABLE}`)
      expect(socket.hasInitialState()).toBe(true)
    } finally {
      stop()
    }
  })

  it('does not send updates for read-only subscriptions', async () => {
    const indexId = documentId('0190a000-0000-7000-8000-000000000207')
    const rename = await indexStateWithFolder('Projects', 'Programs')
    const socket = open(
      new DocumentSocket(
        indexId,
        { kind: 'stream' },
        {
          canWrite: () => false,
        },
      ),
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

function folderName(
  snapshot: Awaited<ReturnType<typeof snapshotFromState>>,
): string {
  return indexTreeOf(snapshot).nodes[0]?.children?.[0]?.name ?? ''
}

function structureOf(
  snapshot: Awaited<ReturnType<typeof snapshotFromState>>,
): string {
  return treeStructureKey(indexTreeOf(snapshot).nodes)
}

async function mergeStates(
  left: Uint8Array,
  right: Uint8Array,
): Promise<Uint8Array> {
  const { WasmCrdtDocument } = await import('./wasm')
  const document = new WasmCrdtDocument()
  document.loadSnapshot(left)
  document.applyUpdate(right)
  return document.encodeState()
}

/*
 * DR-0051: every update a connection sends gets one answer, in order
 * (FR-COLLAB-018). The device keeps an update until its durable answer
 * (FR-SYNC-035), keeps and resends one refused with `retry` (FR-SYNC-036),
 * and rolls the document back to the server's state when one is refused
 * finally (FR-SYNC-037). Local edits show at once in every view of the
 * document, and the server's projections never show it as it was before
 * an edit it has not answered (FR-SYNC-039).
 */
describe('update answers', () => {
  const tracked: DocumentSocket[] = []
  const stops: Array<() => void> = []

  function open(socket: DocumentSocket): DocumentSocket {
    tracked.push(socket)
    socket.connect()
    return socket
  }

  beforeEach(async () => {
    await initWasm()
    FakeWebSocket.instances = []
    vi.stubGlobal('WebSocket', FakeWebSocket)
    setReplayEnabled(true)
  })

  afterEach(() => {
    vi.useRealTimers()
    for (const stop of stops.splice(0)) stop()
    for (const socket of tracked.splice(0)) socket.close()
    vi.unstubAllGlobals()
  })

  const FIRST_BLOCK = '0190b000-0000-7000-8000-0000000000a1'
  const SECOND_BLOCK = '0190b000-0000-7000-8000-0000000000a2'
  const LOCAL_BLOCK = '0190b000-0000-7000-8000-0000000000a3'
  const REMOTE_BLOCK = '0190b000-0000-7000-8000-0000000000a4'

  function block(id: string, value: string): Record<string, unknown> {
    return { id, type: 'text', value }
  }

  /** State A: a title and two text blocks. */
  function stateA(): Uint8Array {
    const document = new WasmCrdtDocument()
    document.setPageBlocks(
      JSON.stringify([
        block(FIRST_BLOCK, 'First'),
        block(SECOND_BLOCK, 'Second'),
      ]),
    )
    document.setProperty('title', JSON.stringify('A'))
    return document.encodeState()
  }

  function copyOf(state: Uint8Array): WasmCrdtDocument {
    const document = new WasmCrdtDocument()
    document.loadSnapshot(state)
    return document
  }

  /** What a member sees of a document: its properties and its blocks. */
  function contentOf(document: WasmCrdtDocument) {
    const snapshot = parseSnapshot(document)
    return {
      properties: snapshot.properties,
      blocks: (
        (snapshot.blocks ?? []) as unknown as Array<{
          id: string
          value: string
        }>
      ).map((entry) => `${entry.id.slice(-2)}:${entry.value}`),
    }
  }

  /** The client an update adds items for (FR-COLLAB-018 ids name it). */
  function clientOf(update: Uint8Array): string {
    return updateId(update).split(':')[0] ?? ''
  }

  /** Whether a server holding `state` can apply `update` whole. */
  function acceptedOn(state: Uint8Array, update: Uint8Array): boolean {
    const document = new Y.Doc()
    Y.applyUpdate(document, state)
    Y.applyUpdate(document, update)
    const accepted = document.store.pendingStructs === null
    document.destroy()
    return accepted
  }

  /** A subscriber that keeps the document as the page or a replica does. */
  function holder() {
    const state = {
      doc: null as WasmCrdtDocument | null,
      resets: 0,
      events: [] as Array<number | null>,
      statuses: [] as string[],
    }
    const handlers: SocketHandlers = {
      canWrite: () => true,
      onInitial: (initial) => {
        state.doc = copyOf(initial)
      },
      onUpdate: (update, event) => {
        state.doc?.applyUpdate(update)
        state.events.push(event?.id ?? null)
      },
      onReset: (reset) => {
        state.doc = copyOf(reset)
        state.resets += 1
      },
      onStatus: (status, detail) => {
        state.statuses.push(`${status}:${detail ?? ''}`)
      },
    }
    return { state, handlers }
  }

  function subscribeCount(transport: FakeWebSocket, id: string): number {
    return transport
      .jsonMessages()
      .filter(
        (message) => message.type === 'subscribe' && message.document_id === id,
      ).length
  }

  /**
   * The server acknowledges a subscription; with `since`, the state that
   * follows holds only what its state vector lacked (FR-COLLAB-023).
   */
  function acknowledge(
    transport: FakeWebSocket,
    id: string,
    scope: string,
    since = false,
  ): void {
    transport.receiveJSON({
      type: 'subscribed',
      document_id: id,
      scope,
      last_event_id: 0,
      since,
    })
  }

  /** The state vector each subscription of the document named, in order. */
  function sentStateVectors(
    transport: FakeWebSocket,
    id: string,
  ): Uint8Array[] {
    return transport
      .jsonMessages()
      .filter(
        (message) => message.type === 'subscribe' && message.document_id === id,
      )
      .map((message) => message.state_vector as Uint8Array)
  }

  let eventId = 100

  /** An update another member made, as the server relays it. */
  function relay(
    transport: FakeWebSocket,
    id: string,
    update: Uint8Array,
  ): void {
    eventId += 1
    transport.receiveJSON({
      type: 'document_event',
      document_id: id,
      id: eventId,
      resync: false,
    })
    transport.receiveBinary(binaryFrame(id, update))
  }

  /** Stores the oldest unanswered update of the document, or `updateId`. */
  function ack(transport: FakeWebSocket, id: string, update_id?: string): void {
    eventId += 1
    transport.receiveJSON({
      type: 'update_ack',
      document_id: id,
      update_id: update_id ?? transport.nextUpdateId(id),
      id: eventId,
    })
  }

  /** Refuses the oldest unanswered update of the document, or `updateId`. */
  function reject(
    transport: FakeWebSocket,
    id: string,
    retry: boolean,
    update_id?: string,
  ): void {
    transport.receiveJSON({
      type: 'update_rejected',
      document_id: id,
      update_id: update_id ?? transport.nextUpdateId(id),
      message: retry ? 'Could not store the update' : 'Forbidden',
      retry,
    })
  }

  async function pendingKeys(id: string): Promise<string[]> {
    return (await readPendingUpdates(id)).map((entry) => entry.key)
  }

  /** The outcome, or `pending` when none is known yet. */
  function outcomeNow(key: string | null): Promise<UpdateOutcome | 'pending'> {
    if (!key) throw new Error('nothing was stored')
    return Promise.race([
      updateOutcome(key),
      new Promise<'pending'>((resolve) =>
        setTimeout(() => resolve('pending'), 20),
      ),
    ])
  }

  /** A stream socket holding state A, subscribed on the fake server. */
  async function streamWithStateA(id: ReturnType<typeof documentId>) {
    const writer = holder()
    const socket = open(
      new DocumentSocket(id, { kind: 'stream' }, writer.handlers),
    )
    const transport = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))
    acknowledge(transport, id, 'stream')
    transport.receiveBinary(binaryFrame(id, stateA()))
    await vi.waitFor(() => expect(socket.canReplay()).toBe(true))
    const doc = writer.state.doc
    if (!doc) throw new Error('the state was not installed')
    return { socket, transport, writer, doc }
  }

  // FR-COLLAB-018
  it('settles exactly the update each answer names, in whatever order the answers come', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000301')
    const { socket, transport, doc } = await streamWithStateA(id)

    const updates = [
      doc.setProperty('one', '1'),
      doc.setProperty('two', '2'),
      doc.setProperty('three', '3'),
    ]
    const [first, second, third] = updates.map((update) =>
      socket.sendUpdate(update),
    )
    const [firstId, secondId, thirdId] = updates.map((update) =>
      updateId(update),
    )
    expect(new Set([firstId, secondId, thirdId]).size).toBe(3)
    expect(transport.binaryFrames()).toHaveLength(3)
    await vi.waitFor(async () => expect(await pendingKeys(id)).toHaveLength(3))

    // The third is stored before the first is refused for now.
    ack(transport, id, thirdId)
    reject(transport, id, true, firstId)
    ack(transport, id, secondId)

    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([first]))
    expect(await outcomeNow(second)).toBe('stored')
    expect(await outcomeNow(third)).toBe('stored')
    expect(await outcomeNow(first)).toBe('pending')
  })

  // FR-COLLAB-018
  it('ignores an answer naming an update this connection does not await', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000323')
    const { socket, transport, doc } = await streamWithStateA(id)
    const key = socket.sendUpdate(doc.setProperty('kept', '1'))
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([key]))

    // Answers for updates it never sent, or sent on an earlier connection.
    ack(transport, id, '424242:0-1')
    reject(transport, id, false, 'h:0123456789abcdef')
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(await pendingKeys(id)).toEqual([key])
    expect(await outcomeNow(key)).toBe('pending')
    expect(subscribeCount(transport, id)).toBe(1)
    ack(transport, id)
    expect(await updateOutcome(key ?? '')).toBe('stored')
  })

  // FR-COLLAB-018: an update that only deletes adds no items; it is named by
  // the hash of its bytes.
  it('matches an update that only deletes by its hash id', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000324')
    const { socket, transport, doc } = await streamWithStateA(id)
    const removed = doc.removeProperty('title')
    expect(updateId(removed)).toMatch(/^h:[0-9a-f]{16}$/)
    const key = socket.sendUpdate(removed)

    ack(transport, id)

    expect(await updateOutcome(key ?? '')).toBe('stored')
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
  })

  // FR-COLLAB-018: the device refuses an update over the size limit itself,
  // finally, without sending it.
  it('refuses an update over the size limit without sending it', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000325')
    const { socket, transport, writer, doc } = await streamWithStateA(id)
    const tooLarge = doc.setProperty('notes', JSON.stringify('x'.repeat(5_000)))
    expect(tooLarge.length).toBeGreaterThan(4096)

    const key = socket.sendUpdate(tooLarge)

    expect(transport.binaryFrames()).toHaveLength(0)
    expect(await updateOutcome(key ?? '')).toBe('refused')
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    // Rolled back like any final refusal: at once, from the confirmed state.
    expect(writer.state.resets).toBe(1)
    expect(contentOf(writer.state.doc ?? doc).properties.notes).toBeUndefined()
    expect(subscribeCount(transport, id)).toBe(1)
  })

  // FR-SYNC-035
  it('keeps an update until its answer and sends it again after a reconnect', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000302')
    const { socket, transport, doc } = await streamWithStateA(id)
    const update = doc.setProperty('kept', '"yes"')
    const key = socket.sendUpdate(update)
    expect(transport.binaryFrames()).toHaveLength(1)

    // The connection drops before the answer.
    transport.close()
    expect(await pendingKeys(id)).toEqual([key])
    expect(await outcomeNow(key)).toBe('pending')

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), {
      timeout: 4_000,
    })
    const next = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(next, id)).toBe(1))
    acknowledge(next, id, 'stream')
    next.receiveBinary(binaryFrame(id, stateA()))

    await vi.waitFor(() => expect(next.binaryFrames()).toHaveLength(1))
    expect([...(next.binaryFrames()[0]?.subarray(16) ?? [])]).toEqual([
      ...update,
    ])
    ack(next, id)
    expect(await updateOutcome(key ?? '')).toBe('stored')
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
  })

  // FR-SYNC-036
  it('keeps an update refused with retry, shows it, and sends it again later', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000303')
    const { socket, transport, writer, doc } = await streamWithStateA(id)
    const update = doc.setProperty('retried', '"yes"')
    const key = socket.sendUpdate(update)
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([key]))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    reject(transport, id, true)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(transport.binaryFrames()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()

    await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(2))
    expect([...(transport.binaryFrames()[1]?.subarray(16) ?? [])]).toEqual([
      ...update,
    ])
    // Nothing was undone: no new subscription, no reset, the edit shown.
    expect(subscribeCount(transport, id)).toBe(1)
    expect(writer.state.resets).toBe(0)
    expect(contentOf(doc).properties.retried).toBe('yes')
    expect(await pendingKeys(id)).toEqual([key])

    ack(transport, id)
    expect(await updateOutcome(key ?? '')).toBe('stored')
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
  })

  interface RejectionCase {
    /** B and C insert into the same block list, and interleave there. */
    sameList?: boolean
    /** B0 is stored before B; B2 is written on top of B. */
    before?: boolean
    /** D arrives after the refusal. */
    after?: boolean
    /** The server relays C (and B0) once more after the reset. */
    echo?: boolean
  }

  /**
   * FR-SYNC-037: the device holds A, sends B, receives another member's C,
   * and then B is refused finally. Every view ends with A + C (+ D).
   */
  async function rejectAfterRemote(
    id: ReturnType<typeof documentId>,
    options: RejectionCase,
  ): Promise<void> {
    const A = stateA()
    const server = copyOf(A)
    const remote = copyOf(A)
    const refused: string[] = []
    stops.push(onUpdatesRefused((event) => refused.push(event.documentId)))

    const writer = holder()
    const page = holder()
    const sections: unknown[] = []
    const writing = open(
      new DocumentSocket(id, { kind: 'stream' }, writer.handlers),
    )
    open(new DocumentSocket(id, { kind: 'document' }, page.handlers))
    open(
      new DocumentSocket(
        id,
        { kind: 'sections', sections: ['properties'] },
        {
          canWrite: () => false,
          onSectionEvent: (event) => sections.push(event.value),
        },
      ),
    )
    const transport = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(3))
    acknowledge(transport, id, 'stream')
    acknowledge(transport, id, 'document')
    transport.receiveBinary(binaryFrame(id, A))
    acknowledge(transport, id, 'sections')
    await vi.waitFor(() => expect(writing.canReplay()).toBe(true))
    await vi.waitFor(() => expect(page.state.doc).not.toBeNull())
    const doc = writer.state.doc
    if (!doc) throw new Error('the state was not installed')

    let kept: string | null = null
    if (options.before) {
      const B0 = doc.setProperty('kept', '"B0"')
      kept = writing.sendUpdate(B0)
      server.applyUpdate(B0)
      ack(transport, id)
    }

    const B = Y.mergeUpdates([
      doc.setProperty('local', '"B"'),
      ...(options.sameList
        ? [doc.insertPageBlock(1, JSON.stringify(block(LOCAL_BLOCK, 'Local')))]
        : []),
    ])
    const refusedKey = writing.sendUpdate(B)
    // FR-SYNC-039: the other views show B at once, before any answer.
    expect(contentOf(page.state.doc ?? doc).properties.local).toBe('B')
    const later = options.before
      ? writing.sendUpdate(doc.setProperty('local', '"B2"'))
      : null

    const C = Y.mergeUpdates([
      remote.setProperty('remote', '"C"'),
      ...(options.sameList
        ? [
            remote.insertPageBlock(
              1,
              JSON.stringify(block(REMOTE_BLOCK, 'Remote')),
            ),
          ]
        : []),
    ])
    server.applyUpdate(C)
    relay(transport, id, C)
    expect(contentOf(doc).properties.remote).toBe('C')
    if (options.sameList) {
      expect(contentOf(doc).blocks).toHaveLength(4)
    }

    reject(transport, id, false)

    // In the frame the refusal arrives, from the confirmed state this tab
    // holds: every view shows what the server stored (A + C, and B0, whose
    // ack moved it there before any echo of it), and nothing of B or of
    // what was built on it. Nothing is asked of the server.
    const stored = contentOf(server)
    expect(stored.properties.local).toBeUndefined()
    expect(stored.properties.remote).toBe('C')
    if (options.before) expect(stored.properties.kept).toBe('B0')
    expect(stored.blocks).toEqual(
      options.sameList
        ? ['a1:First', 'a4:Remote', 'a2:Second']
        : ['a1:First', 'a2:Second'],
    )
    expect(writer.state.resets).toBe(1)
    expect(page.state.resets).toBe(1)
    expect(contentOf(writer.state.doc ?? doc)).toEqual(stored)
    expect(contentOf(page.state.doc ?? doc)).toEqual(stored)
    // The hub's replica: what a subscriber joining now starts from.
    const joined = open(new DocumentSocket(id, { kind: 'stream' }, {}))
    expect(contentOf(copyOf(await joined.waitForInitial()))).toEqual(stored)
    await vi.waitFor(() => expect(sections.at(-1)).toEqual(stored.properties))
    expect(subscribeCount(transport, id)).toBe(3)
    expect(await updateOutcome(refusedKey ?? '')).toBe('refused')
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    expect(refused).toEqual([id])
    // B2 reaches the server without B before it: refused for its missing
    // predecessors, it was discarded already and is not told again.
    if (later) {
      reject(transport, id, false)
      expect(await updateOutcome(later)).toBe('refused')
    }
    if (kept) expect(await updateOutcome(kept)).toBe('stored')

    // A rebuilt copy writes under a new client id, so its next edit cannot
    // collide with the clocks of B, and the server's state takes it.
    const rebuilt = writer.state.doc ?? doc
    const next = rebuilt.setProperty('next', '"E"')
    expect(clientOf(next)).not.toBe(clientOf(B))
    expect(acceptedOn(server.encodeState(), next)).toBe(true)
    expect(writing.sendUpdate(next)).not.toBeNull()
    server.applyUpdate(next)
    ack(transport, id)

    if (options.after) {
      const D = remote.setProperty('after', '"D"')
      server.applyUpdate(D)
      relay(transport, id, D)
    }
    const expected = contentOf(server)
    if (options.after) expect(expected.properties.after).toBe('D')
    expect(contentOf(writer.state.doc ?? doc)).toEqual(expected)
    expect(contentOf(page.state.doc ?? doc)).toEqual(expected)

    if (options.echo) {
      // Echoes of what the confirmed state holds change nothing.
      relay(transport, id, C)
      if (options.before) relay(transport, id, server.encodeState())
      expect(contentOf(writer.state.doc ?? doc)).toEqual(expected)
      expect(contentOf(page.state.doc ?? doc)).toEqual(expected)
    }
    await vi.waitFor(() => expect(sections.at(-1)).toEqual(expected.properties))
    expect(subscribeCount(transport, id)).toBe(3)
    // The subscriptions stayed open throughout, and were never closed.
    for (const statuses of [writer.state.statuses, page.state.statuses]) {
      expect(statuses).not.toContain(`closed:${DOCUMENT_UNAVAILABLE}`)
    }
    expect(refused).toEqual([id])
  }

  // FR-SYNC-037
  it('rolls back an update refused after a remote update arrived, keeping the remote one', async () => {
    await rejectAfterRemote(
      documentId('0190a000-0000-7000-8000-000000000304'),
      {},
    )
  })

  // FR-SYNC-037
  it('rolls back a refused update that interleaved with a remote one in the same list', async () => {
    await rejectAfterRemote(
      documentId('0190a000-0000-7000-8000-000000000305'),
      {
        sameList: true,
      },
    )
  })

  // FR-SYNC-037
  it('discards a later update made on top of the refused one and keeps an earlier stored one', async () => {
    await rejectAfterRemote(
      documentId('0190a000-0000-7000-8000-000000000306'),
      {
        before: true,
        sameList: true,
      },
    )
  })

  // FR-SYNC-037
  it('applies a remote update that arrives after the refusal as usual', async () => {
    await rejectAfterRemote(
      documentId('0190a000-0000-7000-8000-000000000307'),
      {
        after: true,
      },
    )
  })

  // FR-SYNC-037
  it('is not changed by the server relaying the remote update again after the reset', async () => {
    await rejectAfterRemote(
      documentId('0190a000-0000-7000-8000-000000000308'),
      {
        sameList: true,
        before: true,
        after: true,
        echo: true,
      },
    )
  })

  // FR-SYNC-035, FR-SYNC-037, FR-SYNC-041: the device made B on top of A, another member
  // made C, and this member lost write access before B reached the server.
  // B is still sent, because only the server's answer settles it, and its
  // refusal leaves exactly A + C.
  it('sends an update held through a loss of write access, and ends at A + C when it is refused', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000031a')
    const A = stateA()
    const B = copyOf(A).setProperty('local', '"B"')
    const key = newUpdateKey()
    await cacheLocalUpdate(id, key, B)
    const server = copyOf(A)
    server.setProperty('remote', '"C"')

    const page = holder()
    page.handlers.canWrite = () => false // read-only now
    open(new DocumentSocket(id, { kind: 'document' }, page.handlers))
    const transport = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))
    acknowledge(transport, id, 'document')
    transport.receiveBinary(binaryFrame(id, server.encodeState()))

    // While B waits for its answer the page shows A + B + C...
    await vi.waitFor(() => expect(page.state.doc).not.toBeNull())
    expect(
      contentOf(page.state.doc as WasmCrdtDocument).properties,
    ).toMatchObject({
      local: 'B',
      remote: 'C',
    })
    // ...and B goes to the server although this view may no longer write.
    await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))

    reject(transport, id, false)
    // At once, from the server's state this tab holds: no new subscription.
    expect(page.state.resets).toBe(1)
    expect(await updateOutcome(key)).toBe('refused')
    expect(subscribeCount(transport, id)).toBe(1)
    const shown = contentOf(page.state.doc as WasmCrdtDocument)
    expect(shown).toEqual(contentOf(server))
    expect(shown.properties.local).toBeUndefined()
    expect(shown.properties.remote).toBe('C')
    expect(await pendingKeys(id)).toEqual([])
  })

  // FR-COLLAB-018, FR-SYNC-037
  it('keeps the document subscribed when an update is refused', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000309')
    const { socket, transport, writer, doc } = await streamWithStateA(id)
    socket.sendUpdate(doc.setProperty('refused', '1'))
    reject(transport, id, false)
    expect(writer.state.resets).toBe(1)
    expect(subscribeCount(transport, id)).toBe(1)

    // Updates keep arriving and writes keep going out.
    const other = copyOf(stateA())
    relay(transport, id, other.setProperty('remote', '"C"'))
    expect(contentOf(writer.state.doc ?? doc).properties.remote).toBe('C')
    socket.sendUpdate((writer.state.doc ?? doc).setProperty('next', '1'))
    expect(transport.binaryFrames()).toHaveLength(2)
    expect(writer.state.statuses).not.toContain(
      `closed:${DOCUMENT_UNAVAILABLE}`,
    )
  })

  // FR-SYNC-040
  it('refuses every pending update of a document whose subscription the server refuses', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000030a')
    const kept = documentId('0190a000-0000-7000-8000-00000000030b')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const first = newUpdateKey()
    const second = newUpdateKey()
    await cacheLocalUpdate(id, first, update)
    await cacheLocalUpdate(id, second, update)
    const unrelated = newUpdateKey()
    await cacheLocalUpdate(kept, unrelated, update)
    const refused: UpdatesRefused[] = []
    stops.push(onUpdatesRefused((event) => refused.push(event)))
    const statuses: string[] = []
    open(new DocumentSocket(kept, { kind: 'stream' }, {}))
    const dropped = open(
      new DocumentSocket(
        id,
        { kind: 'stream' },
        {
          onStatus: (status, detail) =>
            statuses.push(`${status}:${detail ?? ''}`),
        },
      ),
    )
    const transport = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))

    // Moved to the trash meanwhile: the server will store none of it.
    transport.receiveJSON({
      type: 'error',
      document_id: id,
      message: 'Document not found',
    })

    expect(await updateOutcome(first)).toBe('refused')
    expect(await updateOutcome(second)).toBe('refused')
    expect(await pendingKeys(id)).toEqual([])
    expect(await pendingKeys(kept)).toEqual([unrelated])
    expect(refused).toEqual([
      { documentId: id, message: 'Document not found', keys: [first, second] },
    ])
    expect(statuses).toContain(`closed:${DOCUMENT_UNAVAILABLE}`)
    // Nothing written to the dropped document is stored any more.
    expect(dropped.sendUpdate(update)).toBeNull()
    expect(await pendingKeys(id)).toEqual([])

    // An ended session says nothing about the updates.
    transport.receiveJSON({
      type: 'error',
      document_id: kept,
      message: 'Authentication required',
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(await pendingKeys(kept)).toEqual([unrelated])
    expect(refused).toHaveLength(1)
  })

  // FR-SYNC-040
  it('keeps the pending updates when an error answers a command, not the subscription', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000030d')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const key = newUpdateKey()
    await cacheLocalUpdate(id, key, update)
    const refused: UpdatesRefused[] = []
    stops.push(onUpdatesRefused((event) => refused.push(event)))
    open(new DocumentSocket(id, { kind: 'stream' }, {}))
    const transport = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))
    acknowledge(transport, id, 'stream')

    for (const message of ['Document not found', 'Forbidden']) {
      transport.receiveJSON({ type: 'error', document_id: id, message })
    }
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(await pendingKeys(id)).toEqual([key])
    expect(await outcomeNow(key)).toBe('pending')
    expect(refused).toEqual([])
    expect(await readRollbackMarker(id)).toBeNull()
  })

  /** The document's record as the database holds it. */
  function storedRecord(
    id: string,
  ): Promise<Record<string, unknown> | undefined> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('planrs-offline')
      request.onsuccess = () => {
        const db = request.result
        const get = db
          .transaction('documents', 'readonly')
          .objectStore('documents')
          .get(id)
        get.onsuccess = () => {
          db.close()
          resolve(get.result as Record<string, unknown> | undefined)
        }
        get.onerror = () => reject(get.error)
      }
      request.onerror = () => reject(request.error)
    })
  }

  // FR-SYNC-037: with the confirmed state at hand, the rollback stores the
  // right copy in the same step that discards the refused update.
  it('stores the rolled-back copy with the discard, so a closed tab never shows the refused edit', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000030e')
    const server = copyOf(stateA())
    const remote = copyOf(stateA())
    const { socket, transport, doc } = await streamWithStateA(id)
    const refusedKey = socket.sendUpdate(doc.setProperty('local', '"B"'))
    const C = remote.setProperty('remote', '"C"')
    server.applyUpdate(C)
    relay(transport, id, C)
    // The device's copy on disk holds B and C.
    window.dispatchEvent(new Event('pagehide'))
    await vi.waitFor(async () => {
      const stored = (await storedRecord(id))?.state
      if (!ArrayBuffer.isView(stored)) throw new Error('not stored yet')
      expect(contentOf(copyOf(stored as Uint8Array)).properties).toMatchObject({
        local: 'B',
        remote: 'C',
      })
    })

    reject(transport, id, false)
    expect(await updateOutcome(refusedKey ?? '')).toBe('refused')
    const expected = contentOf(server)
    expect(expected.properties).toMatchObject({ title: 'A', remote: 'C' })
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    const stored = await storedRecord(id)
    expect(stored?.rolledBackFrom).toBeUndefined()
    if (!ArrayBuffer.isView(stored?.state))
      throw new Error('the copy is not stored')
    expect(contentOf(copyOf(stored.state as Uint8Array))).toEqual(expected)

    // The tab closes; the next session shows the right copy offline.
    socket.close()
    vi.resetModules()
    const nextOffline = await import('./offline')
    const copy = await nextOffline.readCachedState(id)
    if (!copy) throw new Error('no copy')
    expect(contentOf(copyOf(copy))).toEqual(expected)
  })

  // FR-SYNC-037: without a confirmed state (no subscription of the document
  // is open in the tab), the device drops its copy behind a durable marker
  // and takes the server's state as a reset when it next comes.
  it('keeps a rollback marker when the tab holds no confirmed state, and the next session ends at A + C', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000032e')
    const server = copyOf(stateA())
    const remote = copyOf(stateA())
    // Something else keeps the connection open.
    await streamWithStateA(documentId('0190a000-0000-7000-8000-00000000032f'))
    const transport = FakeWebSocket.instances.at(-1) as FakeWebSocket
    const writer = holder()
    const socket = open(
      new DocumentSocket(id, { kind: 'stream' }, writer.handlers),
    )
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))
    acknowledge(transport, id, 'stream')
    transport.receiveBinary(binaryFrame(id, stateA()))
    await vi.waitFor(() => expect(socket.canReplay()).toBe(true))
    const doc = writer.state.doc ?? copyOf(stateA())
    const refusedKey = socket.sendUpdate(doc.setProperty('local', '"B"'))
    const C = remote.setProperty('remote', '"C"')
    server.applyUpdate(C)
    relay(transport, id, C)
    // Nothing in the tab holds the document when the answer comes.
    socket.close()
    window.dispatchEvent(new Event('pagehide'))

    reject(transport, id, false)
    expect(await updateOutcome(refusedKey ?? '')).toBe('refused')
    // In one step: the copy is gone, and a marker says why.
    await vi.waitFor(async () =>
      expect((await storedRecord(id))?.rolledBackFrom).toBe(refusedKey),
    )
    expect((await storedRecord(id))?.state).toHaveLength(0)
    expect(await pendingKeys(id)).toEqual([])
    // The hub asks the server for the document's state itself.
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(2))

    // The tab closes before the server's state arrives.
    vi.resetModules()
    const next = await import('./socket')
    const nextOffline = await import('./offline')
    next.setReplayEnabled(true)
    expect(await nextOffline.readCachedState(id)).toBeNull()
    const later = holder()
    const reopened = new next.DocumentSocket(
      id,
      { kind: 'stream' },
      later.handlers,
    )
    reopened.connect()
    try {
      const nextTransport = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(nextTransport, id)).toBe(1))
      // Past the wait for the server, the device has nothing stale to show.
      await new Promise((resolve) => setTimeout(resolve, 1_300))
      expect(later.state.doc).toBeNull()

      acknowledge(nextTransport, id, 'stream')
      nextTransport.receiveBinary(binaryFrame(id, server.encodeState()))
      await vi.waitFor(() => expect(later.state.doc).not.toBeNull())

      const expected = contentOf(server)
      expect(expected.properties).toMatchObject({ title: 'A', remote: 'C' })
      expect(contentOf(later.state.doc ?? server)).toEqual(expected)
      // The marker goes once the server's state is the device's copy.
      expect(await nextOffline.readRollbackMarker(id)).toBeNull()
      const stored = (await storedRecord(id))?.state
      if (!ArrayBuffer.isView(stored)) throw new Error('the copy is not stored')
      expect(contentOf(copyOf(stored as Uint8Array))).toEqual(expected)
    } finally {
      reopened.close()
    }
  })

  // FR-SYNC-037
  it('rolls back the other tabs too when a refused creation discards a write they show', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000030f')
    const created = documentId('0190a000-0000-7000-8000-000000000310')
    const first = await streamWithStateA(id)
    // A second tab of the same device: its own hub and connection.
    vi.resetModules()
    const other = await import('./socket')
    other.setReplayEnabled(true)
    const seen = holder()
    const otherSocket = new other.DocumentSocket(
      id,
      { kind: 'stream' },
      seen.handlers,
    )
    otherSocket.connect()
    try {
      const otherTransport = await openedSocket()
      expect(otherTransport).not.toBe(first.transport)
      await vi.waitFor(() => expect(subscribeCount(otherTransport, id)).toBe(1))
      acknowledge(otherTransport, id, 'stream')
      otherTransport.receiveBinary(binaryFrame(id, stateA()))
      await vi.waitFor(() => expect(seen.state.doc).not.toBeNull())

      // Written in the first tab, naming a document still being made: held,
      // and shown in the other tab through the channel between them.
      queueDocumentMutation({ kind: 'create', id: created, properties: {} })
      const key = first.socket.sendUpdate(
        first.doc.setProperty('local', '"B"'),
        {
          requires: [created],
        },
      )
      expect(first.transport.binaryFrames()).toHaveLength(0)
      await vi.waitFor(() =>
        expect(contentOf(seen.state.doc ?? first.doc).properties.local).toBe(
          'B',
        ),
      )

      // The server refuses the creation: the write goes, in both tabs.
      await discardUpdatesRequiring(created, 'Forbidden')
      removeDocumentMutation(created)
      expect(await updateOutcome(key ?? '')).toBe('refused')
      await vi.waitFor(() => expect(subscribeCount(otherTransport, id)).toBe(2))
      acknowledge(otherTransport, id, 'stream')
      otherTransport.receiveBinary(binaryFrame(id, stateA()))
      await vi.waitFor(() => expect(seen.state.resets).toBe(1))
      expect(
        contentOf(seen.state.doc ?? first.doc).properties.local,
      ).toBeUndefined()

      // This tab holds the confirmed state: reset at once, nothing asked.
      expect(first.writer.state.resets).toBe(1)
      expect(subscribeCount(first.transport, id)).toBe(1)
      expect(
        contentOf(first.writer.state.doc ?? first.doc).properties.local,
      ).toBeUndefined()
    } finally {
      removeDocumentMutation(created)
      otherSocket.close()
    }
  })

  // FR-SYNC-041, FR-SYNC-035: a view that may not write, of a document with
  // an update held on the device, takes the server's state like any other.
  it('installs the server state on a read-only socket of a document with a pending update', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000320')
    const held = copyOf(stateA()).setProperty('local', '"B"')
    await cacheLocalUpdate(id, newUpdateKey(), held)
    const server = copyOf(stateA())
    server.setProperty('remote', '"C"')
    const page = holder()
    page.handlers.canWrite = () => false
    open(new DocumentSocket(id, { kind: 'document' }, page.handlers))
    const transport = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))
    acknowledge(transport, id, 'document')
    transport.receiveBinary(binaryFrame(id, server.encodeState()))

    await vi.waitFor(() => expect(page.state.doc).not.toBeNull())
    expect(contentOf(page.state.doc ?? server).properties).toMatchObject({
      title: 'A',
      local: 'B',
      remote: 'C',
    })
  })

  // FR-SYNC-035: a view served the device's copy while the server was slow
  // or the app thought it offline takes the server's state when it comes as
  // a resync: merged with the held updates, which it then sends.
  it("takes the server's state over a copy served from the device, and sends what waits", async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000321')
    await cacheDocumentInitial(id, stateA())
    const held = copyOf(stateA()).setProperty('local', '"B"')
    const key = newUpdateKey()
    await cacheLocalUpdate(id, key, held)
    const server = copyOf(stateA())
    server.setProperty('remote', '"C"')
    const writer = holder()
    open(new DocumentSocket(id, { kind: 'stream' }, writer.handlers))
    const transport = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))

    // The app decides it is offline before the server answers: the copy on
    // the device is shown, and nothing is sent.
    markTransportOffline()
    await vi.waitFor(() => expect(writer.state.doc).not.toBeNull())
    expect(contentOf(writer.state.doc ?? server).properties.local).toBe('B')
    markTransportOnline()
    expect(transport.binaryFrames()).toHaveLength(0)

    acknowledge(transport, id, 'stream')
    transport.receiveBinary(binaryFrame(id, server.encodeState()))
    await vi.waitFor(() => expect(sentFor(transport, id)).toBe(true))
    expect(contentOf(writer.state.doc ?? server).properties).toMatchObject({
      local: 'B',
      remote: 'C',
    })
    ack(transport, id)
    expect(await updateOutcome(key)).toBe('stored')
  })

  // FR-SYNC-037: a tab that heard of another tab's rollback keeps no stale
  // idea of it. Once the rollback is over, an edit made after it is kept
  // and sent wherever the document is opened next, and the copy the device
  // stored is served.
  it('keeps an edit made after a rollback when another tab that heard of it opens the document', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000322')
    // A second tab, open all along but not holding the document.
    vi.resetModules()
    const tab2 = await import('./socket')
    const tab2Offline = await import('./offline')
    tab2.setReplayEnabled(true)

    // This tab rolls the document back and rebuilds it.
    const { socket, transport, writer, doc } = await streamWithStateA(id)
    const refusedKey = socket.sendUpdate(doc.setProperty('local', '"B"'))
    reject(transport, id, false)
    expect(await updateOutcome(refusedKey ?? '')).toBe('refused')
    expect(writer.state.resets).toBe(1)
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    expect(await readRollbackMarker(id)).toBeNull()
    // The word reaches the other tab.
    await new Promise((resolve) => setTimeout(resolve, 25))

    // Then, offline, the member edits it again here, and closes the tab.
    transport.close()
    const kept = socket.sendUpdate(
      (writer.state.doc ?? doc).setProperty('after', '"P"'),
    )
    expect(kept).not.toBeNull()
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([kept]))
    socket.close()

    // The second tab opens the document later.
    expect(await tab2Offline.readCachedState(id)).not.toBeNull()
    const seen = holder()
    const reopened = new tab2.DocumentSocket(
      id,
      { kind: 'stream' },
      seen.handlers,
    )
    reopened.connect()
    try {
      const tab2Transport = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(tab2Transport, id)).toBe(1))
      // Nothing is written to it there until a state of it is installed.
      expect(
        reopened.sendUpdate(copyOf(stateA()).setProperty('early', '1')),
      ).toBeNull()
      acknowledge(tab2Transport, id, 'stream')
      tab2Transport.receiveBinary(binaryFrame(id, stateA()))

      await vi.waitFor(() => expect(seen.state.doc).not.toBeNull())
      const shown = contentOf(seen.state.doc ?? doc).properties
      expect(shown.after).toBe('P')
      expect(shown.local).toBeUndefined()
      await vi.waitFor(() => expect(sentFor(tab2Transport, id)).toBe(true))
      expect(await pendingKeys(id)).toEqual([kept])
      expect(
        reopened.sendUpdate((seen.state.doc ?? doc).setProperty('later', '1')),
      ).not.toBeNull()
    } finally {
      reopened.close()
    }
  })

  // FR-SYNC-037: the server's state a rollback installs joins the confirmed
  // copy; an update acknowledged meanwhile, newer than that state, stays.
  it('keeps an update acknowledged while a rollback installs the server state', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000330')
    const { socket, transport, writer, doc } = await streamWithStateA(id)
    const stored = socket.sendUpdate(doc.setProperty('kept', '"U"'))
    // Another tab rolled the document back from an update newer than U.
    const peer = new BroadcastChannel('planrs-local-updates')
    try {
      peer.postMessage({ documentId: id, rollback: newUpdateKey() })
      await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(2))
      acknowledge(transport, id, 'stream')
      // The state predates U; U is acknowledged while it is installed.
      transport.receiveBinary(binaryFrame(id, stateA()))
      ack(transport, id)
      expect(await updateOutcome(stored ?? '')).toBe('stored')
      await vi.waitFor(() => expect(writer.state.resets).toBe(1))
      expect(contentOf(writer.state.doc ?? doc).properties.kept).toBe('U')

      // U is in the confirmed copy: a later refusal rolls back to it.
      const refused = socket.sendUpdate(
        (writer.state.doc ?? doc).setProperty('local', '"B"'),
      )
      reject(transport, id, false)
      expect(await updateOutcome(refused ?? '')).toBe('refused')
      const shown = contentOf(writer.state.doc ?? doc).properties
      expect(shown.kept).toBe('U')
      expect(shown.local).toBeUndefined()
      const joined = open(new DocumentSocket(id, { kind: 'stream' }, {}))
      expect(
        contentOf(copyOf(await joined.waitForInitial())).properties.kept,
      ).toBe('U')
    } finally {
      peer.close()
    }
  })

  // FR-SYNC-037: an update discarded with a refused one, which the server
  // stores all the same (it builds on nothing the refused one added), comes
  // back: the device ends as the server is.
  it('shows an update a rollback discarded once the server stores it after all', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000331')
    const { socket, transport, writer, doc } = await streamWithStateA(id)
    const server = copyOf(doc.encodeState())
    socket.sendUpdate(doc.setProperty('local', '"B"'))
    // Later, and independent of B: it only deletes.
    const deleted = doc.removeProperty('title')
    expect(updateId(deleted)).toMatch(/^h:[0-9a-f]{16}$/)
    const later = socket.sendUpdate(deleted)

    reject(transport, id, false)
    expect(contentOf(writer.state.doc ?? doc).properties.title).toBe('A')

    server.applyUpdate(deleted)
    ack(transport, id)

    expect(await updateOutcome(later ?? '')).toBe('stored')
    const expected = contentOf(server)
    expect(expected.properties.title).toBeUndefined()
    expect(contentOf(writer.state.doc ?? doc)).toEqual(expected)
    const joined = open(new DocumentSocket(id, { kind: 'stream' }, {}))
    expect(contentOf(copyOf(await joined.waitForInitial()))).toEqual(expected)
    await vi.waitFor(async () => {
      const copy = await readCachedState(id)
      if (!copy) throw new Error('no copy')
      expect(contentOf(copyOf(copy))).toEqual(expected)
    })
    await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
  })

  // FR-SYNC-037: another tab's unanswered update, shown here, is kept by a
  // rollback here when it is older than the refused one.
  it("keeps another tab's older unanswered update when this tab rolls back", async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000332')
    const { socket, transport, writer, doc } = await streamWithStateA(id)
    vi.resetModules()
    const tab2 = await import('./socket')
    tab2.setReplayEnabled(true)
    const seen = holder()
    const other = new tab2.DocumentSocket(id, { kind: 'stream' }, seen.handlers)
    other.connect()
    try {
      const otherTransport = await openedSocket()
      expect(otherTransport).not.toBe(transport)
      await vi.waitFor(() => expect(subscribeCount(otherTransport, id)).toBe(1))
      acknowledge(otherTransport, id, 'stream')
      otherTransport.receiveBinary(binaryFrame(id, stateA()))
      await vi.waitFor(() => expect(seen.state.doc).not.toBeNull())

      // The other tab loses its connection and edits: held there, shown here.
      otherTransport.close()
      const held = (seen.state.doc ?? doc).setProperty('peer', '"P"')
      expect(other.sendUpdate(held)).not.toBeNull()
      await vi.waitFor(() =>
        expect(contentOf(writer.state.doc ?? doc).properties.peer).toBe('P'),
      )
      await new Promise((resolve) => setTimeout(resolve, 5))

      // An update of this tab, made after it, is refused. The other tab's
      // goes first, and awaits its answer (FR-SYNC-043).
      const local = (writer.state.doc ?? doc).setProperty('local', '"B"')
      const refused = socket.sendUpdate(local)
      reject(transport, id, false, updateId(local))

      const shown = contentOf(writer.state.doc ?? doc).properties
      expect(shown.local).toBeUndefined()
      expect(shown.peer).toBe('P')
      expect(await updateOutcome(refused ?? '')).toBe('refused')
    } finally {
      other.close()
    }
  })

  /** Whether the fake server got a binary update for the document. */
  function sentFor(transport: FakeWebSocket, id: string): boolean {
    return transport
      .binaryFrames()
      .some(
        (frame) =>
          [...frame.subarray(0, 16)].join() === [...documentIdBytes(id)].join(),
      )
  }

  // FR-SYNC-035, FR-SYNC-037
  it('sends what waits for documents no view holds, a few at a time, once allowed', async () => {
    // Ids that sort first, so earlier tests' records do not hold them up.
    const waiting = documentId('0180a000-0000-7000-8000-000000000301')
    const marked = documentId('0180a000-0000-7000-8000-000000000302')
    const held = documentId('0180a000-0000-7000-8000-000000000303')
    const update = copyOf(stateA()).setProperty('offline', '"yes"')
    const key = newUpdateKey()
    await cacheLocalUpdate(waiting, key, update)
    // A document rolled back in an earlier session, with an update older
    // than the refused one: its state is installed and the update sent.
    const older = newUpdateKey()
    await cacheLocalUpdate(marked, older, update)
    await discardForRollback(marked, newUpdateKey())
    await cacheLocalUpdate(held, newUpdateKey(), update)
    // Something else keeps the connection open.
    const { transport } = await streamWithStateA(
      documentId('0190a000-0000-7000-8000-000000000311'),
    )

    // Not before the device owner is confirmed (FR-SESSION-020).
    setReplayEnabled(false)
    await replayDevicePendingUpdates()
    expect(subscribeCount(transport, waiting)).toBe(0)
    setReplayEnabled(true)

    void replayDevicePendingUpdates()
    await vi.waitFor(() => expect(subscribeCount(transport, waiting)).toBe(1))
    acknowledge(transport, waiting, 'stream')
    transport.receiveBinary(binaryFrame(waiting, stateA()))
    await vi.waitFor(() =>
      expect(
        transport
          .binaryFrames()
          .some(
            (frame) =>
              [...frame.subarray(0, 16)].join() ===
              [...documentIdBytes(waiting)].join(),
          ),
      ).toBe(true),
    )
    ack(transport, waiting)
    expect(await updateOutcome(key)).toBe('stored')
    await vi.waitFor(async () => expect(await pendingKeys(waiting)).toEqual([]))

    await vi.waitFor(() => expect(subscribeCount(transport, marked)).toBe(1))
    expect(await readRollbackMarker(marked)).not.toBeNull()
    acknowledge(transport, marked, 'stream')
    transport.receiveBinary(binaryFrame(marked, stateA()))
    await vi.waitFor(() => expect(sentFor(transport, marked)).toBe(true))
    expect(await readRollbackMarker(marked)).toBeNull()
    expect(await readCachedState(marked)).not.toBeNull()
    expect(await pendingKeys(marked)).toEqual([older])
    // The subscription the replay opened ends with it.
    await vi.waitFor(() =>
      expect(
        transport
          .jsonMessages()
          .some(
            (message) =>
              message.type === 'unsubscribe' && message.document_id === waiting,
          ),
      ).toBe(true),
    )
    await vi.waitFor(() => expect(subscribeCount(transport, held)).toBe(1))
  })

  // FR-SYNC-039
  it('shows a local edit in the other views at once, and serves sections from the replica', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000030c')
    const writer = holder()
    const page = holder()
    const titles: unknown[] = []
    const writing = open(
      new DocumentSocket(id, { kind: 'stream' }, writer.handlers),
    )
    open(new DocumentSocket(id, { kind: 'document' }, page.handlers))
    open(
      new DocumentSocket(
        id,
        { kind: 'sections', sections: ['properties'] },
        {
          canWrite: () => false,
          onSectionEvent: (event) =>
            titles.push(
              (event.value as Record<string, unknown> | undefined)?.title,
            ),
        },
      ),
    )
    const transport = await openedSocket()
    await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(3))
    acknowledge(transport, id, 'stream')
    acknowledge(transport, id, 'document')
    transport.receiveBinary(binaryFrame(id, stateA()))
    acknowledge(transport, id, 'sections')
    await vi.waitFor(() => expect(writing.canReplay()).toBe(true))
    await vi.waitFor(() => expect(page.state.doc).not.toBeNull())
    await vi.waitFor(() => expect(titles.at(-1)).toBe('A'))
    const doc = writer.state.doc
    if (!doc) throw new Error('the state was not installed')

    // The server announces the next stored update before its frame.
    eventId += 1
    const echoed = eventId
    transport.receiveJSON({
      type: 'document_event',
      document_id: id,
      id: echoed,
      resync: false,
    })
    const update = doc.setProperty('title', '"Renamed here"')
    writing.sendUpdate(update)
    // The page has it before the server answered or echoed anything.
    expect(contentOf(page.state.doc ?? doc).properties.title).toBe(
      'Renamed here',
    )
    expect(page.state.events).toEqual([null])
    await vi.waitFor(() => expect(titles.at(-1)).toBe('Renamed here'))

    // The server's projection from before the edit does not undo it.
    transport.receiveJSON({
      type: 'section_event',
      document_id: id,
      id: 1,
      section: 'properties',
      present: true,
      value: { title: 'A' },
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(titles.at(-1)).toBe('Renamed here')

    // The echo keeps the announced event, which the local copy did not use.
    transport.receiveBinary(binaryFrame(id, update))
    expect(page.state.events).toEqual([null, echoed])
    expect(contentOf(page.state.doc ?? doc).properties.title).toBe(
      'Renamed here',
    )
    ack(transport, id)
  })

  describe('update order', () => {
    /** The updates of the document the fake server got, in order. */
    function sentOf(transport: FakeWebSocket, id: string): number[][] {
      const prefix = [...documentIdBytes(id)].join()
      return transport
        .binaryFrames()
        .filter((frame) => [...frame.subarray(0, 16)].join() === prefix)
        .map((frame) => [...frame.subarray(16)])
    }

    function bytes(...updates: Uint8Array[]): number[][] {
      return updates.map((update) => [...update])
    }

    // FR-SYNC-043
    it('sends an update at once and alone while the older ones await their answer', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000340')
      const { socket, transport, doc } = await streamWithStateA(id)
      const first = doc.setProperty('one', '1')
      const second = doc.setProperty('two', '2')
      socket.sendUpdate(first)
      socket.sendUpdate(second)
      expect(sentOf(transport, id)).toEqual(bytes(first, second))

      const third = doc.setProperty('three', '3')
      socket.sendUpdate(third)
      expect(sentOf(transport, id)).toEqual(bytes(first, second, third))
      ack(transport, id)
      ack(transport, id)
      ack(transport, id)
      await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    })

    // FR-SYNC-043: after a reconnect nothing is in flight; an update made
    // before the document's state arrives goes after the older ones.
    it('sends the older updates first when one is made before a new connection has the state', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000341')
      const { socket, transport, writer, doc } = await streamWithStateA(id)
      const first = doc.setProperty('one', '1')
      const second = doc.setProperty('two', '2')
      socket.sendUpdate(first)
      socket.sendUpdate(second)
      await vi.waitFor(async () =>
        expect(await pendingKeys(id)).toHaveLength(2),
      )
      transport.close()

      await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), {
        timeout: 4_000,
      })
      const next = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(next, id)).toBe(1))
      const third = doc.setProperty('three', '3')
      socket.sendUpdate(third)
      expect(sentOf(next, id)).toEqual(bytes(first, second, third))

      // The state's arrival sends nothing again.
      acknowledge(next, id, 'stream')
      next.receiveBinary(binaryFrame(id, stateA()))
      await vi.waitFor(() => expect(writer.state.events).toContain(null))
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(sentOf(next, id)).toEqual(bytes(first, second, third))
      ack(next, id)
      ack(next, id)
      ack(next, id)
      await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    })

    // FR-SYNC-043, FR-SESSION-020: before the device owner is confirmed the
    // stored updates may not go, so a new one waits behind them; the
    // confirmation sends them all, oldest first.
    it('holds an update behind stored ones until the owner is confirmed', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000347')
      const { socket, transport, writer, doc } = await streamWithStateA(id)
      const first = doc.setProperty('one', '1')
      const second = doc.setProperty('two', '2')
      socket.sendUpdate(first)
      socket.sendUpdate(second)
      await vi.waitFor(async () =>
        expect(await pendingKeys(id)).toHaveLength(2),
      )
      transport.close()

      await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), {
        timeout: 4_000,
      })
      const next = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(next, id)).toBe(1))
      setReplayEnabled(false)
      acknowledge(next, id, 'stream')
      next.receiveBinary(binaryFrame(id, stateA()))
      await vi.waitFor(() => expect(writer.state.events).toContain(null))
      const third = doc.setProperty('three', '3')
      socket.sendUpdate(third)
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(sentOf(next, id)).toEqual([])

      setReplayEnabled(true)
      await replayPendingContent()
      expect(sentOf(next, id)).toEqual(bytes(first, second, third))
      ack(next, id)
      ack(next, id)
      ack(next, id)
      await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    })

    // FR-SYNC-043, FR-SYNC-036: an update made while a refused one waits to
    // be sent again waits with it, and goes after it.
    it('holds an update while an older one refused for now waits, and sends both in order', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000342')
      const { socket, transport, doc } = await streamWithStateA(id)
      const first = doc.setProperty('one', '1')
      socket.sendUpdate(first)
      await vi.waitFor(async () =>
        expect(await pendingKeys(id)).toHaveLength(1),
      )

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      reject(transport, id, true)
      await vi.advanceTimersByTimeAsync(1)
      const second = doc.setProperty('two', '2')
      expect(socket.sendUpdate(second)).not.toBeNull()
      expect(sentOf(transport, id)).toEqual(bytes(first))
      await vi.advanceTimersByTimeAsync(2_000)
      vi.useRealTimers()

      await vi.waitFor(() =>
        expect(sentOf(transport, id)).toEqual(bytes(first, first, second)),
      )
      ack(transport, id)
      ack(transport, id)
      await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    })

    // FR-SYNC-043: updates stored in an earlier session are unknown until
    // read; an update made before they are is held, and goes after them.
    it("holds an update until the device's stored ones are read, and sends it after them", async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000343')
      const stored = copyOf(stateA())
      const first = stored.setProperty('one', '1')
      const second = stored.setProperty('two', '2')
      await cacheLocalUpdate(id, newUpdateKey(), first)
      await cacheLocalUpdate(id, newUpdateKey(), second)
      const socket = open(
        new DocumentSocket(id, { kind: 'stream' }, holder().handlers),
      )
      const transport = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))

      const made = stored.setProperty('three', '3')
      expect(socket.sendUpdate(made)).not.toBeNull()
      expect(sentFor(transport, id)).toBe(false)

      acknowledge(transport, id, 'stream')
      transport.receiveBinary(binaryFrame(id, stateA()))
      await vi.waitFor(() =>
        expect(sentOf(transport, id)).toEqual(bytes(first, second, made)),
      )
      ack(transport, id)
      ack(transport, id)
      ack(transport, id)
      await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    })

    // FR-SYNC-043: a held update does not depend on a replay that may never
    // come (a rollback can take the place of the state that starts one):
    // holding it reads the device's stored updates, and sends them all.
    it('reads the stored updates itself when an update is held for them', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000348')
      const stored = copyOf(stateA())
      const first = stored.setProperty('one', '1')
      await cacheLocalUpdate(id, newUpdateKey(), first)
      const socket = open(
        new DocumentSocket(id, { kind: 'stream' }, holder().handlers),
      )
      const transport = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))

      const made = stored.setProperty('two', '2')
      expect(socket.sendUpdate(made)).not.toBeNull()
      // No state of the document arrives; they go all the same, in order.
      await vi.waitFor(() =>
        expect(sentOf(transport, id)).toEqual(bytes(first, made)),
      )
      // A second held update while the read is under way starts no other.
      ack(transport, id)
      ack(transport, id)
      await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    })

    // NFR-RELIABILITY-021: a write that changes nothing is not an update.
    it('stores and sends nothing for an update that adds nothing', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000349')
      const { socket, transport, doc } = await streamWithStateA(id)
      const first = doc.setProperty('one', '1')
      expect(socket.sendUpdate(first)).not.toBeNull()
      const again = doc.setProperty('one', '1')
      expect([...again]).toEqual([0, 0])
      expect(socket.sendUpdate(again)).toBeNull()
      expect(socket.sendUpdate(new Uint8Array())).toBeNull()
      expect(sentOf(transport, id)).toEqual(bytes(first))
      ack(transport, id)
      await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    })

    // FR-SYNC-043: another tab's update shown here, which that tab could not
    // send, goes before a later update of this tab.
    it("sends another tab's older unanswered update before this tab's", async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000344')
      const { socket, transport, writer, doc } = await streamWithStateA(id)
      vi.resetModules()
      const tab2 = await import('./socket')
      tab2.setReplayEnabled(true)
      const seen = holder()
      const other = new tab2.DocumentSocket(
        id,
        { kind: 'stream' },
        seen.handlers,
      )
      other.connect()
      try {
        const otherTransport = await openedSocket()
        await vi.waitFor(() =>
          expect(subscribeCount(otherTransport, id)).toBe(1),
        )
        acknowledge(otherTransport, id, 'stream')
        otherTransport.receiveBinary(binaryFrame(id, stateA()))
        await vi.waitFor(() => expect(seen.state.doc).not.toBeNull())

        otherTransport.close()
        const peer = (seen.state.doc ?? doc).setProperty('peer', '"P"')
        expect(other.sendUpdate(peer)).not.toBeNull()
        await vi.waitFor(() =>
          expect(contentOf(writer.state.doc ?? doc).properties.peer).toBe('P'),
        )

        const local = (writer.state.doc ?? doc).setProperty('local', '"L"')
        socket.sendUpdate(local)
        expect(sentOf(transport, id)).toEqual(bytes(peer, local))
      } finally {
        other.close()
      }
    })

    // FR-SYNC-043: a replay sends what the hub knows, an update whose record
    // its read of the device does not return included, oldest first.
    it('sends an update made while a replay reads the device after the older ones', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000345')
      const { socket, transport, doc } = await streamWithStateA(id)
      const first = doc.setProperty('one', '1')
      socket.sendUpdate(first)
      await vi.waitFor(async () =>
        expect(await pendingKeys(id)).toHaveLength(1),
      )
      // Refused for now: the next update is held until the replay.
      reject(transport, id, true)
      await new Promise((resolve) => setTimeout(resolve, 10))

      // The replay's read of the device is queued before the new record is
      // written, so it does not return it.
      const replay = replayPendingContent()
      const read = readPendingUpdates(id)
      const second = doc.setProperty('two', '2')
      expect(socket.sendUpdate(second)).not.toBeNull()
      expect(await read).toHaveLength(1)
      await replay

      expect(sentOf(transport, id)).toEqual(bytes(first, first, second))
      ack(transport, id)
      ack(transport, id)
      await vi.waitFor(async () => expect(await pendingKeys(id)).toEqual([]))
    })
  })

  // FR-COLLAB-023: a subscription names what the device holds of the
  // document as the server stored it, and the server sends only the rest.
  describe('subscriptions that name what the device holds', () => {
    /**
     * A stream socket holding state A, another member's C, and its own U the
     * server stored, with its own L unanswered when the connection drops.
     * Returns once the next connection subscribed; `server` is what the
     * server stored: A, C, and U.
     */
    async function reconnectedHolder(id: ReturnType<typeof documentId>) {
      const { socket, transport, writer, doc } = await streamWithStateA(id)
      const A = doc.encodeState()
      const server = new Y.Doc()
      Y.applyUpdate(server, A)
      const remote = copyOf(A)
      const C = remote.setProperty('remote', '"C"')
      relay(transport, id, C)
      Y.applyUpdate(server, C)
      await vi.waitFor(() => expect(contentOf(doc).properties.remote).toBe('C'))
      const U = doc.setProperty('kept', '"U"')
      const kept = socket.sendUpdate(U)
      ack(transport, id)
      expect(await updateOutcome(kept ?? '')).toBe('stored')
      Y.applyUpdate(server, U)
      const L = doc.setProperty('local', '"L"')
      expect(socket.sendUpdate(L)).not.toBeNull()

      transport.close()
      await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), {
        timeout: 4_000,
      })
      const next = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(next, id)).toBe(1))
      const [vector] = sentStateVectors(next, id)
      if (!vector) throw new Error('no subscription')
      return { transport, next, writer, doc, server, remote, L, vector }
    }

    /** The properties every view ends with in `reconnectedHolder`. */
    const STORED = { title: 'A', remote: 'C', kept: 'U' }

    // FR-COLLAB-023
    it('names the confirmed copy, and no unanswered update, when it subscribes again', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000360')
      const { transport, server, L, vector } = await reconnectedHolder(id)

      // The first subscription held nothing.
      expect(
        sentStateVectors(transport, id).map((sent) => sent.length),
      ).toEqual([0])
      expect(Y.decodeStateVector(vector)).toEqual(
        Y.decodeStateVector(Y.encodeStateVector(server)),
      )
      // The update the server never answered is not named as held.
      const withLocal = new Y.Doc()
      Y.applyUpdate(withLocal, Y.encodeStateAsUpdate(server))
      Y.applyUpdate(withLocal, L)
      expect(Y.decodeStateVector(vector)).not.toEqual(
        Y.decodeStateVector(Y.encodeStateVector(withLocal)),
      )
    })

    // FR-COLLAB-023: whole or in chunks, every view gets the whole state.
    it.each([
      { chunked: false, since: true },
      { chunked: true, since: true },
      { chunked: true, since: false },
    ])(
      'completes a state sent since what it holds (%o)',
      async ({ chunked, since }) => {
        const id = documentId(
          `0190a000-0000-7000-8000-00000000036${chunked ? (since ? 2 : 3) : 1}`,
        )
        const { next, writer, doc, server, remote, L, vector } =
          await reconnectedHolder(id)
        // Another member wrote while the connection was down.
        const during = chunked ? 'D'.repeat(300_000) : 'D'
        Y.applyUpdate(
          server,
          remote.setProperty('during', JSON.stringify(during)),
        )
        const state = since
          ? Y.encodeStateAsUpdate(server, vector)
          : Y.encodeStateAsUpdate(server)
        if (since) {
          expect(state.length).toBeLessThan(
            Y.encodeStateAsUpdate(server).length,
          )
        }
        const frames = chunkFrames(state)
        expect(frames.length > 1).toBe(chunked)

        acknowledge(next, id, 'stream', since)
        for (const frame of frames) next.receiveBinary(binaryFrame(id, frame))

        const expected = { ...STORED, during }
        await vi.waitFor(() =>
          expect(contentOf(writer.state.doc ?? doc).properties).toMatchObject({
            ...expected,
            local: 'L',
          }),
        )
        // The unanswered update goes again on the new connection.
        await vi.waitFor(() => expect(next.binaryFrames()).toHaveLength(1))
        expect([...(next.binaryFrames()[0]?.subarray(16) ?? [])]).toEqual([
          ...L,
        ])
        // The device's copy and a subscriber that joins hold the whole document.
        const blocks = contentOf(copyOf(Y.encodeStateAsUpdate(server))).blocks
        expect(blocks).toHaveLength(2)
        await vi.waitFor(async () => {
          const copy = await readCachedState(id)
          if (!copy) throw new Error('no copy')
          const content = contentOf(copyOf(copy))
          expect(content.properties).toMatchObject(expected)
          expect(content.blocks).toEqual(blocks)
        })
        const joined = open(new DocumentSocket(id, { kind: 'stream' }, {}))
        const content = contentOf(copyOf(await joined.waitForInitial()))
        expect(content.properties).toMatchObject(expected)
        expect(content.blocks).toEqual(blocks)
      },
    )

    // FR-COLLAB-023
    it('asks for the whole state when it holds no copy to complete one with', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000364')
      const writer = holder()
      const socket = open(
        new DocumentSocket(id, { kind: 'stream' }, writer.handlers),
      )
      const transport = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(1))
      const whole = copyOf(stateA())
      const rest = whole.setProperty('extra', '"E"')

      acknowledge(transport, id, 'stream', true)
      transport.receiveBinary(binaryFrame(id, rest))

      await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(2))
      expect(
        sentStateVectors(transport, id).map((sent) => sent.length),
      ).toEqual([0, 0])
      expect(socket.hasInitialState()).toBe(false)
      expect(writer.state.doc).toBeNull()

      acknowledge(transport, id, 'stream')
      transport.receiveBinary(binaryFrame(id, whole.encodeState()))
      await vi.waitFor(() => expect(writer.state.doc).not.toBeNull())
      expect(contentOf(writer.state.doc ?? whole)).toEqual(contentOf(whole))
    })

    // FR-COLLAB-023
    it('asks for the whole state when what it is sent misses what it builds on', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000365')
      const { next, writer, doc, server } = await reconnectedHolder(id)
      // E2 builds on E1, which the device never got.
      const other = copyOf(Y.encodeStateAsUpdate(server))
      other.setProperty('extra', '"E1"')
      const dependent = other.setProperty('extra', '"E2"')
      expect(acceptedOn(Y.encodeStateAsUpdate(server), dependent)).toBe(false)

      acknowledge(next, id, 'stream', true)
      next.receiveBinary(binaryFrame(id, dependent))

      await vi.waitFor(() => expect(subscribeCount(next, id)).toBe(2))
      expect(sentStateVectors(next, id)[1]).toEqual(new Uint8Array())
      expect(
        contentOf(writer.state.doc ?? doc).properties.extra,
      ).toBeUndefined()

      acknowledge(next, id, 'stream')
      next.receiveBinary(binaryFrame(id, other.encodeState()))
      await vi.waitFor(() =>
        expect(contentOf(writer.state.doc ?? doc).properties).toMatchObject({
          ...STORED,
          extra: 'E2',
        }),
      )
    })

    // FR-COLLAB-023
    it('names nothing for a sections subscription', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000366')
      const { transport } = await streamWithStateA(id)
      open(
        new DocumentSocket(id, { kind: 'sections', sections: ['title'] }, {}),
      )
      await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(2))

      transport.close()
      await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), {
        timeout: 4_000,
      })
      const next = await openedSocket()
      await vi.waitFor(() => expect(subscribeCount(next, id)).toBe(2))

      const named = (sent: FakeWebSocket) =>
        sent
          .jsonMessages()
          .filter(
            (message) =>
              message.type === 'subscribe' && message.document_id === id,
          )
          .map((message) => ({
            kind: (message.mode as { kind: string }).kind,
            named: (message.state_vector as Uint8Array).length > 0,
          }))
      expect(named(transport)).toEqual([
        { kind: 'stream', named: false },
        { kind: 'sections', named: false },
      ])
      expect(named(next)).toEqual([
        { kind: 'stream', named: true },
        { kind: 'sections', named: false },
      ])
    })

    // FR-COLLAB-023: the state a rollback asks for replaces what it holds.
    it('names nothing for a document being rolled back', async () => {
      const id = documentId('0190a000-0000-7000-8000-000000000367')
      const { transport, writer, doc } = await streamWithStateA(id)
      const A = doc.encodeState()
      // Another tab rolled the document back.
      const peer = new BroadcastChannel('planrs-local-updates')
      try {
        peer.postMessage({ documentId: id, rollback: newUpdateKey() })
        await vi.waitFor(() => expect(subscribeCount(transport, id)).toBe(2))
        expect(
          sentStateVectors(transport, id).map((sent) => sent.length),
        ).toEqual([0, 0])
        acknowledge(transport, id, 'stream')
        transport.receiveBinary(binaryFrame(id, A))
        await vi.waitFor(() => expect(writer.state.resets).toBe(1))
      } finally {
        peer.close()
      }
    })
  })
})

// FR-WS-013, FR-WS-014: what one step makes travels together, in order.
describe('messages sent together', () => {
  const tracked: DocumentSocket[] = []

  function open(socket: DocumentSocket): DocumentSocket {
    tracked.push(socket)
    socket.connect()
    return socket
  }

  function frameMessages(frame: unknown): ClientMessage[] {
    return decodeClientFrame(frame as Uint8Array)
  }

  let first: DocumentSocket | null = null

  /** The transport, with one acknowledged `document` subscription. */
  async function connected(): Promise<FakeWebSocket> {
    const id = newDocumentId()
    first = open(new DocumentSocket(id, { kind: 'document' }, {}))
    const transport = await openedSocket()
    await subscriptions(transport)
    transport.receiveJSON({
      type: 'subscribed',
      document_id: id,
      scope: 'document',
      last_event_id: 0,
    })
    return transport
  }

  beforeEach(() => {
    FakeWebSocket.instances = []
    vi.stubGlobal('WebSocket', FakeWebSocket)
    setReplayEnabled(true)
  })

  afterEach(() => {
    for (const socket of tracked.splice(0)) socket.close()
    vi.unstubAllGlobals()
  })

  // FR-WS-013, NFR-WS-004: a checklist's entries are subscribed in one step.
  it('sends the subscriptions of one step in one frame, in order', async () => {
    const transport = await connected()
    const before = transport.sent.length
    const ids = Array.from({ length: 300 }, () => newDocumentId())
    for (const id of ids) {
      open(
        new DocumentSocket(
          id,
          { kind: 'sections', sections: ['properties', 'label', 'done'] },
          {},
        ),
      )
    }
    // Held until the step ends.
    expect(transport.sent.length).toBe(before)
    await vi.waitFor(() => expect(transport.sent.length).toBe(before + 1))
    const messages = frameMessages(transport.sent.at(-1))
    expect(messages.map((message) => message.type)).toEqual(
      ids.map(() => 'subscribe'),
    )
    expect(messages.map((message) => message.document_id)).toEqual(ids)
  })

  // FR-WS-013: closing a page lets go of its entries in one frame.
  it('sends the unsubscriptions of one step in one frame', async () => {
    const transport = await connected()
    const sockets = Array.from({ length: 50 }, () =>
      open(new DocumentSocket(newDocumentId(), { kind: 'stream' }, {})),
    )
    await vi.waitFor(() =>
      expect(
        transport
          .jsonMessages()
          .filter((message) => message.type === 'subscribe'),
      ).toHaveLength(51),
    )
    const before = transport.sent.length
    for (const socket of sockets) socket.close()
    await vi.waitFor(() => expect(transport.sent.length).toBe(before + 1))
    const messages = frameMessages(transport.sent.at(-1))
    expect(messages).toHaveLength(50)
    expect(messages.every((message) => message.type === 'unsubscribe')).toBe(
      true,
    )
  })

  // FR-WS-014: a message that goes at once never overtakes one made before
  // it in the same step.
  it('sends what it holds before a message that goes at once', async () => {
    const transport = await connected()
    const before = transport.sent.length
    open(new DocumentSocket(newDocumentId(), { kind: 'document' }, {}))
    first?.sendAwareness(new Uint8Array([1, 2, 3]))
    expect(transport.sent.length).toBe(before + 2)
    expect(frameMessages(transport.sent[before]).map((m) => m.type)).toEqual([
      'subscribe',
    ])
    expect(
      frameMessages(transport.sent[before + 1]).map((m) => m.type),
    ).toEqual(['awareness'])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(transport.sent.length).toBe(before + 2)
  })

  // FR-WS-013: a message that cannot be encoded fails the step that made
  // it, not the other messages of that step.
  it('sends the rest of a step when one of its messages cannot be encoded', async () => {
    const transport = await connected()
    const before = transport.sent.length
    const good = [newDocumentId(), newDocumentId()]
    open(new DocumentSocket(good[0], { kind: 'stream' }, {}))
    const broken = new DocumentSocket(
      'not-a-document-id' as (typeof good)[0],
      { kind: 'stream' },
      {},
    )
    expect(() => open(broken)).toThrow(/Invalid document id/)
    open(new DocumentSocket(good[1], { kind: 'stream' }, {}))
    await vi.waitFor(() => expect(transport.sent.length).toBe(before + 1))
    expect(
      frameMessages(transport.sent.at(-1)).map(
        (message) => message.document_id,
      ),
    ).toEqual(good)
    // The writer's shared buffer was not left in use by the failure.
    open(new DocumentSocket(newDocumentId(), { kind: 'stream' }, {}))
    await vi.waitFor(() => expect(transport.sent.length).toBe(before + 2))
  })

  // FR-WS-013: messages held for a connection that ended are not sent on
  // the next one; it subscribes everything afresh, in one frame.
  it('resubscribes every subscription in one frame after a reconnect', async () => {
    const transport = await connected()
    for (let index = 0; index < 20; index += 1) {
      open(new DocumentSocket(newDocumentId(), { kind: 'stream' }, {}))
    }
    transport.close()
    const next = await vi.waitFor(
      () => {
        const latest = FakeWebSocket.instances.at(-1)
        if (!latest || latest === transport)
          throw new Error('no new socket yet')
        expect(latest.readyState).toBe(FakeWebSocket.OPEN)
        return latest
      },
      { timeout: 5_000 },
    )
    await vi.waitFor(() => expect(next.sent.length).toBeGreaterThan(0))
    const messages = frameMessages(next.sent[0])
    expect(messages).toHaveLength(21)
    expect(messages.every((message) => message.type === 'subscribe')).toBe(true)
  })
})
