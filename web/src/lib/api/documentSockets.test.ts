import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { sentCommands, serverFrameEvent, updateFrameEvent } from '@/test/wireFrames'
import { type DocumentId, documentId } from '@/lib/models/ids'

vi.mock('./graphql', () => ({ graphqlRequest: vi.fn() }))
vi.mock('./workspaceCore', () => ({
  applyWorkspaceCoreUpdate: vi.fn(async () => {}),
  seedWorkspaceCore: vi.fn(async () => {}),
  workspaceCoreDocument: vi.fn(),
  workspaceCoreDocuments: vi.fn(),
  workspaceCoreFolderRelations: vi.fn(async () => []),
  workspaceCoreRelations: vi.fn(async () => []),
}))

import { forgetDocumentWriters, withDocumentSocket } from './documentSockets'
import { resetUnsyncedDocuments } from './offline'
import { DocumentSocket, setReplayEnabled, updateOutcome } from './socket'
import { initWasm, updateId, WasmCrdtDocument } from './wasm'

/*
 * NFR-RELIABILITY-027: the one-off writes a tab makes to a document are made
 * under one CRDT client identity while the tab keeps that document's writer.
 * They run one at a time, each on a copy holding the tab's earlier writes
 * and the server's current state; a final refusal lets the writer go.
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

/** The state the server holds for every document of these tests. */
function serverState(): Uint8Array {
  const document = new WasmCrdtDocument()
  document.setProperty('title', JSON.stringify('Server'))
  const state = document.encodeState()
  document.free()
  return state
}

/** The client an update adds items for, and the clocks it covers. */
function authorOf(update: Uint8Array): { client: number; from: number; to: number } {
  const meta = Y.parseUpdateMeta(update)
  const clients = [...meta.to.keys()]
  expect(clients).toHaveLength(1)
  const client = clients[0] ?? -1
  // The same client the server names the update by (FR-COLLAB-018).
  expect(updateId(update).split(':')[0]).toBe(String(client))
  return { client, from: meta.from.get(client) ?? 0, to: meta.to.get(client) ?? 0 }
}

/** Subscriptions of `id` sent so far, on every connection. */
function subscribesOf(id: string): number {
  return FakeWebSocket.instances.reduce(
    (count, transport) => count + transport.subscribes(id),
    0,
  )
}

/** The connection open now. */
function openTransport(): FakeWebSocket | undefined {
  return FakeWebSocket.instances.findLast(
    (candidate) => candidate.readyState === FakeWebSocket.OPEN,
  )
}

/**
 * Answer the next subscription of `id`, once more than `subscribes` were
 * sent: acknowledge it and send the server's state.
 */
async function serveNext(id: string, subscribes: number): Promise<void> {
  let transport: FakeWebSocket | undefined
  await vi.waitFor(() => {
    expect(subscribesOf(id)).toBeGreaterThan(subscribes)
    transport = openTransport()
    expect(transport?.subscribes(id)).toBeGreaterThan(0)
  })
  if (!transport) throw new Error('no subscription')
  transport.receiveJSON({
    type: 'subscribed',
    document_id: id,
    scope: 'stream',
    last_event_id: 0,
  })
  transport.receiveBinary(binaryFrame(id, serverState()))
}

/** The update a write makes, and the key the socket stored it under. */
interface Written {
  update: Uint8Array
  key: string | null
}

/**
 * One write of `name` to `id`, answered by the server; resolves when done.
 * The server answers the first subscription after `subscribes` were sent.
 */
async function writeOnce(
  id: DocumentId,
  name: string,
  subscribes = subscribesOf(id),
): Promise<Written> {
  let written: Written | null = null
  const done = withDocumentSocket(id, (document, socket) => {
    const update = document.setProperty(name, JSON.stringify(name))
    written = { update, key: socket.sendUpdate(update) }
  })
  await serveNext(id, subscribes)
  await done
  if (!written) throw new Error('the write did not run')
  return written
}

