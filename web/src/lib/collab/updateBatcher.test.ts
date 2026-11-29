import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  UPDATE_DEBOUNCE_MS,
  UPDATE_MAX_WAIT_MS,
  UpdateBatcher,
} from './updateBatcher'

/*
 * Requirements: a burst of keystrokes arrives as many incremental Yjs updates.
 * The client merges the burst and forwards one update per flush window, while a
 * continuous burst is flushed at least once per max-wait window.
 *
 * FR-COLLAB-012, FR-COLLAB-013
 */

function batcherWithSink(): {
  flushed: Uint8Array[]
  batcher: UpdateBatcher
} {
  const flushed: Uint8Array[] = []
  const batcher = new UpdateBatcher({
    onFlush: (update) => flushed.push(update),
  })
  return { flushed, batcher }
}

function typingUpdates(text: string): Uint8Array[] {
  const source = new Y.Doc()
  const updates: Uint8Array[] = []
  source.on('update', (update) => updates.push(update))
  const value = source.getText('body')
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (character) value.insert(index, character)
  }
  return updates
}

describe('UpdateBatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('merges a keystroke burst into one update after the debounce', () => {
    const { flushed, batcher } = batcherWithSink()
    for (const update of typingUpdates('abc')) batcher.push(update)
    expect(batcher.pending).toBe(3)

    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS - 1)
    expect(flushed).toHaveLength(0)

    vi.advanceTimersByTime(1)
    expect(flushed).toHaveLength(1)
    expect(batcher.pending).toBe(0)

    const target = new Y.Doc()
    const [merged] = flushed
    if (!merged) throw new Error('expected a merged update')
    Y.applyUpdate(target, merged)
    expect(target.getText('body').toString()).toBe('abc')
  })

  it('restarts the debounce when another keystroke arrives', () => {
    const updates = typingUpdates('ab')
    const { flushed, batcher } = batcherWithSink()

    const [first, second] = updates
    if (!first || !second) throw new Error('expected two typing updates')
    batcher.push(first)
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS - 10)
    batcher.push(second)
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS - 10)
    expect(flushed).toHaveLength(0)

    vi.advanceTimersByTime(10)
    expect(flushed).toHaveLength(1)

    const target = new Y.Doc()
    const [merged] = flushed
    if (!merged) throw new Error('expected a merged update')
    Y.applyUpdate(target, merged)
    expect(target.getText('body').toString()).toBe('ab')
  })

  it('flushes a continuous burst at the max-wait boundary', () => {
    const source = new Y.Doc()
    const value = source.getText('body')
    const updates: Uint8Array[] = []
    source.on('update', (update) => updates.push(update))
    const { flushed, batcher } = batcherWithSink()

    let typed = 0
    let elapsed = 0
    while (elapsed < UPDATE_MAX_WAIT_MS * 2) {
      value.insert(typed, 'x')
      const update = updates[typed]
      if (!update) throw new Error('expected a typing update')
      batcher.push(update)
      typed += 1
      elapsed += 100
      vi.advanceTimersByTime(100)
    }

    // The debounce never wins during a continuous burst, so the max-wait timer
    // must persist chunks instead of waiting for the typist to pause.
    expect(flushed.length).toBeGreaterThanOrEqual(2)
    const target = new Y.Doc()
    for (const update of flushed) Y.applyUpdate(target, update)
    expect(target.getText('body').toString()).toBe('x'.repeat(typed))
  })

  it('flushes immediately on request and clears pending timers', () => {
    const { flushed, batcher } = batcherWithSink()
    for (const update of typingUpdates('hello')) batcher.push(update)

    batcher.flush()
    expect(flushed).toHaveLength(1)
    expect(batcher.pending).toBe(0)

    vi.advanceTimersByTime(UPDATE_MAX_WAIT_MS * 2)
    expect(flushed).toHaveLength(1)
  })

  it('forwards individual updates when merging fails', () => {
    const { flushed, batcher } = batcherWithSink()
    batcher.push(new Uint8Array([1, 2, 3]))
    batcher.push(new Uint8Array([4, 5, 6]))

    batcher.flush()
    expect(flushed).toHaveLength(2)
  })

  it('ignores empty updates and pushes after dispose', () => {
    const { flushed, batcher } = batcherWithSink()
    batcher.push(new Uint8Array())
    batcher.dispose()
    batcher.push(new Uint8Array([1]))
    vi.advanceTimersByTime(UPDATE_MAX_WAIT_MS * 2)
    expect(flushed).toHaveLength(0)
  })
})
