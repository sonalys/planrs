type UndoDirection = 'undo' | 'redo'

interface Marker {
  owner: object
  step: (direction: UndoDirection) => void | Promise<void>
}

const UNDO_TIMELINE_LIMIT = 200

export interface UndoTimeline {
  record: (owner: object, step: Marker['step']) => void

  moved: (owner: object, direction: UndoDirection) => void

  step: (direction: UndoDirection) => Promise<boolean>

  can: (direction: UndoDirection) => boolean

  forget: (owner: object) => void

  readonly replaying: boolean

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

export const pageUndoTimeline = createUndoTimeline()
