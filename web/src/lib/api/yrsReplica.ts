import { initWasm, isWasmLoaded, WasmYrsDoc } from './wasm'

const EMPTY_STATE_VECTOR = new Uint8Array([0])

export class YrsReplicaDoc {
  private doc: WasmYrsDoc | null = null
  private pending: Uint8Array[] = []
  private freed = false

  constructor(initial?: Uint8Array) {
    if (isWasmLoaded()) {
      this.doc = initial ? WasmYrsDoc.fromState(initial) : new WasmYrsDoc()
    } else {
      if (initial) this.pending.push(initial)
      void initWasm()
        .then(() => {
          if (this.freed) return
          try {
            this.hydrate()
          } catch {}
        })
        .catch(() => {})
    }
  }

  private hydrate(): WasmYrsDoc | null {
    if (this.freed) return null
    if (this.doc) return this.doc
    if (!isWasmLoaded()) return null
    const doc = new WasmYrsDoc()
    try {
      for (const update of this.pending) doc.applyUpdate(update)
    } catch (error) {
      doc.free()
      throw error
    }
    this.pending = []
    this.doc = doc
    return doc
  }

  applyUpdate(update: Uint8Array): void {
    if (this.freed) return
    const doc = this.hydrate()
    if (doc) doc.applyUpdate(update)
    else this.pending.push(update)
  }

  encodeState(): Uint8Array {
    const doc = this.hydrate()
    if (doc) return doc.encodeState()
    if (this.pending.length === 1) return this.pending[0] as Uint8Array
    return new Uint8Array([0, 0])
  }

  encodeStateVector(): Uint8Array {
    const doc = this.hydrate()
    if (doc) return doc.encodeStateVector()
    return EMPTY_STATE_VECTOR
  }

  hasMissingUpdates(): boolean {
    const doc = this.hydrate()
    return doc ? doc.hasMissingUpdates() : false
  }

  free(): void {
    if (this.freed) return
    this.freed = true
    this.pending = []
    if (this.doc) {
      this.doc.free()
      this.doc = null
    }
  }
}
