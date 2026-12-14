export class CellEditSaves {
  #latest = $state.raw<Record<string, { value: unknown }>>({})
  #queues = new Map<string, { chain: Promise<void>; waiting: number }>()

  pending(key: string): { value: unknown } | null {
    return Object.hasOwn(this.#latest, key) ? (this.#latest[key] ?? null) : null
  }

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
