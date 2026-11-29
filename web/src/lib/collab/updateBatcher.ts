import * as Y from 'yjs'

/**
 * A burst of typing arrives as many tiny Yjs updates. Forwarding each one
 * creates one update-log row, one offline-cache entry, and one WebSocket frame
 * per keystroke. Coalesce them into a single merged update per flush window
 * instead; `Y.mergeUpdates` preserves every change in the burst.
 *
 * The debounce restarts on each push, so a continuous typist is flushed after a
 * short pause. `maxWaitMs` bounds how long an unbroken burst can stay local.
 */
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

  /** Number of merged-source updates waiting for the next flush. */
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

  /** Send everything buffered now. Safe to call with no pending updates. */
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
      this.onFlush(Y.mergeUpdates(updates))
    } catch {
      // A merge failure must not drop local edits. Forward them individually;
      // the receiver still converges because each update is complete.
      for (const update of updates) this.onFlush(update)
    }
  }

  /** Drop buffered work and ignore later pushes. */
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
