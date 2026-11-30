/**
 * Saves made from open table cell editors. Storing a cell value takes a round
 * trip to the row's page, and an editor that keeps taking input (a list, a
 * dictionary) must build each edit on the one before it, not on the value
 * that was stored when the round trip began. So the latest value an editor
 * asked to save stands in for the stored one until every save has landed, and
 * saves run one after another, in the order they were made.
 */
export class CellEditSaves {
  #latest = $state.raw<{ key: string; value: unknown } | null>(null)
  #queue: Promise<void> = Promise.resolve()
  #waiting = 0

  /** The value the editor of `key` last asked to save, until it is stored. */
  pending(key: string): { value: unknown } | null {
    return this.#latest?.key === key ? this.#latest : null
  }

  /**
   * Store `value` for the cell `key` after the saves made before it. A value
   * that a later edit of the same cell has already replaced is skipped: each
   * value is the whole cell, so only the last one has to arrive.
   */
  save(
    key: string,
    value: unknown,
    store: (value: unknown) => Promise<void>,
  ): Promise<void> {
    const edit = { key, value }
    this.#latest = edit
    this.#waiting += 1
    this.#queue = this.#queue
      .then(async () => {
        const latest = this.#latest
        if (latest !== edit && latest?.key === key) return
        await store(value)
      })
      // One failed save must not stop the ones queued behind it.
      .catch(() => {})
      .finally(() => {
        this.#waiting -= 1
        if (this.#waiting === 0) this.#latest = null
      })
    return this.#queue
  }
}
