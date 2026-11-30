/**
 * Saves made from open table cell editors. Storing a cell value takes a round
 * trip to the row's page, and an editor that keeps taking input (a list, a
 * dictionary) must build each edit on the one before it, not on the value
 * that was stored when the round trip began. So the latest value a cell's
 * editor asked to save stands in for the stored one until that cell's saves
 * have all landed, and a cell's saves run one after another, in the order
 * they were made. Cells do not wait for each other.
 */
export class CellEditSaves {
  #latest = $state.raw<Record<string, { value: unknown }>>({})
  #queues = new Map<string, { chain: Promise<void>; waiting: number }>()

  /** The value the editor of `key` last asked to save, until it is stored. */
  pending(key: string): { value: unknown } | null {
    return Object.hasOwn(this.#latest, key) ? (this.#latest[key] ?? null) : null
  }

  /**
   * Store `value` for the cell `key` after the saves made for it before. A
   * value that a later edit of the same cell has already replaced is skipped:
   * each value is the whole cell, so only the last one has to arrive.
   */
  save(
    key: string,
    value: unknown,
    store: (value: unknown) => Promise<void>,
  ): Promise<void> {
    const edit = { value }
    this.#latest = { ...this.#latest, [key]: edit }
    const queue = this.#queues.get(key) ?? {
      chain: Promise.resolve(),
      waiting: 0,
    }
    this.#queues.set(key, queue)
    queue.waiting += 1
    queue.chain = queue.chain
      .then(async () => {
        if (this.#latest[key] !== edit) return
        await store(value)
      })
      // One failed save must not stop the ones queued behind it.
      .catch(() => {})
      .finally(() => {
        queue.waiting -= 1
        if (queue.waiting > 0) return
        this.#queues.delete(key)
        const { [key]: _stored, ...rest } = this.#latest
        this.#latest = rest
      })
    return queue.chain
  }
}
