import { SvelteMap } from 'svelte/reactivity'
import type { WasmCrdtDocument, WasmLabelsWatcher } from '@/lib/api/wasm'
import {
  onCrdtExternalChange,
  registerCrdtDisposer,
} from './crdtBus'
import { richTextRoot } from './pageBody'

export const LABELS_ROOT = richTextRoot('labels')

let nextEntryLabelsId = 1
const relabelledById = new SvelteMap<number, number>()

class EntryLabels {
  readonly #id: number
  readonly #doc: WasmCrdtDocument
  readonly #watcher: WasmLabelsWatcher
  readonly #contentListeners = new Map<string, Set<() => void>>()
  readonly #unsubExternal: () => void
  readonly #unsubDisposer: () => void
  #disposed = false

  constructor(doc: WasmCrdtDocument) {
    this.#id = nextEntryLabelsId++
    this.#doc = doc
    this.#watcher = doc.createLabelsWatcher()
    this.#unsubExternal = onCrdtExternalChange(doc, () => {
      this.#flush()
    })
    this.#unsubDisposer = registerCrdtDisposer(doc, () => {
      this.dispose()
    })
  }

  #flush(): void {
    if (this.#disposed) return
    const raw = this.#watcher.takeChangedJson()
    const changed = JSON.parse(raw) as {
      structural?: boolean
      touched?: string[]
    }
    if (changed.structural) {
      relabelledById.set(this.#id, (relabelledById.get(this.#id) ?? 0) + 1)
    }
    for (const id of changed.touched ?? []) {
      const listeners = this.#contentListeners.get(id)
      if (!listeners) continue
      for (const listener of [...listeners]) listener()
    }
  }

  hasLabel(id: string): boolean {
    void relabelledById.get(this.#id)
    if (this.#disposed) return false
    return this.#doc.hasLabel(id)
  }

  onLabelChange(id: string, listener: () => void): () => void {
    let listeners = this.#contentListeners.get(id)
    if (!listeners) {
      listeners = new Set()
      this.#contentListeners.set(id, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.#contentListeners.get(id)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.#contentListeners.delete(id)
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#unsubExternal()
    this.#unsubDisposer()
    this.#contentListeners.clear()
    relabelledById.delete(this.#id)
    this.#watcher.free()
  }
}

const byDocument = new WeakMap<WasmCrdtDocument, EntryLabels>()

export function entryLabels(doc: WasmCrdtDocument): EntryLabels {
  let labels = byDocument.get(doc)
  if (!labels) {
    labels = new EntryLabels(doc)
    byDocument.set(doc, labels)
  }
  return labels
}
