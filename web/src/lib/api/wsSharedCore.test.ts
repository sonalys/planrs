import { describe, expect, it, vi } from 'vitest'
import { newDocumentId } from '@/lib/models/ids'
import { decodeClientFrame } from '@/test/wireCodec'
import { serverFrameEvent } from '@/test/wireFrames'
import { CHUNK_SIZE, chunkFrames } from './chunks'
import { openHubWebSocket } from './sharedWebSocket'
import { decodeServerFrame, encodeClientMessage, type ServerMessage } from './wire'
import {
  SharedWsMultiplexer,
  type SharedPort,
  type UnderlyingSocket,
  type WorkerToTabMessage,
} from './wsSharedCore'

class MockSocket implements UnderlyingSocket {
  readyState = 0
  binaryType = 'arraybuffer'
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  readonly sent: Uint8Array[] = []
  closed = false

  constructor(readonly url: string) {}

  send(frame: Uint8Array<ArrayBuffer>): void {
    this.sent.push(frame.slice())
  }

  close(): void {
    this.closed = true
    this.readyState = 3
  }

  open(): void {
    this.readyState = 1
    this.onopen?.(new Event('open'))
  }

  deliver(...messages: Array<{ type: string } & Record<string, unknown>>): void {
    this.onmessage?.(serverFrameEvent(...messages))
  }

  emitClose(code: number, reason = ''): void {
    this.readyState = 3
    this.onclose?.(new CloseEvent('close', { code, reason }))
  }
}

class MockPort implements SharedPort {
  readonly received: WorkerToTabMessage[] = []

  postMessage(message: WorkerToTabMessage): void {
    this.received.push(message)
  }

  serverMessages(): ServerMessage[] {
    return this.received.flatMap((entry) =>
      entry.type === 'frame'
        ? decodeServerFrame(new Uint8Array(entry.data))
        : [],
    )
  }

  clear(): void {
    this.received.length = 0
  }
}

function clientFrame(
  message: Parameters<typeof encodeClientMessage>[0],
): ArrayBuffer {
  const bytes = encodeClientMessage(message)
  return bytes.slice().buffer
}

