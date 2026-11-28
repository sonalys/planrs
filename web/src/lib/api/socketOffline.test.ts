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
import { cacheDocumentInitial } from './offline'
import { DocumentSocket, markTransportOffline } from './socket'
import { initWasm, WasmCrdtDocument } from './wasm'

class HangingWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: HangingWebSocket[] = []

  readyState = HangingWebSocket.CONNECTING
  binaryType = 'blob'
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null

  constructor(readonly url: string) {
    HangingWebSocket.instances.push(this)
  }

  send(): void {}

  close(): void {
    this.readyState = HangingWebSocket.CLOSED
  }
}

async function cachedTitle(id: ReturnType<typeof documentId>, title: string) {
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
  await cacheDocumentInitial(id, document.encodeState())
}

describe('offline section subscriptions', () => {
  const sockets: DocumentSocket[] = []

  beforeAll(async () => {
    await initWasm()
  })

  beforeEach(() => {
    HangingWebSocket.instances = []
    vi.stubGlobal('WebSocket', HangingWebSocket)
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
  })

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('falls back to the cached section while the transport is still hanging', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000b11')
    await cachedTitle(id, 'Cached title')
    const values: unknown[] = []
    const socket = new DocumentSocket(
      id,
      { kind: 'sections', sections: ['title'] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          values.push(event.value)
        },
      },
    )
    sockets.push(socket)
    socket.connect()

    await vi.waitFor(() => expect(values).toContain('Cached title'), {
      timeout: 1_500,
    })
    // The fallback is a short grace period, not a network timeout.
    expect(HangingWebSocket.instances.length).toBeGreaterThan(0)
    expect(
      HangingWebSocket.instances.every((instance) => instance.readyState === 0),
    ).toBe(true)
  })

  it('uses the cache immediately once the transport is known offline', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000b12')
    await cachedTitle(id, 'Offline title')
    markTransportOffline()
    const values: unknown[] = []
    const socket = new DocumentSocket(
      id,
      { kind: 'sections', sections: ['title'] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          values.push(event.value)
        },
      },
    )
    sockets.push(socket)
    socket.connect()

    await vi.waitFor(() => expect(values).toContain('Offline title'), {
      timeout: 150,
    })
  })
})
