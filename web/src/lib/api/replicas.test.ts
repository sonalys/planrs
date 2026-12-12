import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  sentCommands,
  sentUpdates,
  serverFrameEvent,
  updateFrameEvent,
} from '@/test/wireFrames'
import { documentId } from '@/lib/models/ids'

vi.mock('./graphql', () => ({ graphqlRequest: vi.fn() }))
vi.mock('./workspaceCore', () => ({
  applyWorkspaceCoreUpdate: vi.fn(async () => {}),
  seedWorkspaceCore: vi.fn(async () => {}),
  workspaceCoreDocument: vi.fn(),
  workspaceCoreDocuments: vi.fn(),
  workspaceCoreFolderRelations: vi.fn(async () => []),
  workspaceCoreRelations: vi.fn(async () => []),
}))

import { ApiError } from './client'
import { graphqlRequest } from './graphql'
import {
  hasQueuedCreations,
  isUnsyncedDocument,
  readCachedState,
  readDocumentMutations,
  readPendingUpdates,
  removeDocumentMutation,
  resetUnsyncedDocuments,
} from './offline'
import {
  createLocalDocument,
  openReplica,
  type Replica,
  setCreationFlush,
} from './replicas'
import {
  DocumentSocket,
  documentSynced,
  onUpdatesRefused,
  replayPendingContent,
  setReplayEnabled,
  updateOutcome,
} from './socket'
import { initWasm, parseSnapshot, updateId, WasmCrdtDocument } from './wasm'
import { WorkspaceClient } from './workspaceSocket'

/*
 * Requirements (DR-0051): app code writes through long-lived replicas. A
 * write applies to the local copy at once, shows in every other view of the
 * document in the tab (FR-SYNC-039), and reports the server's durable
 * answer. A final refusal rolls the copy back to the server's state
 * (FR-SYNC-037); a refused creation takes every write that requires it
 * along (FR-SYNC-038). A document made on the device is usable at once and
 * holds back every write that names it until the server has it
 * (FR-SYNC-011).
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
    this.onclose?.(new CloseEvent('close', { code: 1000, reason: 'client closed' }))
  }

  receiveJSON(message: { type: string } & Record<string, unknown>): void {
    this.onmessage?.(serverFrameEvent(message))
  }

  receiveBinary(frame: ArrayBuffer): void {
    this.onmessage?.(updateFrameEvent(frame))
  }

  subscribes(id: string): number {
    return sentCommands(this.sent).filter(
      (message) => message.type === 'subscribe' && message.document_id === id,
    ).length
  }

  binaryFrames(): Uint8Array[] {
    return sentUpdates(this.sent)
  }

  private readonly answered = new Map<string, number>()

  /**
   * FR-COLLAB-018: the update id of the oldest update of the document not
   * answered yet, computed as the server does; it answers in order.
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
  await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  const socket = FakeWebSocket.instances.at(-1)
  if (!socket) throw new Error('WebSocket was not created')
  await vi.waitFor(() => expect(socket.readyState).toBe(FakeWebSocket.OPEN))
  return socket
}

const FIRST_BLOCK = '0190b000-0000-7000-8000-0000000000b1'
const SECOND_BLOCK = '0190b000-0000-7000-8000-0000000000b2'
const LOCAL_BLOCK = '0190b000-0000-7000-8000-0000000000b3'
const REMOTE_BLOCK = '0190b000-0000-7000-8000-0000000000b4'

function block(id: string, value: string): Record<string, unknown> {
  return { id, type: 'text', value }
}

/** State A: a title and two text blocks. */
function stateA(): Uint8Array {
  const document = new WasmCrdtDocument()
  document.setPageBlocks(
    JSON.stringify([block(FIRST_BLOCK, 'First'), block(SECOND_BLOCK, 'Second')]),
  )
  document.setProperty('title', JSON.stringify('A'))
  return document.encodeState()
}

function copyOf(state: Uint8Array): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(state)
  return document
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

