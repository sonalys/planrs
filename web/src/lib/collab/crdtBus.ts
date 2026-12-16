import type { WasmCrdtDocument, WasmEditorBridge } from '@/lib/api/wasm'
import type { NewPageBlock } from './pageBlocks'

export type CrdtChangeOrigin = 'remote' | 'local' | 'undo' | 'seed' | 'structure'

export type EditorBlockOp =
  | { op: 'removeTrees'; ids: string[] }
  | {
      op: 'insertBlocks'
      blocks: object[]
      before?: string | null
      after?: string | null
      index?: number | null
    }
  | { op: 'addInside'; items: NewPageBlock[] }
  | { op: 'setBlock'; block: object; previous?: object | null }
  | { op: 'moveBlocksAfter'; ids: string[]; after?: string | null }
  | { op: 'moveBlocksBefore'; ids: string[]; before?: string | null }
  | { op: 'moveBlockToIndex'; id: string; index: number }

export interface CrdtLocalUpdateMeta {
  origin: CrdtChangeOrigin
  fromBridge: boolean
  structureChanged?: boolean
}

type LocalUpdateListener = (
  update: Uint8Array,
  meta: CrdtLocalUpdateMeta,
) => void

type ExternalChangeListener = (origin: CrdtChangeOrigin) => void

interface FlowUndoRegistration {
  bridge: WasmEditorBridge
  onRedoDropped: () => void
}

interface CrdtDocChannel {
  localListeners: Set<LocalUpdateListener>
  externalListeners: Set<ExternalChangeListener>
  flowBridges: Set<FlowUndoRegistration>
  disposers: Set<() => void>
}

const channels = new WeakMap<WasmCrdtDocument, CrdtDocChannel>()

function channelFor(doc: WasmCrdtDocument): CrdtDocChannel {
  let channel = channels.get(doc)
  if (!channel) {
    channel = {
      localListeners: new Set(),
      externalListeners: new Set(),
      flowBridges: new Set(),
      disposers: new Set(),
    }
    channels.set(doc, channel)
  }
  return channel
}

export function onCrdtLocalUpdate(
  doc: WasmCrdtDocument,
  listener: LocalUpdateListener,
): () => void {
  const channel = channelFor(doc)
  channel.localListeners.add(listener)
  return () => {
    channel.localListeners.delete(listener)
  }
}

export function onCrdtExternalChange(
  doc: WasmCrdtDocument,
  listener: ExternalChangeListener,
): () => void {
  const channel = channelFor(doc)
  channel.externalListeners.add(listener)
  return () => {
    channel.externalListeners.delete(listener)
  }
}

export function emitCrdtLocalUpdate(
  doc: WasmCrdtDocument,
  update: Uint8Array,
  meta: CrdtLocalUpdateMeta,
): void {
  const channel = channels.get(doc)
  if (!channel) return
  if (update.byteLength > 0) {
    for (const listener of [...channel.localListeners]) {
      listener(update, meta)
    }
  }
  for (const listener of [...channel.externalListeners]) {
    listener(meta.origin)
  }
}

export function notifyCrdtExternalChange(
  doc: WasmCrdtDocument,
  origin: CrdtChangeOrigin,
): void {
  const channel = channels.get(doc)
  if (!channel) return
  for (const listener of [...channel.externalListeners]) {
    listener(origin)
  }
}

export function applyRemoteCrdtUpdate(
  doc: WasmCrdtDocument,
  update: Uint8Array,
): boolean {
  const structural = doc.mergeTrustedUpdate(update)
  notifyCrdtExternalChange(doc, 'remote')
  return structural
}

export function registerFlowUndoBridge(
  doc: WasmCrdtDocument,
  bridge: WasmEditorBridge,
  onRedoDropped: () => void,
): () => void {
  const channel = channelFor(doc)
  const entry: FlowUndoRegistration = { bridge, onRedoDropped }
  channel.flowBridges.add(entry)
  return () => {
    channel.flowBridges.delete(entry)
  }
}

export function notifyLabelEdited(doc: WasmCrdtDocument): void {
  const channel = channels.get(doc)
  if (!channel) return
  for (const entry of [...channel.flowBridges]) {
    if (entry.bridge.clearRedo()) {
      entry.onRedoDropped()
    }
  }
}

export function registerCrdtDisposer(
  doc: WasmCrdtDocument,
  dispose: () => void,
): () => void {
  const channel = channelFor(doc)
  channel.disposers.add(dispose)
  return () => {
    channel.disposers.delete(dispose)
  }
}

export function disposeCrdtChannel(doc: WasmCrdtDocument | null): void {
  if (!doc) return
  const channel = channels.get(doc)
  if (!channel) return
  for (const dispose of [...channel.disposers]) {
    try {
      dispose()
    } catch {}
  }
  channel.disposers.clear()
  channel.localListeners.clear()
  channel.externalListeners.clear()
  channel.flowBridges.clear()
  channels.delete(doc)
}

export function applyEditorPageBlockOps(
  doc: WasmCrdtDocument,
  ops: readonly EditorBlockOp[],
  asEditorOrigin: boolean,
): boolean {
  if (ops.length === 0) return false
  const update = doc.applyEditorBlockOps(JSON.stringify(ops), asEditorOrigin)
  if (update.byteLength === 0) return false
  emitCrdtLocalUpdate(doc, update, {
    origin: asEditorOrigin ? 'local' : 'structure',
    fromBridge: false,
    structureChanged: true,
  })
  return true
}