describe('withDocumentSocket', () => {
  const sockets: DocumentSocket[] = []

  beforeEach(async () => {
    await initWasm()
    localStorage.clear()
    resetUnsyncedDocuments()
    forgetDocumentWriters()
    // Kept across tests: the hub may still use a connection an earlier test
    // opened (a rollback's own subscription holds it a while).
    vi.stubGlobal('WebSocket', FakeWebSocket)
    setReplayEnabled(true)
  })

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close()
    forgetDocumentWriters()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  // NFR-RELIABILITY-027
  it('makes consecutive writes to a document under one client', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000701')

    const first = authorOf((await writeOnce(id, 'first')).update)
    const second = authorOf((await writeOnce(id, 'second')).update)

    expect(second.client).toBe(first.client)
    // The second continues where the first ended: the copy kept it.
    expect(second.from).toBe(first.to)
  })

  // NFR-RELIABILITY-027
  it('runs writes started together one after the other, under one client', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000702')
    const events: string[] = []
    const updates: Uint8Array[] = []
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })

    const first = withDocumentSocket(id, async (document, socket) => {
      events.push('first:start')
      const update = document.setProperty('first', '1')
      updates.push(update)
      socket.sendUpdate(update)
      await held
      events.push('first:end')
    })
    const second = withDocumentSocket(id, (document, socket) => {
      events.push('second:start')
      const update = document.setProperty('second', '2')
      updates.push(update)
      socket.sendUpdate(update)
    })

    await serveNext(id, 0)
    await vi.waitFor(() => expect(events).toEqual(['first:start']))
    // The second has not even opened its socket while the first runs.
    const subscribes = subscribesOf(id)
    expect(subscribes).toBe(1)

    release()
    await first
    await serveNext(id, subscribes)
    await second

    expect(events).toEqual(['first:start', 'first:end', 'second:start'])
    const [a, b] = updates.map((update) => authorOf(update))
    expect(b?.client).toBe(a?.client)
    expect(b?.from).toBe(a?.to)
  })

  // NFR-RELIABILITY-027
  it('writes to different documents under different clients', async () => {
    const one = documentId('0190a000-0000-7000-8000-000000000703')
    const other = documentId('0190a000-0000-7000-8000-000000000704')

    const a = authorOf((await writeOnce(one, 'name')).update)
    const b = authorOf((await writeOnce(other, 'name')).update)

    expect(b.client).not.toBe(a.client)
  })

  // NFR-RELIABILITY-027
  it('lets the writer go when the server finally refuses a write', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000705')
    // Another document keeps the connection open for the answer.
    const keeper = new DocumentSocket(
      documentId('0190a000-0000-7000-8000-000000000706'),
      { kind: 'sections', sections: ['properties'] },
      { canWrite: () => false },
    )
    sockets.push(keeper)
    keeper.connect()

    const refused = await writeOnce(id, 'refused')
    const before = authorOf(refused.update)
    expect(refused.key).not.toBeNull()
    const transport = openTransport()
    if (!transport) throw new Error('the connection closed')
    // The rollback subscribes the document again for the server's state;
    // the next write shares that subscription.
    const subscribes = subscribesOf(id)
    transport.receiveJSON({
      type: 'update_rejected',
      document_id: id,
      update_id: updateId(refused.update),
      message: 'Forbidden',
      retry: false,
    })
    expect(await updateOutcome(refused.key ?? '')).toBe('refused')
    // The writer is let go once the outcome's watchers have run.
    await Promise.resolve()

    const after = authorOf((await writeOnce(id, 'next', subscribes)).update)

    expect(after.client).not.toBe(before.client)
    // Started from the server's state, without the refused edit.
    expect(after.from).toBe(0)
  })

  // NFR-RELIABILITY-027
  it('runs the next write after a write that failed, on a new copy', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000707')

    // The action edits the copy and fails before it sends the edit.
    let lost: Uint8Array | null = null
    const failed = withDocumentSocket(id, (document) => {
      lost = document.setProperty('lost', '1')
      throw new Error('not written')
    }).catch((error: unknown) => error)
    await serveNext(id, 0)
    expect(await failed).toEqual(new Error('not written'))
    if (!lost) throw new Error('the write did not run')

    const next = authorOf((await writeOnce(id, 'after')).update)
    // Not on the copy that holds the edit nobody was sent.
    expect(next.client).not.toBe(authorOf(lost).client)
    expect(next.from).toBe(0)
  })

  // NFR-RELIABILITY-027, FR-SYNC-037
  it("lets the writer go when another socket's edit of the document is rolled back", async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000708')
    const keeper = new DocumentSocket(
      documentId('0190a000-0000-7000-8000-000000000709'),
      { kind: 'sections', sections: ['properties'] },
      { canWrite: () => false },
    )
    sockets.push(keeper)
    keeper.connect()
    const kept = authorOf((await writeOnce(id, 'kept')).update)

    // An editor of the document sends an edit the server refuses.
    // It shares the subscription the hub keeps for the write's answer,
    // which the server answers now.
    const editor = new DocumentSocket(id, { kind: 'stream' }, {})
    sockets.push(editor)
    editor.connect()
    await serveNext(id, 0)
    await editor.waitForInitial(3_000)
    const other = new WasmCrdtDocument()
    other.loadSnapshot(serverState())
    const edit = other.setProperty('refused', '1')
    other.free()
    const key = editor.sendUpdate(edit)
    if (typeof key !== 'string') throw new Error('the edit was not sent')
    const transport = openTransport()
    if (!transport) throw new Error('the connection closed')
    transport.receiveJSON({
      type: 'update_rejected',
      document_id: id,
      update_id: updateId(edit),
      message: 'Forbidden',
      retry: false,
    })
    expect(await updateOutcome(key)).toBe('refused')
    await Promise.resolve()

    // The writer's copy may hold what was discarded: the next write is made
    // on a new one. It reads the state from the editor's subscription.
    let next: Uint8Array | null = null
    await withDocumentSocket(id, (document, socket) => {
      next = document.setProperty('next', '1')
      socket.sendUpdate(next)
    })
    if (!next) throw new Error('the write did not run')
    expect(authorOf(next).client).not.toBe(kept.client)
  })

  // FR-COLLAB-032
  it('registers the members a write leaves the document mentioning', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000070a')
    const member = '0190a000-0000-7000-8000-0000000007aa'
    const send = vi.spyOn(DocumentSocket.prototype, 'sendUpdate')
    const done = withDocumentSocket(id, (document, socket) => {
      socket.sendUpdate(
        document.setProperty(
          'owner',
          JSON.stringify({ type: 'user', value: { $user: member } }),
        ),
      )
    })
    await serveNext(id, subscribesOf(id))
    await done

    // The write, then the register in line with it.
    const updates = send.mock.calls.map(([update]) => update)
    expect(updates).toHaveLength(2)
    const copy = new WasmCrdtDocument()
    for (const update of updates) copy.applyUpdate(update)
    expect(JSON.parse(copy.mentions())).toEqual([member])
    copy.free()

    // A write that leaves the mentions as they were sends nothing more.
    send.mockClear()
    await writeOnce(id, 'title')
    expect(send).toHaveBeenCalledTimes(1)
  })

  // FR-COLLAB-090
  it('registers the members with active comments after a write', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000070b')
    const member = '0190a000-0000-7000-8000-0000000007bb'
    const send = vi.spyOn(DocumentSocket.prototype, 'sendUpdate')
    const done = withDocumentSocket(id, (document, socket) => {
      socket.sendUpdate(
        document.setPageBlocks(
          JSON.stringify([{ id: 'cmts1', type: 'comments', comments: {} }]),
        ),
      )
      socket.sendUpdate(
        document.addBlocks(
          JSON.stringify([
            {
              block: {
                id: 'c1',
                type: 'comment',
                author: member,
                body: 'Hello',
                createdAt: '2026-12-12T08:00:00Z',
              },
              parent: 'cmts1',
            },
          ]),
        ),
      )
    })
    await serveNext(id, subscribesOf(id))
    await done

    const updates = send.mock.calls.map(([update]) => update)
    expect(updates).toHaveLength(3)
    const copy = new WasmCrdtDocument()
    for (const update of updates) copy.applyUpdate(update)
    expect(JSON.parse(copy.commenters())).toEqual([member])
    copy.free()

    // A write that leaves comments unchanged sends no extra reconcile update.
    send.mockClear()
    await writeOnce(id, 'title')
    expect(send).toHaveBeenCalledTimes(1)
  })
})
