import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import {
  initWasm,
  WasmCrdtDocument,
  WasmEditorBridge,
} from '@/lib/api/wasm'
import {
  UPDATE_DEBOUNCE_MS,
  UPDATE_MAX_WAIT_MS,
  UpdateBatcher,
} from './updateBatcher'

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
  const source = new WasmCrdtDocument()
  const bridge = source.createEditorBridge('text:body', false)
  const updates: Uint8Array[] = [
    bridge.replaceChildren(
      [],
      0,
      0,
      JSON.stringify([
        { type: 'paragraph', content: [{ type: 'text', text: text[0] ?? '' }] },
      ]),
    ),
  ]
  for (let index = 1; index < text.length; index += 1) {
    const character = text[index]
    if (character) {
      updates.push(bridge.editText([0, 0], index, 0, character, '{}', '[]'))
    }
  }
  bridge.free()
  source.free()
  return updates
}

function readBodyText(updates: Uint8Array[]): string {
  const doc = new WasmCrdtDocument()
  for (const update of updates) doc.applyUpdate(update)
  const bridge = WasmEditorBridge.fromState(doc.encodeState(), 'text:body')
  const pm = JSON.parse(bridge.toPmDocJson()) as {
    content?: Array<{ content?: Array<{ text?: string }> }>
  }
  bridge.free()
  doc.free()
  return (pm.content ?? [])
    .flatMap((p) => (p.content ?? []).map((n) => n.text ?? ''))
    .join('')
}

describe('UpdateBatcher', () => {
  beforeAll(() => initWasm())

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

    expect(readBodyText(flushed)).toBe('abc')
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

    expect(readBodyText(flushed)).toBe('ab')
  })

  it('flushes a continuous burst at the max-wait boundary', () => {
    const source = new WasmCrdtDocument()
    const bridge = source.createEditorBridge('text:body', false)
    const { flushed, batcher } = batcherWithSink()

    let typed = 0
    let elapsed = 0
    while (elapsed < UPDATE_MAX_WAIT_MS * 2) {
      const update =
        typed === 0
          ? bridge.replaceChildren(
              [],
              0,
              0,
              JSON.stringify([
                { type: 'paragraph', content: [{ type: 'text', text: 'x' }] },
              ]),
            )
          : bridge.editText([0, 0], typed, 0, 'x', '{}', '[]')
      batcher.push(update)
      typed += 1
      elapsed += 100
      vi.advanceTimersByTime(100)
    }
    expect(flushed.length).toBeGreaterThanOrEqual(2)
    expect(readBodyText(flushed)).toBe('x'.repeat(typed))
    bridge.free()
    source.free()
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
