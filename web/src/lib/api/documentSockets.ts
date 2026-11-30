import type { DocumentId } from '@/lib/models/ids'
import { readPendingUpdates } from './offline'
import { DocumentSocket } from './socket'
import type { PageSectionEntry } from '@/lib/models/types'
import { WasmCrdtDocument } from './wasm'

/** Read a page's initial CRDT update without keeping a socket open. */
export async function readPageState(id: DocumentId): Promise<Uint8Array> {
  const sourceSocket = new DocumentSocket(id, { kind: 'stream' }, {})
  sourceSocket.connect()
  try {
    return await sourceSocket.waitForInitial(15_000)
  } finally {
    sourceSocket.close()
  }
}

export function writeTemplateProperties(
  document: WasmCrdtDocument,
  pageSocket: DocumentSocket,
  properties: Record<string, unknown>,
): void {
  for (const [name, value] of Object.entries(properties)) {
    const update = document.setProperty(name, JSON.stringify(value))
    if (update.length > 0) pageSocket.sendUpdate(update)
  }
}

export function writeTemplatePageBlocks(
  document: WasmCrdtDocument,
  pageSocket: DocumentSocket,
  sections: PageSectionEntry[],
): void {
  const update = document.setPageBlocks(JSON.stringify(sections))
  if (update.length > 0) pageSocket.sendUpdate(update)
}

export async function withDocumentSocket(
  id: DocumentId,
  action: (
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
  ) => void | Promise<void>,
  barrierSection?: string,
): Promise<void> {
  const pageSocket = new DocumentSocket(id, { kind: 'stream' }, {})
  pageSocket.connect()
  try {
    const initial = await pageSocket.waitForInitial(30_000)
    const document = new WasmCrdtDocument()
    document.loadSnapshot(initial)
    await action(document, pageSocket)
    if (barrierSection) await pageSocket.requestSection(barrierSection)
  } finally {
    pageSocket.close()
  }
}

export async function withPageSocket(
  id: DocumentId,
  action: (
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
  ) => void | Promise<void>,
  barrierSection = 'properties',
): Promise<void> {
  await withDocumentSocket(id, action, barrierSection)
}

/**
 * Send what was written to a document while the server did not know it. A
 * document's pending updates are replayed by a stream socket when it receives
 * the server state; nothing else may have one open for this document.
 */
export async function syncPendingUpdates(id: DocumentId): Promise<void> {
  if ((await readPendingUpdates(id)).length === 0) return
  const socket = new DocumentSocket(id, { kind: 'stream' }, {})
  socket.connect()
  try {
    await socket.waitForInitial(15_000)
    if (!await socket.replayPendingWhenSubscribed()) return
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if ((await readPendingUpdates(id)).length === 0) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  } finally {
    socket.close()
  }
}