function contentOf(document: WasmCrdtDocument | null) {
  if (!document) throw new Error('the copy is not loaded')
  const snapshot = parseSnapshot(document)
  return {
    properties: snapshot.properties,
    blocks: (
      (snapshot.blocks ?? []) as unknown as Array<{ id: string; value: string }>
    ).map((entry) => `${entry.id.slice(-2)}:${entry.value}`),
  }
}

let eventId = 500

function acknowledge(transport: FakeWebSocket, id: string, scope = 'stream'): void {
  transport.receiveJSON({ type: 'subscribed', document_id: id, scope, last_event_id: 0 })
}

function ack(transport: FakeWebSocket, id: string): void {
  eventId += 1
  transport.receiveJSON({
    type: 'update_ack',
    document_id: id,
    update_id: transport.nextUpdateId(id),
    id: eventId,
  })
}

function reject(transport: FakeWebSocket, id: string): void {
  transport.receiveJSON({
    type: 'update_rejected',
    document_id: id,
    update_id: transport.nextUpdateId(id),
    message: 'Forbidden',
    retry: false,
  })
}

describe('replicas', () => {
  const held: Replica[] = []
  const sockets: DocumentSocket[] = []
  const stops: Array<() => void> = []

  function hold(id: ReturnType<typeof documentId>): Replica {
    const replica = openReplica(id)
    held.push(replica)
    return replica
  }

  /** A replica of a document the server holds as `state`. */
  async function loaded(
    id: ReturnType<typeof documentId>,
    state = stateA(),
  ): Promise<{ replica: Replica; transport: FakeWebSocket }> {
    const replica = hold(id)
    const transport = await openedSocket()
    await vi.waitFor(() => expect(transport.subscribes(id)).toBe(1))
    acknowledge(transport, id)
    transport.receiveBinary(binaryFrame(id, state))
    await replica.ready
    return { replica, transport }
  }

  beforeEach(async () => {
    await initWasm()
    localStorage.clear()
    resetUnsyncedDocuments()
    vi.mocked(graphqlRequest).mockReset()
    FakeWebSocket.instances = []
    vi.stubGlobal('WebSocket', FakeWebSocket)
    setReplayEnabled(true)
  })

  afterEach(() => {
    setCreationFlush(null)
    for (const stop of stops.splice(0)) stop()
    for (const replica of held.splice(0)) replica.release()
    for (const socket of sockets.splice(0)) socket.close()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  // FR-SYNC-039
  it('shows a write at once in the replica and in another view of the document', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000401')
    const { replica, transport } = await loaded(id)
    const other: { doc: WasmCrdtDocument | null } = { doc: null }
    const view = new DocumentSocket(id, { kind: 'stream' }, {
      onInitial: (state) => {
        other.doc = copyOf(state)
      },
      onUpdate: (update) => other.doc?.applyUpdate(update),
    })
    sockets.push(view)
    view.connect()
    await view.waitForInitial()
    let told = 0
    replica.subscribe(() => {
      told += 1
    })

    const written = replica.write((doc) => doc.setProperty('title', '"Now"'))

    // Before anything is awaited or answered.
    expect(told).toBe(1)
    expect(contentOf(replica.current()).properties.title).toBe('Now')
    expect(contentOf(other.doc).properties.title).toBe('Now')
    expect(transport.binaryFrames()).toHaveLength(1)
    const { key } = await written
    expect((await readPendingUpdates(id)).map((entry) => entry.key)).toEqual([key])
  })

  // FR-COLLAB-032
  it('registers the members a write leaves the document mentioning, in the same update', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000040f')
    const { replica, transport } = await loaded(id)
    const member = '0190a000-0000-7000-8000-0000000004aa'

    await replica.write((doc) =>
      doc.setProperty('owner', JSON.stringify({ type: 'user', value: { $user: member } })),
    )

    expect(JSON.parse(replica.current()?.mentions() ?? '[]')).toEqual([member])
    // One update carries the write and the register.
    expect(transport.binaryFrames()).toHaveLength(1)

    // Taking the value out takes the member out.
    await replica.write((doc) => doc.removeProperty('owner'))
    expect(JSON.parse(replica.current()?.mentions() ?? '[]')).toEqual([])
  })

  // FR-COLLAB-090
  it('registers the members with active comments, in the same update', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000410')
    const { replica, transport } = await loaded(id)
    const member = '0190a000-0000-7000-8000-0000000004bb'

    await replica.write((doc) => [
      doc.setPageBlocks(
        JSON.stringify([{ id: 'cmts1', type: 'comments', comments: {} }]),
      ),
      doc.addBlocks(
        JSON.stringify([
          {
            block: {
              id: 'c1',
              type: 'comment',
              author: member,
              body: 'Nice work',
              createdAt: '2026-12-12T08:00:00Z',
            },
            parent: 'cmts1',
          },
        ]),
      ),
    ])

    expect(JSON.parse(replica.current()?.commenters() ?? '[]')).toEqual([member])
    // One update carries the comment and the commenters register.
    expect(transport.binaryFrames()).toHaveLength(1)

    // Deleting the comment removes the member from the register.
    await replica.write((doc) => doc.removeBlockTrees(JSON.stringify(['c1'])))
    expect(JSON.parse(replica.current()?.commenters() ?? '[]')).toEqual([])
  })

  // FR-SYNC-037
  it('reports stored on an ack and refused on a final refusal', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000402')
    const { replica, transport } = await loaded(id)
    const server = copyOf(stateA())

    const stored = await replica.write((doc) => {
      const update = doc.setProperty('first', '1')
      server.applyUpdate(update)
      return update
    })
    ack(transport, id)
    expect(await stored.outcome).toBe('stored')

    const refused = await replica.write((doc) => doc.setProperty('second', '2'))
    reject(transport, id)
    // At once, from the confirmed state: the stored write stays, the
    // refused one goes, and nothing is asked of the server.
    expect(contentOf(replica.current()).properties.second).toBeUndefined()
    expect(contentOf(replica.current()).properties.first).toBe(1)
    expect(await refused.outcome).toBe('refused')
    expect(transport.subscribes(id)).toBe(1)
    await vi.waitFor(async () => expect(await readPendingUpdates(id)).toEqual([]))
  })

  /**
   * FR-SYNC-037: the replica holds A, writes B, receives another member's
   * C, and then B is refused finally. Every view ends with A + C (+ D).
   */
  async function rejectAfterRemote(
    id: ReturnType<typeof documentId>,
    options: { sameList?: boolean; before?: boolean; after?: boolean; echo?: boolean },
  ): Promise<void> {
    const A = stateA()
    const server = copyOf(A)
    const remote = copyOf(A)
    const refused: string[] = []
    stops.push(onUpdatesRefused((event) => refused.push(event.documentId)))
    const { replica, transport } = await loaded(id, A)
    const sections: unknown[] = []
    const watcher = new DocumentSocket(id, { kind: 'sections', sections: ['properties'] }, {
      canWrite: () => false,
      onSectionEvent: (event) => sections.push(event.value),
    })
    sockets.push(watcher)
    watcher.connect()
    await vi.waitFor(() => expect(transport.subscribes(id)).toBe(2))
    acknowledge(transport, id, 'sections')
    await vi.waitFor(() =>
      expect(sections.at(-1)).toEqual(contentOf(server).properties),
    )

    const kept = options.before
      ? await replica.write((doc) => {
          const update = doc.setProperty('kept', '"B0"')
          server.applyUpdate(update)
          return update
        })
      : null
    if (kept) ack(transport, id)

    let refusedUpdate: Uint8Array = new Uint8Array()
    const B = await replica.write((doc) => {
      refusedUpdate = Y.mergeUpdates([
        doc.setProperty('local', '"B"'),
        ...(options.sameList
          ? [doc.insertPageBlock(1, JSON.stringify(block(LOCAL_BLOCK, 'Local')))]
          : []),
      ])
      return refusedUpdate
    })
    const B2 = options.before
      ? await replica.write((doc) => doc.setProperty('local', '"B2"'))
      : null
    await vi.waitFor(() => expect(sections.at(-1)).toMatchObject({ local: options.before ? 'B2' : 'B' }))

    const C = remote.setProperty('remote', '"C"')
    const list = options.sameList
      ? remote.insertPageBlock(1, JSON.stringify(block(REMOTE_BLOCK, 'Remote')))
      : null
    for (const update of [C, list]) {
      if (!update) continue
      server.applyUpdate(update)
      transport.receiveBinary(binaryFrame(id, update))
    }
    expect(contentOf(replica.current()).properties.remote).toBe('C')

    reject(transport, id)

    // In the frame the refusal arrives: the replica is what the server
    // stored (A + C, and B0), rebuilt from the confirmed state.
    const stored = contentOf(server)
    expect(stored.properties.local).toBeUndefined()
    expect(stored.properties.remote).toBe('C')
    expect(stored.blocks).toEqual(
      options.sameList
        ? ['b1:First', 'b4:Remote', 'b2:Second']
        : ['b1:First', 'b2:Second'],
    )
    expect(contentOf(replica.current())).toEqual(stored)
    expect(transport.subscribes(id)).toBe(2)
    expect(await B.outcome).toBe('refused')
    await vi.waitFor(() => expect(sections.at(-1)).toEqual(stored.properties))
    await vi.waitFor(async () => expect(await readPendingUpdates(id)).toEqual([]))
    // B2, sent on top of B, is refused for its missing predecessors.
    if (B2) {
      reject(transport, id)
      expect(await B2.outcome).toBe('refused')
    }
    if (kept) expect(await kept.outcome).toBe('stored')

    // The rebuilt copy writes under a new client id, which the server's
    // state takes.
    let next: Uint8Array = new Uint8Array()
    const written = await replica.write((doc) => {
      next = doc.setProperty('next', '"E"')
      return next
    })
    expect(written.key).not.toBeNull()
    expect(clientOf(next)).not.toBe(clientOf(refusedUpdate))
    expect(acceptedOn(server.encodeState(), next)).toBe(true)
    server.applyUpdate(next)
    ack(transport, id)
    expect(await written.outcome).toBe('stored')

    if (options.after) {
      const D = remote.setProperty('after', '"D"')
      server.applyUpdate(D)
      transport.receiveBinary(binaryFrame(id, D))
    }
    const expected = contentOf(server)
    expect(contentOf(replica.current())).toEqual(expected)
    if (options.echo) {
      for (const update of [C, list]) {
        if (update) transport.receiveBinary(binaryFrame(id, update))
      }
      expect(contentOf(replica.current())).toEqual(expected)
    }
    await vi.waitFor(() => expect(sections.at(-1)).toEqual(expected.properties))
    expect(transport.subscribes(id)).toBe(2)
    expect(refused).toEqual([id])
  }

  // FR-SYNC-037
  it('rolls back a refused write after a remote update arrived, keeping the remote one', async () => {
    await rejectAfterRemote(documentId('0190a000-0000-7000-8000-000000000403'), {})
  })

  // FR-SYNC-037
  it('rolls back a refused write that interleaved with a remote one, with later, earlier, and repeated updates', async () => {
    await rejectAfterRemote(documentId('0190a000-0000-7000-8000-000000000404'), {
      sameList: true,
      before: true,
      after: true,
      echo: true,
    })
  })

  // FR-COLLAB-018, FR-SYNC-037: a final refusal naming no update (a
  // transfer over the size limit, which never completed) settles the
  // chunked update sent first, like any final refusal.
  it('refuses the chunked update a final refusal without an id answers', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000040b')
    const { replica, transport } = await loaded(id)
    const large = await replica.write((doc) =>
      doc.setProperty('notes', JSON.stringify('x'.repeat(300_000))),
    )
    expect(transport.binaryFrames().length).toBeGreaterThan(1)

    transport.receiveJSON({
      type: 'update_rejected',
      document_id: id,
      update_id: null,
      message: 'Yrs update exceeds the 256 MiB transfer limit',
      retry: false,
    })

    expect(await large.outcome).toBe('refused')
    expect(contentOf(replica.current()).properties.notes).toBeUndefined()
    expect(transport.subscribes(id)).toBe(1)
    await vi.waitFor(async () => expect(await readPendingUpdates(id)).toEqual([]))
  })

  // FR-SYNC-038
  it('rolls back a write that requires a document whose creation is refused', async () => {
    const listId = documentId('0190a000-0000-7000-8000-000000000405')
    const entry = documentId('0190a000-0000-7000-8000-000000000406')
    const { replica: list, transport } = await loaded(listId)

    const made = createLocalDocument(
      { content_type: 'page' },
      (doc) => [doc.setProperty('title', '"Milk"')],
      entry,
    )
    const written = await list.write(
      (doc) => doc.setProperty('entries', JSON.stringify([entry])),
      { requires: [entry] },
    )
    await made
    expect(contentOf(list.current()).properties.entries).toEqual([entry])
    // And a change to the new document itself.
    const own = await hold(entry).write((doc) => doc.setProperty('done', 'true'))
    await vi.waitFor(async () => expect(await readPendingUpdates(entry)).toHaveLength(1))

    // While the dependent write is discarded, the refused creation is still
    // queued, so nothing holding content back lets the write go first.
    const queuedMeanwhile: boolean[] = []
    void written.outcome.then(() => {
      queuedMeanwhile.push(isUnsyncedDocument(entry) && hasQueuedCreations())
    })
    // One notice tells of the refused creation; the rollback it causes is
    // not told again.
    const heard: unknown[] = []
    stops.push(onUpdatesRefused((event) => heard.push(event)))
    vi.mocked(graphqlRequest).mockRejectedValueOnce(
      new ApiError(200, 'Forbidden', 'FORBIDDEN'),
    )
    const client = new WorkspaceClient({ isOnline: () => true })
    await client.flushDocumentMutations()

    expect(queuedMeanwhile).toEqual([true])
    expect(heard).toEqual([])
    expect(isUnsyncedDocument(entry)).toBe(false)
    expect(await written.outcome).toBe('refused')
    // The refused document's own changes are discarded with it.
    expect(await own.outcome).toBe('refused')
    expect(await readPendingUpdates(entry)).toEqual([])
    expect(await readPendingUpdates(listId)).toEqual([])
    // The list is shown as the server has it at once, from its confirmed
    // state; nothing is asked of the server.
    expect(contentOf(list.current()).properties.entries).toBeUndefined()
    expect(transport.subscribes(listId)).toBe(1)
    // Nothing that named the refused document ever reached the server.
    expect(transport.binaryFrames()).toHaveLength(0)
  })

  // FR-SYNC-037
  it('refuses every write once the server dropped the document, also after it loaded', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000040a')
    const { replica, transport } = await loaded(id)
    await replica.write((doc) => doc.setProperty('before', '1'))

    transport.receiveJSON({ type: 'error', document_id: id, message: 'Forbidden' })

    await expect(
      replica.write((doc) => doc.setProperty('after', '1')),
    ).rejects.toThrow('The document is no longer available')
    expect(transport.binaryFrames()).toHaveLength(1)
  })

  // FR-SYNC-010, DR-0051
  it('makes a document that is usable at once, also offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const flush = vi.fn(async () => false)
    setCreationFlush(flush)
    const id = documentId('0190a000-0000-7000-8000-000000000407')

    // A document read by name: a page writes its user properties by id
    // (DR-0068 (l)).
    const made = createLocalDocument(
      { content_type: 'note' },
      (doc) => [doc.setProperty('title', '"Milk"'), doc.setProperty('done', 'false')],
      id,
    )
    const replica = hold(id)

    // Before anything is stored: no server, no wait.
    expect(isUnsyncedDocument(id)).toBe(true)
    expect(contentOf(replica.current()).properties).toMatchObject({
      title: 'Milk',
      done: false,
    })
    const summary = await made
    expect(summary).toMatchObject({ id, properties: { title: 'Milk' } })
    expect(readDocumentMutations()).toMatchObject([
      { kind: 'create', id, properties: { content_type: 'note' } },
    ])
    expect(readDocumentMutations()[0]?.update).toEqual(expect.any(String))
    expect(await readCachedState(id)).not.toBeNull()
    expect(flush).toHaveBeenCalledTimes(1)

    const { key } = await replica.write((doc) => doc.setProperty('done', 'true'))
    expect(contentOf(replica.current()).properties.done).toBe(true)
    await vi.waitFor(async () =>
      expect((await readPendingUpdates(id)).map((entry) => entry.key)).toEqual([key]),
    )
  })

  // FR-SYNC-011, FR-SYNC-038
  it('a write that names a document created in the same tick is held until the creation is stored', async () => {
    const listId = documentId('0190a000-0000-7000-8000-000000000408')
    const entry = documentId('0190a000-0000-7000-8000-000000000409')
    const { replica: list, transport } = await loaded(listId)
    const flush = vi.fn(async () => true)
    setCreationFlush(flush)

    const made = createLocalDocument(
      { content_type: 'page' },
      (doc) => [doc.setProperty('title', '"Milk"')],
      entry,
    )
    // Queued before anything was awaited.
    expect(isUnsyncedDocument(entry)).toBe(true)
    expect(hasQueuedCreations()).toBe(true)
    const written = list.write(
      (doc) => doc.setProperty('entries', JSON.stringify([entry])),
      { requires: [entry] },
    )
    const { key } = await written
    await made
    expect(flush).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(transport.binaryFrames()).toHaveLength(0)
    expect(await readPendingUpdates(listId)).toMatchObject([
      { key, requires: [entry] },
    ])

    // The server stores the creation, as the creation queue's flush does.
    removeDocumentMutation(entry)
    documentSynced(entry)
    await replayPendingContent()

    await vi.waitFor(() => expect(transport.binaryFrames()).toHaveLength(1))
    expect([...(transport.binaryFrames()[0]?.subarray(0, 16) ?? [])]).toEqual([
      ...documentIdBytes(listId),
    ])
    ack(transport, listId)
    expect(await updateOutcome(key ?? '')).toBe('stored')
  })

  // FR-COLLAB-090: creating a document with an active comment reconciles
  // `map:commenters` inside the creation update (`buildContent`).
  it('reconciles map:commenters when creating a document with initial comments', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    setCreationFlush(vi.fn(async () => false))
    const id = documentId('0190a000-0000-7000-8000-000000000410')
    const author = '0190a000-0000-7000-8000-00000000a410'

    const made = createLocalDocument(
      { content_type: 'page' },
      (doc) => [
        doc.setPageBlocks(
          JSON.stringify([{ id: 'cmts-init', type: 'comments', comments: {} }]),
        ),
        doc.addBlocks(
          JSON.stringify([
            {
              block: {
                id: 'c-init',
                type: 'comment',
                author,
                body: '<p>Initial note</p>',
                createdAt: '2026-12-12T09:00:00Z',
              },
              parent: 'cmts-init',
            },
          ]),
        ),
      ],
      id,
    )
    const replica = hold(id)
    const current = replica.current()
    expect(current).not.toBeNull()
    expect(JSON.parse(current?.commenters() ?? '[]')).toEqual([author])
    await made
    const cached = await readCachedState(id)
    expect(cached).not.toBeNull()
    const restored = new WasmCrdtDocument()
    try {
      restored.applyUpdate(cached as Uint8Array)
      expect(JSON.parse(restored.commenters())).toEqual([author])
    } finally {
      restored.free()
    }
  })
})
