import { describe, expect, it, vi } from 'vitest'
import { serverFrameEvent, updateFrameEvent } from '@/test/wireFrames'

vi.mock('@/lib/api/graphql', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/graphql')>()),
  graphqlRequest: vi.fn(),
}))
// The device owner is confirmed: queued creations may be sent.
vi.mock('./session.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session.svelte')>()),
  replayAllowed: () => true,
}))

import { ApiError } from '@/lib/api/client'
import { graphqlRequest } from '@/lib/api/graphql'
import { cacheLocalUpdate, newUpdateKey } from '@/lib/api/offline'
import {
  claimRefusal,
  DocumentSocket,
  onUpdatesRefused,
  setReplayEnabled,
  type UpdatesRefused,
  updateOutcome,
} from '@/lib/api/socket'
import { initWasm, updateId, WasmCrdtDocument } from '@/lib/api/wasm'
import { queueLocalCreation } from '@/lib/api/workspaceSocket'
import { documentId } from '@/lib/models/ids'
import { indexStateWithFolder } from '@/test/crdtFixtures'
import { workspace } from './connection.svelte'
import { documentsState } from './documents.svelte'
import { noticesState } from './notices.svelte'

/*
 * Requirements (FR-SYNC-037, DR-0051): when the server finally refuses
 * changes, the member is told what could not be saved, once. A writer that
 * tells the member itself claims its refusal, and the generic notice stays
 * away.
 */
/** A transport the test answers for the server. */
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
    this.readyState = FakeWebSocket.CLOSED
  }

  receive(message: ArrayBuffer | ({ type: string } & Record<string, unknown>)): void {
    this.onmessage?.(
      message instanceof ArrayBuffer
        ? updateFrameEvent(message)
        : serverFrameEvent(message),
    )
  }
}

function frame(id: string, update: Uint8Array): ArrayBuffer {
  const bytes = new Uint8Array(16 + update.length)
  const compact = id.replaceAll('-', '')
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16)
  }
  bytes.set(update, 16)
  return bytes.buffer
}

/**
 * A write to a document the fake server holds, sent and awaiting its
 * answer; `refuse` answers it with a final refusal.
 */
async function writeOnServer(id: ReturnType<typeof documentId>) {
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  setReplayEnabled(true)
  await initWasm()
  const document = new WasmCrdtDocument()
  document.setProperty('title', JSON.stringify('A'))
  const socket = new DocumentSocket(id, { kind: 'stream' }, {})
  socket.connect()
  await vi.waitFor(() =>
    expect(FakeWebSocket.instances.at(-1)?.readyState).toBe(FakeWebSocket.OPEN),
  )
  const transport = FakeWebSocket.instances.at(-1) as FakeWebSocket
  await vi.waitFor(() => expect(transport.sent.length).toBeGreaterThan(0))
  transport.receive({ type: 'subscribed', document_id: id, scope: 'stream', last_event_id: 0 })
  transport.receive(frame(id, document.encodeState()))
  await vi.waitFor(() => expect(socket.hasInitialState()).toBe(true))
  const update = document.setProperty('done', 'true')
  const key = socket.sendUpdate(update)
  if (!key) throw new Error('nothing was stored')
  return {
    key,
    refuse: () =>
      transport.receive({
        type: 'update_rejected',
        document_id: id,
        // FR-COLLAB-018: the answer names the update by its id.
        update_id: updateId(update),
        message: 'Forbidden',
        retry: false,
      }),
    close: () => {
      socket.close()
      vi.unstubAllGlobals()
    },
  }
}

describe('changes the server refused', () => {
  /** A pending write to `list` that names `entry`, a document made here. */
  async function writeNaming(
    list: ReturnType<typeof documentId>,
    entry: ReturnType<typeof documentId>,
  ): Promise<string> {
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const key = newUpdateKey()
    await cacheLocalUpdate(list, key, update, [entry])
    return key
  }

  // FR-SYNC-037
  it('names the document whose changes could not be saved', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000b01')
    documentsState.pageTitles = { ...documentsState.pageTitles, [id]: 'Groceries' }
    const write = await writeOnServer(id)
    noticesState.editorNotice = ''
    try {
      write.refuse()

      await expect
        .poll(() => noticesState.editorNotice)
        .toBe('Some changes to “Groceries” could not be saved: Forbidden')
      expect(noticesState.noticeTone).toBe('error')
    } finally {
      write.close()
    }
  })

  // FR-SYNC-037
  it('leaves the notice to a writer that claimed the refusal', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000b03')
    const write = await writeOnServer(id)
    void updateOutcome(write.key).then((outcome) => {
      if (outcome === 'refused') claimRefusal(write.key)
    })
    noticesState.editorNotice = ''
    try {
      write.refuse()
      expect(await updateOutcome(write.key)).toBe('refused')
      await new Promise((resolve) => setTimeout(resolve, 25))

      expect(noticesState.editorNotice).toBe('')
    } finally {
      write.close()
    }
  })

  /** The server refuses the creation queued on this device. */
  async function refuseCreation(): Promise<void> {
    vi.mocked(graphqlRequest).mockRejectedValueOnce(
      new ApiError(200, 'Forbidden', 'FORBIDDEN'),
    )
    await workspace.flushDocumentMutations()
  }

  // FR-SYNC-038
  it('tells once what a refused creation took with it, naming it', async () => {
    const entry = documentId('0190a000-0000-7000-8000-000000000b05')
    const list = documentId('0190a000-0000-7000-8000-000000000b06')
    documentsState.pageTitles = { ...documentsState.pageTitles, [entry]: 'Milk' }
    queueLocalCreation({ id: entry, properties: { content_type: 'page' } })
    await writeNaming(list, entry)
    const heard: UpdatesRefused[] = []
    const stop = onUpdatesRefused((event) => heard.push(event))
    noticesState.editorNotice = ''
    try {
      await refuseCreation()

      await expect
        .poll(() => noticesState.editorNotice)
        .toBe(
          '“Milk” could not be saved to the server and was removed, with the changes that named it: Forbidden',
        )
      // Not once more for the list the refusal rolled back.
      expect(heard).toEqual([])
    } finally {
      stop()
    }
  })

  // FR-SYNC-038
  it('leaves a refused creation to the writer that claimed the write naming it', async () => {
    const entry = documentId('0190a000-0000-7000-8000-000000000b07')
    const list = documentId('0190a000-0000-7000-8000-000000000b08')
    queueLocalCreation({ id: entry, properties: { content_type: 'page' } })
    const key = await writeNaming(list, entry)
    void updateOutcome(key).then((outcome) => {
      if (outcome === 'refused') claimRefusal(key)
    })
    noticesState.editorNotice = ''

    await refuseCreation()
    await new Promise((resolve) => setTimeout(resolve, 25))

    expect(noticesState.editorNotice).toBe('')
  })
})
