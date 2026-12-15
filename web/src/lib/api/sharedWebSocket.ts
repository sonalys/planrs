import SharedWsWorker from './wsSharedWorker?sharedworker'
import type { FrameSink } from './wireRuntime'
import type { TabToWorkerMessage, WorkerToTabMessage } from './wsSharedCore'

export interface HubWebSocket extends FrameSink {
  readyState: number
  binaryType: string
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  close(): void
}

const WS_CONNECTING = 0
const WS_OPEN = 1
const WS_CLOSED = 3

let sharedWorkerDisabled = false

function canUseSharedWorker(): boolean {
  return (
    !sharedWorkerDisabled &&
    typeof window !== 'undefined' &&
    typeof SharedWorker !== 'undefined'
  )
}

class SharedWorkerWebSocket implements HubWebSocket {
  readyState = WS_CONNECTING
  binaryType = 'arraybuffer'
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null

  private readonly worker: SharedWorker
  private readonly port: MessagePort
  private fallback: WebSocket | null = null
  private openedOnce = false
  private closed = false
  private readonly unloadHandler = () => {
    this.post({ type: 'close' })
  }

  constructor(
    private readonly url: string,
    forceReconnect: boolean,
  ) {
    this.worker = new SharedWsWorker({ name: 'planrs-ws-hub' })
    this.port = this.worker.port
    this.worker.onerror = () => {
      if (this.closed) return
      if (!this.openedOnce && !this.fallback) {
        sharedWorkerDisabled = true
        this.switchToDirectFallback()
        return
      }
      this.onerror?.(new Event('error'))
    }
    this.port.onmessage = (event: MessageEvent<WorkerToTabMessage>) => {
      if (this.closed || this.fallback) return
      this.handleWorkerMessage(event.data)
    }
    this.port.start()
    window.addEventListener('pagehide', this.unloadHandler)
    this.post({
      type: forceReconnect ? 'reconnect' : 'connect',
      url: this.url,
    })
  }

  send(frame: Uint8Array<ArrayBuffer>): void {
    if (this.fallback) {
      this.fallback.send(frame)
      return
    }
    if (this.readyState !== WS_OPEN || this.closed) return
    const copy = new Uint8Array(frame.byteLength)
    copy.set(frame)
    this.port.postMessage(
      { type: 'frame', data: copy.buffer } satisfies TabToWorkerMessage,
      [copy.buffer],
    )
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    window.removeEventListener('pagehide', this.unloadHandler)
    if (this.fallback) {
      this.readyState = WS_CLOSED
      const ws = this.fallback
      this.fallback = null
      ws.close()
      return
    }
    this.readyState = WS_CLOSED
    this.post({ type: 'close' })
    this.port.close()
  }

  private post(message: TabToWorkerMessage): void {
    try {
      this.port.postMessage(message)
    } catch {}
  }

  private handleWorkerMessage(message: WorkerToTabMessage): void {
    switch (message.type) {
      case 'open':
        this.openedOnce = true
        this.readyState = WS_OPEN
        this.onopen?.(new Event('open'))
        break
      case 'frame':
        this.onmessage?.(new MessageEvent('message', { data: message.data }))
        break
      case 'error':
        this.onerror?.(new Event('error'))
        break
      case 'close':
        this.closed = true
        this.readyState = WS_CLOSED
        window.removeEventListener('pagehide', this.unloadHandler)
        this.port.close()
        this.onclose?.(
          new CloseEvent('close', {
            code: message.code,
            reason: message.reason,
          }),
        )
        break
      case 'ping':
        this.post({ type: 'pong' })
        break
    }
  }

  private switchToDirectFallback(): void {
    this.port.close()
    let ws: WebSocket
    try {
      ws = new WebSocket(this.url)
    } catch {
      this.closed = true
      this.readyState = WS_CLOSED
      window.removeEventListener('pagehide', this.unloadHandler)
      this.onclose?.(new CloseEvent('close', { code: 1006, reason: '' }))
      return
    }
    ws.binaryType = this.binaryType as BinaryType
    this.fallback = ws
    ws.onopen = (event) => {
      this.readyState = ws.readyState
      this.onopen?.(event)
    }
    ws.onmessage = (event) => this.onmessage?.(event)
    ws.onerror = (event) => this.onerror?.(event)
    ws.onclose = (event) => {
      this.closed = true
      this.readyState = WS_CLOSED
      window.removeEventListener('pagehide', this.unloadHandler)
      this.onclose?.(event)
    }
  }
}

export function openHubWebSocket(
  url: string,
  forceReconnect = false,
): HubWebSocket {
  if (canUseSharedWorker()) {
    try {
      return new SharedWorkerWebSocket(url, forceReconnect)
    } catch {
      sharedWorkerDisabled = true
    }
  }
  return new WebSocket(url)
}
