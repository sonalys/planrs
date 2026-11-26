/**
 * Small shared draft primitive for forms that edit a local copy before saving.
 * Components can bind to `draft.value`, read `draft.dirty`, and call
 * `draft.publish()` after a successful save.
 */
export interface Draft<T> {
  value: T
  readonly published: T
  readonly dirty: boolean
  publish(value?: T): void
  reset(value?: T): void
}

export function createDraft<T>(
  initial: T,
  equals: (left: T, right: T) => boolean = Object.is,
): Draft<T> {
  let value = $state(initial)
  let published = $state(initial)
  let dirty = $derived(!equals(value, published))

  return {
    get value() {
      return value
    },
    set value(next: T) {
      value = next
    },
    get published() {
      return published
    },
    get dirty() {
      return dirty
    },
    publish(next: T = value) {
      value = next
      published = next
    },
    reset(next: T = published) {
      value = next
    },
  }
}

/** Value equality for draft records keyed by strings. */
export function sameRecord(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    if ((left[key] ?? '') !== (right[key] ?? '')) return false
  }
  return true
}
