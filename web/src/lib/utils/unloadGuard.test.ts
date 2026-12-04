import { describe, expect, it } from 'vitest'
import { guardUnload, releaseUnloadGuard, unloadWouldLose } from './unloadGuard'

// FR-AUTO-035: leaving asks while something would be lost, and not once the
// app reloads itself.
describe('unload guard', () => {
  it('asks while a check says something would be lost, until released', () => {
    let kept = false
    guardUnload(() => kept)
    expect(unloadWouldLose()).toBe(false)
    kept = true
    expect(unloadWouldLose()).toBe(true)
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    releaseUnloadGuard()
    expect(unloadWouldLose()).toBe(false)
  })
})
