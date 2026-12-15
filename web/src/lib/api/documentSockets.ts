import type { DocumentId } from '@/lib/models/ids'
import {
  addsNothing,
  DocumentSocket,
  onDocumentRolledBack,
  updateOutcome,
} from './socket'
import type { PageSectionEntry } from '@/lib/models/types'
import { reportAutomationRuns, reportLocalChanges } from './automationReports'
import { writePageProperty } from './pagePropertyWrites'
import { declareFromRow, loadedCopy } from './pageDeclaration'
import type { WasmCrdtDocument } from './wasm'

interface Writer {
  document: WasmCrdtDocument | null

  queue: Promise<void>

  waiting: number
}

const WRITER_LIMIT = 32
const writers = new Map<DocumentId, Writer>()

function writerOf(id: DocumentId): Writer {
  const writer = writers.get(id) ?? {
    document: null,
    queue: Promise.resolve(),
    waiting: 0,
  }
  writers.delete(id)
  writers.set(id, writer)
  for (const [oldId, old] of writers) {
    if (writers.size <= WRITER_LIMIT) break
    if (old === writer || old.waiting > 0) continue
    writers.delete(oldId)
    letGo(old)
  }
  return writer
}

function letGo(writer: Writer, document = writer.document): void {
  if (!document || writer.document !== document) return
  writer.document = null
  if (writer.waiting === 0) document.free()
}

function loadWriter(
  writer: Writer,
  id: DocumentId,
  state: Uint8Array,
): WasmCrdtDocument {
  if (writer.document) {
    try {
      writer.document.loadSnapshot(state)
      declareFromRow(writer.document, id)
      return writer.document
    } catch {
      letGo(writer)
    }
  }
  const document = loadedCopy(state, id)
  writer.document = document
  return document
}
onDocumentRolledBack((documentId) => {
  const writer = writers.get(documentId as DocumentId)
  if (writer) letGo(writer)
})

export function forgetDocumentWriters(): void {
  for (const writer of writers.values()) letGo(writer)
  writers.clear()
}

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
  pageId: DocumentId,
  properties: Record<string, unknown>,
): void {
  for (const [name, value] of Object.entries(properties)) {
    const update = writePageProperty(document, pageId, name, value)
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
  const writer = writerOf(id)
  writer.waiting += 1
  const run = writer.queue.then(() => write(id, writer, action, barrierSection))
  writer.queue = run.then(
    () => undefined,
    () => undefined,
  )
  try {
    await run
  } finally {
    writer.waiting -= 1
  }
}

async function write(
  id: DocumentId,
  writer: Writer,
  action: (
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
  ) => void | Promise<void>,
  barrierSection?: string,
): Promise<void> {
  const pageSocket = new DocumentSocket(id, { kind: 'stream' }, {})
  pageSocket.connect()
  let document: WasmCrdtDocument | null = null
  const keys: string[] = []
  let unsent = false
  try {
    const initial = await pageSocket.waitForInitial(30_000)
    document = loadWriter(writer, id, initial)
    const send = pageSocket.sendUpdate
    if (typeof send === 'function') {
      pageSocket.sendUpdate = (update, options) => {
        const key = send.call(pageSocket, update, options)
        if (typeof key === 'string') keys.push(key)
        else if (!addsNothing(update)) unsent = true
        return key
      }
    }
    await action(document, pageSocket)
    const reconciledMentions = document.reconcileMentions()
    if (!addsNothing(reconciledMentions))
      pageSocket.sendUpdate(reconciledMentions)
    const reconciledCommenters = document.reconcileCommenters()
    if (!addsNothing(reconciledCommenters)) {
      pageSocket.sendUpdate(reconciledCommenters)
    }
    reportAutomationRuns(id, document.takeAutomationRuns())
    reportLocalChanges(id, document.takeLocalChanges())
    if (barrierSection) await pageSocket.requestSection(barrierSection)
  } catch (error) {
    if (document) letGo(writer, document)
    throw error
  } finally {
    pageSocket.close()
    if (document) {
      const written = document
      if (unsent) letGo(writer, written)
      for (const key of keys) {
        void updateOutcome(key).then((outcome) => {
          if (outcome === 'refused') letGo(writer, written)
        })
      }
    }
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

export { syncPendingUpdates } from './socket'
