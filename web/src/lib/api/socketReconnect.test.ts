import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { documentId, newSectionId } from '../models/ids'
import { cacheDocumentInitial, snapshotFromState } from './offline'
import { DocumentSocket } from './socket'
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
  document.setPageSections(
    JSON.stringify([
      { id: newSectionId(), type: 'text', value: '<p>Body</p>' },
    ]),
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

    const first = new DocumentSocket(
      id,
      { kind: 'stream' },
      {
        canWrite: () => false,
      },
    )
    first.connect()
    await openedSocket()
    first.close()

    const initialTitles: string[] = []
    const second = new DocumentSocket(
      id,
      { kind: 'document' },
      {
        canWrite: () => false,
        onInitial(state) {
          void snapshotFromState(state).then((snapshot) => {
            initialTitles.push(String(snapshot.sections.title))
          })
        },
      },
    )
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

    await vi.waitFor(() => expect(initialTitles).toContain('Server title'))
    second.close()
  })
})
