import { describe, expect, it } from 'vitest'
import { createUndoTimeline } from './undoTimeline'

function owner(name: string, log: string[]) {
  const self = {}
  return {
    self,
    step: (direction: 'undo' | 'redo') => {
      log.push(`${direction} ${name}`)
    },
  }
}

describe('undo timeline', () => {
  // FR-SECTION-051
  it('undoes changes from different owners newest first', async () => {
    const log: string[] = []
    const timeline = createUndoTimeline()
    const text = owner('text', log)
    const page = owner('page', log)
    timeline.record(text.self, text.step)
    timeline.record(page.self, page.step)
    timeline.record(text.self, text.step)

    expect(await timeline.step('undo')).toBe(true)
    expect(await timeline.step('undo')).toBe(true)
    expect(await timeline.step('undo')).toBe(true)
    expect(await timeline.step('undo')).toBe(false)

    expect(log).toEqual(['undo text', 'undo page', 'undo text'])
  })

  // FR-SECTION-051
  it('keeps at least thirty steps', async () => {
    const log: string[] = []
    const timeline = createUndoTimeline()
    const text = owner('text', log)
    for (let index = 0; index < 30; index += 1) {
      timeline.record(text.self, text.step)
    }
    let steps = 0
    while (await timeline.step('undo')) steps += 1

    expect(steps).toBe(30)
  })

  // FR-SECTION-052
  it('redoes in the reverse order and drops redo after a new change', async () => {
    const log: string[] = []
    const timeline = createUndoTimeline()
    const text = owner('text', log)
    const page = owner('page', log)
    timeline.record(text.self, text.step)
    timeline.record(page.self, page.step)
    await timeline.step('undo')
    await timeline.step('undo')
    await timeline.step('redo')
    expect(log).toEqual(['undo page', 'undo text', 'redo text'])

    timeline.record(page.self, page.step)
    expect(timeline.can('redo')).toBe(false)
    expect(await timeline.step('redo')).toBe(false)
  })

  it('follows an owner that stepped its own history', async () => {
    const log: string[] = []
    const timeline = createUndoTimeline()
    const text = owner('text', log)
    const page = owner('page', log)
    timeline.record(page.self, page.step)
    timeline.record(text.self, text.step)

    timeline.moved(text.self, 'undo')
    await timeline.step('undo')
    expect(log).toEqual(['undo page'])

    await timeline.step('redo')
    await timeline.step('redo')
    expect(log).toEqual(['undo page', 'redo page', 'redo text'])
  })

  it('ignores records made while it is stepping, and forgets an owner', async () => {
    const timeline = createUndoTimeline()
    const log: string[] = []
    const self = {}
    const step = (direction: 'undo' | 'redo') => {
      log.push(direction)
      timeline.record(self, step)
      timeline.moved(self, direction)
    }
    timeline.record(self, step)
    await timeline.step('undo')
    expect(timeline.can('undo')).toBe(false)
    expect(timeline.can('redo')).toBe(true)

    timeline.forget(self)
    expect(timeline.can('redo')).toBe(false)
  })
})
