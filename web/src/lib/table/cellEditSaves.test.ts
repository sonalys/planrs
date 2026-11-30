import { describe, expect, it } from 'vitest'
import { CellEditSaves } from './cellEditSaves.svelte'

function deferred() {
  let release = () => {}
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  return { done, release }
}

describe('CellEditSaves', () => {
  // FR-TABLE-047
  it('offers the latest value until every save has landed', async () => {
    const saves = new CellEditSaves()
    const gate = deferred()
    const stored: unknown[] = []

    const first = saves.save('cell', ['a'], async (value) => {
      await gate.done
      stored.push(value)
    })
    expect(saves.pending('cell')).toEqual({ value: ['a'] })
    expect(saves.pending('other')).toBeNull()

    gate.release()
    await first
    expect(stored).toEqual([['a']])
    expect(saves.pending('cell')).toBeNull()
  })

  // FR-TABLE-047
  it('builds quick edits on each other and stores only the last', async () => {
    const saves = new CellEditSaves()
    const gate = deferred()
    const stored: unknown[] = []
    const store = async (value: unknown) => {
      await gate.done
      stored.push(value)
    }

    // Each edit starts from what the editor last asked for, as it would when
    // its value comes from `pending`.
    const latest = () => (saves.pending('cell')?.value ?? []) as string[]
    void saves.save('cell', ['a'], store)
    void saves.save('cell', [...latest(), 'b'], store)
    const last = saves.save('cell', [...latest(), 'c'], store)
    expect(saves.pending('cell')?.value).toEqual(['a', 'b', 'c'])

    gate.release()
    await last
    expect(stored.at(-1)).toEqual(['a', 'b', 'c'])
    expect(stored).not.toContainEqual(['a', 'b'])
    expect(saves.pending('cell')).toBeNull()
  })

  // FR-TABLE-047
  it('keeps a cell\'s latest value while another cell is edited', async () => {
    const saves = new CellEditSaves()
    const slow = deferred()
    const stored: unknown[] = []

    const first = saves.save('first', ['a'], async (value) => {
      await slow.done
      stored.push(value)
    })
    await saves.save('second', 2, async (value) => {
      stored.push(value)
    })

    // The second cell did not wait for the first, and the first cell's
    // editor, opened again, still builds on what it last asked for.
    expect(stored).toEqual([2])
    expect(saves.pending('first')).toEqual({ value: ['a'] })
    expect(saves.pending('second')).toBeNull()

    slow.release()
    await first
    expect(stored).toEqual([2, ['a']])
    expect(saves.pending('first')).toBeNull()
  })

  // FR-TABLE-047
  it('keeps saving after one save fails', async () => {
    const saves = new CellEditSaves()
    const stored: unknown[] = []

    void saves.save('first', 1, async () => {
      throw new Error('offline')
    })
    await saves.save('second', 2, async (value) => {
      stored.push(value)
    })

    expect(stored).toEqual([2])
    expect(saves.pending('second')).toBeNull()
  })
})
