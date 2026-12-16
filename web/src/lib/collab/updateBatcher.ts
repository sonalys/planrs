import { mergeUpdatesWasm } from '@/lib/api/wasm'

export const UPDATE_DEBOUNCE_MS = 150
export const UPDATE_MAX_WAIT_MS = 800

export interface UpdateBatcherOptions {
  onFlush: (update: Uint8Array) => void
  debounceMs?: number
  maxWaitMs?: number
}

export class UpdateBatcher {
  private buffer: Uint8Array[] = []
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private readonly debounceMs: number
  private readonly maxWaitMs: number
  private readonly onFlush: (update: Uint8Array) => void

  constructor({
    onFlush,
    debounceMs = UPDATE_DEBOUNCE_MS,
    maxWaitMs = UPDATE_MAX_WAIT_MS,
  }: UpdateBatcherOptions) {
    this.onFlush = onFlush
    this.debounceMs = debounceMs
    this.maxWaitMs = maxWaitMs
  }

  get pending(): number {
    return this.buffer.length
  }

  push(update: Uint8Array): void {
    if (this.disposed || update.length === 0) return
    this.buffer.push(update)
    if (this.maxWaitTimer === null) {
      this.maxWaitTimer = setTimeout(() => {
        this.maxWaitTimer = null
        this.flush()
      }, this.maxWaitMs)
    }
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      this.flush()
    }, this.debounceMs)
  }

  flush(): void {
    this.clearTimers()
    const updates = this.buffer
    this.buffer = []
    if (updates.length === 0) return
    if (updates.length === 1) {
      const [only] = updates
      if (only) this.onFlush(only)
      return
    }
    try {
      this.onFlush(mergeUpdatesWasm(updates))
    } catch {
      for (const update of updates) this.onFlush(update)
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearTimers()
    this.buffer = []
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.maxWaitTimer !== null) {
      clearTimeout(this.maxWaitTimer)
      this.maxWaitTimer = null
    }
  }
}
