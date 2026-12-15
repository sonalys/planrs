import { SharedWsMultiplexer, type TabToWorkerMessage } from './wsSharedCore'

interface SharedWorkerScopeLike {
  onconnect: ((event: MessageEvent) => void) | null
}

const HEARTBEAT_INTERVAL_MS = 30_000

const mux = new SharedWsMultiplexer((url) => new WebSocket(url))

setInterval(() => {
  mux.sweepDeadPorts()
}, HEARTBEAT_INTERVAL_MS)

const scope = globalThis as unknown as SharedWorkerScopeLike

scope.onconnect = (event: MessageEvent) => {
  const port = event.ports[0]
  if (!port) return
  const portId = mux.attach(port)
  port.onmessage = (incoming: MessageEvent<TabToWorkerMessage>) => {
    mux.handleMessage(portId, incoming.data)
  }
  port.onmessageerror = () => {
    mux.detach(portId)
  }
  port.start()
}
