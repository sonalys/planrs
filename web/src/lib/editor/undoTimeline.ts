/**
 * One undo order for a page.
 *
 * Text lives in several editors, each with its own history, and block
 * operations (toggles, reorders, removals, pastes) live in the page history.
 * Each of those keeps its own stack; this records only the order in which they
 * gained steps, so undo and redo walk every change newest first, whichever
 * field has focus.
 */

type UndoDirection = 'undo' | 'redo'

interface Marker {
  owner: object
  step: (direction: UndoDirection) => void | Promise<void>
}

/** Enough for a long editing session without growing without bound. */
const UNDO_TIMELINE_LIMIT = 200

export interface UndoTimeline {
  /** `owner` gained a step of its own (a new edit). Drops the redo order. */
  record: (owner: object, step: Marker['step']) => void
  /** `owner` stepped its own history outside the timeline. */
  moved: (owner: object, direction: UndoDirection) => void
  /** Step the newest change. Resolves false when there is nothing to step. */
  step: (direction: UndoDirection) => Promise<boolean>
  /** Whether a step in that direction is available. */
  can: (direction: UndoDirection) => boolean
  /** `owner` is gone, with its history. */
  forget: (owner: object) => void
  /** True while the timeline itself is stepping an owner. */
  readonly replaying: boolean
  /** Subscribe to stack changes (`can('undo')` / `can('redo')`). */
  subscribe: (listener: () => void) => () => void
  clear: () => void
}

export function createUndoTimeline(limit = UNDO_TIMELINE_LIMIT): UndoTimeline {
  let undone: Marker[] = []
  let done: Marker[] = []
  let replaying = false
  let queue: Promise<unknown> = Promise.resolve()
  const listeners = new Set<() => void>()

  function notify(): void {
    for (const listener of listeners) listener()
  }

  function take(stack: Marker[], owner: object): Marker | null {
    const index = stack.findLastIndex((marker) => marker.owner === owner)
    if (index < 0) return null
    const [marker] = stack.splice(index, 1)
    return marker ?? null
  }

  return {
    get replaying() {
      return replaying
    },
    record(owner, step) {
      if (replaying) return
      done.push({ owner, step })
      if (done.length > limit) done = done.slice(-limit)
      undone = []
      notify()
    },
    moved(owner, direction) {
      if (replaying) return
      const marker =
        direction === 'undo' ? take(done, owner) : take(undone, owner)
      if (!marker) return
      if (direction === 'undo') undone.push(marker)
      else done.push(marker)
      notify()
    },
    can(direction) {
      return (direction === 'undo' ? done : undone).length > 0
    },
    step(direction) {
      // Steps can be asynchronous (page history writes); keep them in order.
      const run = queue.then(async () => {
        const marker = direction === 'undo' ? done.pop() : undone.pop()
        if (!marker) return false
        replaying = true
        try {
          await marker.step(direction)
        } finally {
          replaying = false
        }
        if (direction === 'undo') undone.push(marker)
        else done.push(marker)
        notify()
        return true
      })
      queue = run.catch(() => undefined)
      return run
    },
    forget(owner) {
      const prevDone = done.length
      const prevUndone = undone.length
      done = done.filter((marker) => marker.owner !== owner)
      undone = undone.filter((marker) => marker.owner !== owner)
      if (done.length !== prevDone || undone.length !== prevUndone) {
        notify()
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    clear() {
      if (done.length === 0 && undone.length === 0) return
      done = []
      undone = []
      notify()
    },
  }
}

/** The page being edited has one timeline shared by all of its editors. */
export const pageUndoTimeline = createUndoTimeline()
