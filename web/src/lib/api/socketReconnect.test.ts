import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, newSectionId } from '@/lib/models/ids'
import { cacheDocumentInitial, snapshotFromState } from './offline'
import { setSessionEndedHandler } from './sessionEnd'
import { DocumentSocket, reconnectAccess, subscribeAccess } from './socket'
import { initWasm, WasmCrdtDocument } from './wasm'

class OpenWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: OpenWebSocket[] = []

  readyState = OpenWebSocket.CONNECTING
  binaryType = 'blob'
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  readonly sent: Array<string | ArrayBuffer> = []

  constructor(readonly url: string) {
    OpenWebSocket.instances.push(this)
    queueMicrotask(() => {
      if (this.readyState !== OpenWebSocket.CONNECTING) return
      this.readyState = OpenWebSocket.OPEN
      this.onopen?.(new Event('open'))
    })
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data)
  }

  close(): void {
    if (this.readyState === OpenWebSocket.CLOSED) return
    this.readyState = OpenWebSocket.CLOSED
    this.onclose?.(new CloseEvent('close', { code: 1000 }))
  }

  /** The server closes the connection with `code`. */
  serverClose(code: number): void {
    this.readyState = OpenWebSocket.CLOSED
    this.onclose?.(new CloseEvent('close', { code }))
  }

  receiveJSON(message: unknown): void {
    this.onmessage?.(
      new MessageEvent('message', { data: JSON.stringify(message) }),
    )
  }

  receiveBinary(frame: ArrayBuffer): void {
    this.onmessage?.(new MessageEvent('message', { data: frame }))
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

async function pageState(title: string): Promise<Uint8Array> {
  const document = new WasmCrdtDocument()
  document.defineShape(
    'page',
    JSON.stringify({ title: 'string', done: 'boolean' }),
  )
  document.setSection('title', JSON.stringify(title))
  document.setSection('done', JSON.stringify(false))
  document.setPageBlocks(
    JSON.stringify([{ id: newSectionId(), type: 'text', value: '<p>Body</p>' }]),
  )
  return document.encodeState()
}

async function openedSocket(): Promise<OpenWebSocket> {
  await vi.waitFor(() =>
    expect(
      OpenWebSocket.instances.some(
        (instance) => instance.readyState === OpenWebSocket.OPEN,
      ),
    ).toBe(true),
  )
  const socket = OpenWebSocket.instances.at(-1)
  if (!socket) throw new Error('WebSocket was not created')
  return socket
}

describe('document socket reconnect', () => {
  beforeAll(async () => {
    await initWasm()
  })

  beforeEach(() => {
    OpenWebSocket.instances = []
    vi.stubGlobal('WebSocket', OpenWebSocket)
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('waits for the server after a deliberate unsubscribe', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000b21')
    await cacheDocumentInitial(id, await pageState('Cached title'))

    const first = new DocumentSocket(id, { kind: 'stream' }, {
      canWrite: () => false,
    })
    first.connect()
    await openedSocket()
    first.close()

    const initialTitles: string[] = []
    const second = new DocumentSocket(id, { kind: 'document' }, {
      canWrite: () => false,
      onInitial(state) {
        void snapshotFromState(state).then((snapshot) => {
          initialTitles.push(String(snapshot.sections.title))
        })
      },
    })
    second.connect()
    const transport = await openedSocket()

    // A deliberate close must not make the next socket treat itself as
    // offline and emit cached state before the server answers.
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(initialTitles).toEqual([])

    const serverState = await pageState('Server title')
    transport.receiveJSON({
      type: 'subscribed',
      document_id: id,
      scope: 'document',
      last_event_id: 0,
    })
    transport.receiveBinary(binaryFrame(id, serverState))

    await vi.waitFor(() =>
      expect(initialTitles).toContain('Server title'),
    )
    second.close()
  })
})

describe('ended session on the transport', () => {
  beforeEach(() => {
    OpenWebSocket.instances = []
    vi.stubGlobal('WebSocket', OpenWebSocket)
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
  })

  afterEach(() => {
    setSessionEndedHandler(null)
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  // FR-SESSION-010, FR-SESSION-011, FR-AUTH-017
  it('stops after a 4401 close until reconnectAccess, and reconnects after any other close', async () => {
    const ended = vi.fn()
    setSessionEndedHandler(ended)
    const unsubscribe = subscribeAccess(() => {})
    const first = await openedSocket()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    first.serverClose(4401)
    expect(ended).toHaveBeenCalledOnce()
    const afterEnd = OpenWebSocket.instances.length
    vi.advanceTimersByTime(60_000)
    // The same cookie is refused again: no reconnect timer.
    expect(OpenWebSocket.instances).toHaveLength(afterEnd)

    // Signing in again resumes the transport (FR-SESSION-013).
    reconnectAccess()
    expect(OpenWebSocket.instances).toHaveLength(afterEnd + 1)
    vi.useRealTimers()
    const resumed = await openedSocket()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    resumed.serverClose(1006)
    vi.advanceTimersByTime(60_000)
    expect(OpenWebSocket.instances.length).toBeGreaterThan(afterEnd + 1)
    expect(ended).toHaveBeenCalledOnce()
    unsubscribe()
  })
})
