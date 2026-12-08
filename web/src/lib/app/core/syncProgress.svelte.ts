/**
 * The sidebar's sync indicator: a filled dot, or a hollow ring that fills as
 * unsent changes reach the server (FR-SIDEBAR-066–FR-SIDEBAR-072). The ring
 * is drawn by `.connection-dot` in `app.css`; this decides when it shows and
 * how far it is filled, from the counts it is given.
 */

/** FR-SIDEBAR-067, FR-SIDEBAR-070: how long changes wait before the ring shows. */
export const SYNC_RING_DELAY_MS = 400

/**
 * FR-SIDEBAR-069: how long the full ring shows before it shrinks into the
 * dot: the fill transition in `app.css` (300 ms) and a beat to see it full.
 */
export const SYNC_RING_FULL_MS = 450

export class SyncProgress {
  /** Whether the indicator is the ring rather than the dot. */
  ring = $state(false)
  /** How far the ring is filled, from 0 to 1. */
  progress = $state(0)

  #online = false
  /**
   * The changes of the current run: those waiting when it started and every
   * change queued since. Zero while no run is under way.
   */
  #total = 0
  #waiting = 0
  #showTimer: ReturnType<typeof setTimeout> | null = null
  #fullTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * FR-SIDEBAR-071: offline or connecting, the dot shows whatever waits; a
   * connection that returns starts a new run from the next count.
   */
  setOnline(online: boolean): void {
    if (online === this.#online) return
    this.#online = online
    this.#clearTimers()
    this.#total = 0
    this.#waiting = 0
    this.ring = false
  }

  /** Record how many unsent changes wait now. */
  record(waiting: number): void {
    if (!this.#online) return
    const count = Number.isFinite(waiting) ? Math.max(0, Math.floor(waiting)) : 0
    // FR-SIDEBAR-068: a change queued during the run adds to what is left.
    if (count > this.#waiting) this.#total += count - this.#waiting
    this.#waiting = count
    if (this.#total === 0) return
    if (count > 0) {
      // More arrived while the full ring showed: the run goes on.
      this.#clearFullTimer()
      this.progress = (this.#total - count) / this.#total
      // FR-SIDEBAR-067, FR-SIDEBAR-070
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
      // FR-SIDEBAR-070: sent before the ring showed; the dot never changed.
      this.#total = 0
      this.progress = 0
      return
    }
    // FR-SIDEBAR-069: full, then back into the dot. The fill stays full
    // while the ring shrinks; the next run starts it from empty again.
    this.progress = 1
    if (this.#fullTimer !== null) return
    this.#fullTimer = setTimeout(() => {
      this.#fullTimer = null
      this.#total = 0
      this.ring = false
    }, SYNC_RING_FULL_MS)
  }

  /** Stop the timers, for a page or test that is done with the indicator. */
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
