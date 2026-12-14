export const SYNC_RING_DELAY_MS = 400

export const SYNC_RING_FULL_MS = 450

export class SyncProgress {
  ring = $state(false)
  progress = $state(0)

  #online = false
  #total = 0
  #waiting = 0
  #showTimer: ReturnType<typeof setTimeout> | null = null
  #fullTimer: ReturnType<typeof setTimeout> | null = null

  setOnline(online: boolean): void {
    if (online === this.#online) return
    this.#online = online
    this.#clearTimers()
    this.#total = 0
    this.#waiting = 0
    this.ring = false
  }

  record(waiting: number): void {
    if (!this.#online) return
    const count = Number.isFinite(waiting)
      ? Math.max(0, Math.floor(waiting))
      : 0
    if (count > this.#waiting) this.#total += count - this.#waiting
    this.#waiting = count
    if (this.#total === 0) return
    if (count > 0) {
      this.#clearFullTimer()
      this.progress = (this.#total - count) / this.#total
      if (!this.ring && this.#showTimer === null) {
        this.#showTimer = setTimeout(() => {
          this.#showTimer = null
          if (this.#waiting > 0) this.ring = true
        }, SYNC_RING_DELAY_MS)
      }
      return
    }
    this.#clearShowTimer()
    if (!this.ring) {
      this.#total = 0
      this.progress = 0
      return
    }
    this.progress = 1
    if (this.#fullTimer !== null) return
    this.#fullTimer = setTimeout(() => {
      this.#fullTimer = null
      this.#total = 0
      this.ring = false
    }, SYNC_RING_FULL_MS)
  }

  dispose(): void {
    this.#clearTimers()
  }

  #clearShowTimer(): void {
    if (this.#showTimer === null) return
    clearTimeout(this.#showTimer)
    this.#showTimer = null
  }

  #clearFullTimer(): void {
    if (this.#fullTimer === null) return
    clearTimeout(this.#fullTimer)
    this.#fullTimer = null
  }

  #clearTimers(): void {
    this.#clearShowTimer()
    this.#clearFullTimer()
  }
}