describe('SharedWsMultiplexer', () => {
  it('pools one socket across tabs and replays cached access_changed to joining tabs', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })

    const tab1 = new MockPort()
    const tab2 = new MockPort()
    const id1 = mux.attach(tab1)
    const id2 = mux.attach(tab2)

    mux.handleMessage(id1, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    expect(sockets).toHaveLength(1)
    sockets[0].open()
    expect(tab1.received).toEqual([{ type: 'open' }])

    sockets[0].deliver({
      type: 'access_changed',
      relations: [
        {
          subject_id: 'user:1',
          object_type: 'document',
          object_id: 'doc-1',
          relation: 'editor',
        },
      ],
    })
    expect(tab1.serverMessages()).toHaveLength(1)

    mux.handleMessage(id2, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    expect(sockets).toHaveLength(1)
    expect(tab2.received[0]).toEqual({ type: 'open' })
    expect(tab2.serverMessages()).toEqual([
      {
        type: 'access_changed',
        relations: [
          {
            subject_id: 'user:1',
            object_type: 'document',
            object_id: 'doc-1',
            relation: 'editor',
          },
        ],
      },
    ])
  })

  it('isolates subscribe replies and multi-chunk initial state per tab while broadcasting live updates', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })
    const docId = newDocumentId()
    const tab1 = new MockPort()
    const tab2 = new MockPort()
    const id1 = mux.attach(tab1)
    const id2 = mux.attach(tab2)

    mux.handleMessage(id1, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    sockets[0].open()
    mux.handleMessage(id2, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    tab1.clear()
    tab2.clear()

    mux.handleMessage(id1, {
      type: 'frame',
      data: clientFrame({
        type: 'subscribe',
        document_id: docId,
        mode: { kind: 'stream' },
        state_vector: new Uint8Array(),
        epoch: 0,
      }),
    })
    sockets[0].deliver(
      {
        type: 'subscribed',
        document_id: docId,
        scope: 'stream',
        last_event_id: 1,
        since: false,
        epoch: 0,
      },
      {
        type: 'update',
        document_id: docId,
        payload: new Uint8Array([1, 2, 3]),
      },
    )
    expect(tab1.serverMessages().map((m) => m.type)).toEqual([
      'subscribed',
      'update',
    ])
    expect(tab2.serverMessages()).toEqual([])
    tab1.clear()

    mux.handleMessage(id2, {
      type: 'frame',
      data: clientFrame({
        type: 'subscribe',
        document_id: docId,
        mode: { kind: 'stream' },
        state_vector: new Uint8Array([9]),
        epoch: 0,
      }),
    })
    const largeState = new Uint8Array(CHUNK_SIZE * 2 + 100).fill(7)
    const chunks = chunkFrames(largeState)
    expect(chunks.length).toBeGreaterThan(1)

    sockets[0].deliver({
      type: 'subscribed',
      document_id: docId,
      scope: 'stream',
      last_event_id: 2,
      since: true,
      epoch: 0,
    })
    for (const chunk of chunks) {
      sockets[0].deliver({
        type: 'update',
        document_id: docId,
        payload: chunk,
      })
    }

    expect(tab1.serverMessages()).toEqual([])
    expect(tab2.serverMessages().map((m) => m.type)).toEqual([
      'subscribed',
      ...chunks.map(() => 'update'),
    ])
    tab2.clear()

    sockets[0].deliver({
      type: 'update',
      document_id: docId,
      payload: new Uint8Array([42]),
    })
    expect(tab1.serverMessages()).toEqual([
      {
        type: 'update',
        document_id: docId,
        payload: new Uint8Array([42]),
      },
    ])
    expect(tab2.serverMessages()).toEqual([
      {
        type: 'update',
        document_id: docId,
        payload: new Uint8Array([42]),
      },
    ])
  })

  it('keeps FIFO subscribe replies aligned when an earlier tab detaches before reply arrives', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })
    const docId = newDocumentId()
    const tab1 = new MockPort()
    const tab2 = new MockPort()
    const id1 = mux.attach(tab1)
    const id2 = mux.attach(tab2)

    mux.handleMessage(id1, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    sockets[0].open()
    mux.handleMessage(id2, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    tab1.clear()
    tab2.clear()

    mux.handleMessage(id1, {
      type: 'frame',
      data: clientFrame({
        type: 'subscribe',
        document_id: docId,
        mode: { kind: 'stream' },
        state_vector: new Uint8Array([1]),
        epoch: 0,
      }),
    })
    mux.handleMessage(id2, {
      type: 'frame',
      data: clientFrame({
        type: 'subscribe',
        document_id: docId,
        mode: { kind: 'stream' },
        state_vector: new Uint8Array([2]),
        epoch: 0,
      }),
    })
    mux.detach(id1)

    sockets[0].deliver(
      {
        type: 'subscribed',
        document_id: docId,
        scope: 'stream',
        last_event_id: 1,
        since: true,
        epoch: 0,
      },
      {
        type: 'update',
        document_id: docId,
        payload: new Uint8Array([10]),
      },
    )
    expect(tab2.serverMessages()).toEqual([])

    sockets[0].deliver(
      {
        type: 'subscribed',
        document_id: docId,
        scope: 'stream',
        last_event_id: 2,
        since: true,
        epoch: 0,
      },
      {
        type: 'update',
        document_id: docId,
        payload: new Uint8Array([20]),
      },
    )
    expect(tab2.serverMessages()).toEqual([
      {
        type: 'subscribed',
        document_id: docId,
        scope: 'stream',
        last_event_id: 2,
        since: true,
        epoch: 0,
      },
      {
        type: 'update',
        document_id: docId,
        payload: new Uint8Array([20]),
      },
    ])
  })

  it('ref-counts unsubscribes and relays awareness between sibling tabs', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })
    const docId = newDocumentId()
    const tab1 = new MockPort()
    const tab2 = new MockPort()
    const id1 = mux.attach(tab1)
    const id2 = mux.attach(tab2)

    mux.handleMessage(id1, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    sockets[0].open()
    mux.handleMessage(id2, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })

    for (const id of [id1, id2]) {
      mux.handleMessage(id, {
        type: 'frame',
        data: clientFrame({
          type: 'subscribe',
          document_id: docId,
          mode: { kind: 'stream' },
          state_vector: new Uint8Array(),
          epoch: 0,
        }),
      })
    }
    sockets[0].sent.length = 0
    tab1.clear()
    tab2.clear()

    mux.handleMessage(id1, {
      type: 'frame',
      data: clientFrame({
        type: 'awareness',
        document_id: docId,
        update: new Uint8Array([5, 6]),
      }),
    })
    mux.handleMessage(id1, {
      type: 'frame',
      data: clientFrame({
        type: 'awareness_request',
        document_id: docId,
      }),
    })

    expect(tab1.serverMessages()).toEqual([])
    expect(tab2.serverMessages()).toEqual([
      {
        type: 'awareness',
        document_id: docId,
        update: new Uint8Array([5, 6]),
      },
      {
        type: 'awareness_request',
        document_id: docId,
      },
    ])

    sockets[0].sent.length = 0
    mux.handleMessage(id1, {
      type: 'frame',
      data: clientFrame({
        type: 'unsubscribe',
        document_id: docId,
        mode: { kind: 'stream' },
      }),
    })
    expect(sockets[0].sent).toHaveLength(0)

    mux.handleMessage(id2, {
      type: 'frame',
      data: clientFrame({
        type: 'unsubscribe',
        document_id: docId,
        mode: { kind: 'stream' },
      }),
    })
    expect(
      sockets[0].sent.flatMap((frame) => decodeClientFrame(frame)),
    ).toEqual([
      {
        type: 'unsubscribe',
        document_id: docId,
        mode: { kind: 'stream' },
      },
    ])
  })

  it('sweeps unresponsive ports and closes the shared socket when idle', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })
    const docId = newDocumentId()
    const tab1 = new MockPort()
    const tab2 = new MockPort()
    const id1 = mux.attach(tab1)
    const id2 = mux.attach(tab2)

    mux.handleMessage(id1, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    sockets[0].open()
    mux.handleMessage(id2, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    mux.handleMessage(id1, {
      type: 'frame',
      data: clientFrame({
        type: 'subscribe',
        document_id: docId,
        mode: { kind: 'stream' },
        state_vector: new Uint8Array(),
        epoch: 0,
      }),
    })
    sockets[0].sent.length = 0

    mux.sweepDeadPorts()
    expect(tab1.received.at(-1)).toEqual({ type: 'ping' })
    expect(tab2.received.at(-1)).toEqual({ type: 'ping' })
    mux.handleMessage(id2, { type: 'pong' })

    mux.sweepDeadPorts()
    expect(tab1.received.at(-1)).toEqual({
      type: 'close',
      code: 1006,
      reason: 'heartbeat timeout',
    })
    expect(
      sockets[0].sent.flatMap((frame) => decodeClientFrame(frame)),
    ).toEqual([
      {
        type: 'unsubscribe',
        document_id: docId,
        mode: { kind: 'stream' },
      },
    ])
    expect(sockets[0].closed).toBe(false)

    mux.sweepDeadPorts()
    expect(sockets[0].closed).toBe(true)
  })

  it('broadcasts close codes to all tabs and supports forced reconnect', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })
    const tab1 = new MockPort()
    const tab2 = new MockPort()
    const id1 = mux.attach(tab1)
    const id2 = mux.attach(tab2)

    mux.handleMessage(id1, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    sockets[0].open()
    mux.handleMessage(id2, { type: 'connect', url: 'ws://localhost/api/ws?wire=1' })
    tab1.clear()
    tab2.clear()

    mux.handleMessage(id2, { type: 'reconnect', url: 'ws://localhost/api/ws?wire=1' })
    expect(sockets).toHaveLength(2)
    expect(sockets[0].closed).toBe(true)
    sockets[1].open()
    expect(tab1.received).toEqual([{ type: 'open' }])
    expect(tab2.received).toEqual([{ type: 'open' }])

    sockets[1].emitClose(4401, 'session ended')
    expect(tab1.received.at(-1)).toEqual({
      type: 'close',
      code: 4401,
      reason: 'session ended',
    })
    expect(tab2.received.at(-1)).toEqual({
      type: 'close',
      code: 4401,
      reason: 'session ended',
    })
  })

  it('broadcasts document_reset and its following chunked state to every subscribed tab', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })
    const docId = newDocumentId()
    const tab1 = new MockPort()
    const tab2 = new MockPort()
    const id1 = mux.attach(tab1)
    const id2 = mux.attach(tab2)

    mux.handleMessage(id1, {
      type: 'connect',
      url: 'ws://localhost/api/ws?wire=12',
    })
    sockets[0].open()
    mux.handleMessage(id2, {
      type: 'connect',
      url: 'ws://localhost/api/ws?wire=12',
    })

    for (const id of [id1, id2]) {
      mux.handleMessage(id, {
        type: 'frame',
        data: clientFrame({
          type: 'subscribe',
          document_id: docId,
          mode: { kind: 'document' },
          state_vector: new Uint8Array(),
          epoch: 0,
        }),
      })
      sockets[0].deliver(
        {
          type: 'subscribed',
          document_id: docId,
          scope: 'document',
          last_event_id: 1,
          since: false,
          epoch: 0,
        },
        {
          type: 'update',
          document_id: docId,
          payload: new Uint8Array([1, 2]),
        },
      )
    }
    tab1.clear()
    tab2.clear()

    const resetState = new Uint8Array(CHUNK_SIZE * 2 + 32).fill(9)
    const chunks = chunkFrames(resetState)
    expect(chunks.length).toBeGreaterThan(1)

    sockets[0].deliver({
      type: 'document_reset',
      document_id: docId,
      id: 5,
      epoch: 1,
    })
    for (const chunk of chunks) {
      sockets[0].deliver({
        type: 'update',
        document_id: docId,
        payload: chunk,
      })
    }

    for (const tab of [tab1, tab2]) {
      const messages = tab.serverMessages()
      expect(messages[0]).toEqual({
        type: 'document_reset',
        document_id: docId,
        id: 5,
        epoch: 1,
      })
      expect(messages.slice(1).map((m) => m.type)).toEqual(
        chunks.map(() => 'update'),
      )
    }
  })

  it('routes document_reset and chunked state only to binary-subscribed tabs while sections-only tabs receive section_event', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })
    const docId = newDocumentId()
    const binaryTab = new MockPort()
    const sectionsTab = new MockPort()
    const binaryId = mux.attach(binaryTab)
    const sectionsId = mux.attach(sectionsTab)

    mux.handleMessage(binaryId, {
      type: 'connect',
      url: 'ws://localhost/api/ws?wire=12',
    })
    sockets[0].open()
    mux.handleMessage(sectionsId, {
      type: 'connect',
      url: 'ws://localhost/api/ws?wire=12',
    })

    mux.handleMessage(binaryId, {
      type: 'frame',
      data: clientFrame({
        type: 'subscribe',
        document_id: docId,
        mode: { kind: 'document' },
        state_vector: new Uint8Array(),
        epoch: 0,
      }),
    })
    sockets[0].deliver(
      {
        type: 'subscribed',
        document_id: docId,
        scope: 'document',
        last_event_id: 1,
        since: false,
        epoch: 0,
      },
      {
        type: 'update',
        document_id: docId,
        payload: new Uint8Array([1, 2]),
      },
    )

    mux.handleMessage(sectionsId, {
      type: 'frame',
      data: clientFrame({
        type: 'subscribe',
        document_id: docId,
        mode: { kind: 'sections', sections: ['properties'] },
        state_vector: new Uint8Array(),
        epoch: 0,
      }),
    })
    sockets[0].deliver({
      type: 'subscribed',
      document_id: docId,
      scope: 'sections',
      last_event_id: 1,
      sections: ['properties'],
      since: false,
      epoch: 0,
    })

    binaryTab.clear()
    sectionsTab.clear()

    const resetState = new Uint8Array(CHUNK_SIZE + 16).fill(7)
    const chunks = chunkFrames(resetState)
    sockets[0].deliver({
      type: 'document_reset',
      document_id: docId,
      id: 6,
      epoch: 1,
    })
    for (const chunk of chunks) {
      sockets[0].deliver({
        type: 'update',
        document_id: docId,
        payload: chunk,
      })
    }
    sockets[0].deliver({
      type: 'section_event',
      document_id: docId,
      id: 6,
      section: 'properties',
      present: true,
      value: { title: 'Snapshot Title' },
    })

    expect(binaryTab.serverMessages().map((m) => m.type)).toEqual([
      'document_reset',
      ...chunks.map(() => 'update'),
      'section_event',
    ])
    expect(sectionsTab.serverMessages()).toEqual([
      {
        type: 'section_event',
        document_id: docId,
        id: 6,
        section: 'properties',
        present: true,
        value: { title: 'Snapshot Title' },
      },
    ])
  })

  it('replays cached notifications_snapshot, deltas, and recurring_tasks_changed to joining tabs and refreshes on overflow', () => {
    const sockets: MockSocket[] = []
    const mux = new SharedWsMultiplexer((url) => {
      const socket = new MockSocket(url)
      sockets.push(socket)
      return socket
    })

    const tab1 = new MockPort()
    const tab2 = new MockPort()
    const tab3 = new MockPort()
    const id1 = mux.attach(tab1)
    const id2 = mux.attach(tab2)
    const id3 = mux.attach(tab3)

    mux.handleMessage(id1, {
      type: 'connect',
      url: 'ws://localhost/api/ws?wire=13',
    })
    sockets[0].open()
    sockets[0].deliver(
      {
        type: 'access_changed',
        relations: [],
      },
      {
        type: 'notifications_snapshot',
        items: [{ id: 'n-1', title: 'Initial' }],
        next_cursor: 'cur-1',
      },
      {
        type: 'recurring_tasks_changed',
        checked_at_ms: 1000,
        tasks: [{ task_id: 't-1', title: 'Water plants' }],
      },
    )
    sockets[0].deliver({
      type: 'notifications_changed',
      notification: { id: 'n-2', title: 'Live' },
    })

    mux.handleMessage(id2, {
      type: 'connect',
      url: 'ws://localhost/api/ws?wire=13',
    })
    expect(tab2.serverMessages()).toEqual([
      { type: 'access_changed', relations: [] },
      {
        type: 'notifications_snapshot',
        items: [{ id: 'n-1', title: 'Initial' }],
        next_cursor: 'cur-1',
      },
      {
        type: 'notifications_changed',
        notification: { id: 'n-2', title: 'Live' },
      },
      {
        type: 'recurring_tasks_changed',
        checked_at_ms: 1000,
        tasks: [{ task_id: 't-1', title: 'Water plants' }],
      },
    ])

    sockets[0].sent.length = 0
    for (let i = 0; i < 65; i += 1) {
      sockets[0].deliver({
        type: 'notifications_changed',
        notification: { id: `n-extra-${i}` },
      })
    }

    mux.handleMessage(id3, {
      type: 'connect',
      url: 'ws://localhost/api/ws?wire=13',
    })
    expect(
      sockets[0].sent.flatMap((frame) => decodeClientFrame(frame)),
    ).toEqual([{ type: 'refresh_notifications' }])

    sockets[0].sent.length = 0
    mux.handleMessage(id1, {
      type: 'frame',
      data: clientFrame({ type: 'refresh_notifications' }),
    })
    expect(
      sockets[0].sent.flatMap((frame) => decodeClientFrame(frame)),
    ).toEqual([{ type: 'refresh_notifications' }])
  })
})

describe('openHubWebSocket fallback', () => {
  it('falls back to direct WebSocket when SharedWorker is unavailable', () => {
    const created: Array<{ url: string }> = []
    class FakeWebSocket {
      readyState = 0
      binaryType = 'blob'
      onopen: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      send = vi.fn()
      close = vi.fn()
      constructor(readonly url: string) {
        created.push(this)
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal('SharedWorker', undefined)
    try {
      const socket = openHubWebSocket('ws://localhost/api/ws?wire=1')
      expect(socket).toBeInstanceOf(FakeWebSocket)
      expect(created).toHaveLength(1)
      expect(created[0].url).toBe('ws://localhost/api/ws?wire=1')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
