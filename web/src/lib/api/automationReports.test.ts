import { describe, expect, it } from 'vitest'
import {
  type LocalChanges,
  onLocalChanges,
  parseLocalChanges,
  reportLocalChanges,
} from './automationReports'

/*
 * FR-AUTO-044, FR-AUTO-087 (DR-0066): what a device's own write changed is
 * handed on as the core says it: each property and field of a block with
 * its value before, the entries a block held before its entries changed,
 * and the automations of the document the core left to the device.
 */
describe('local changes', () => {
  it('reads what the core says a write changed', () => {
    const json = JSON.stringify({
      properties: { Status: null },
      fields: { e1: { checked: false }, broken: 3 },
      // DR-0068 5c: an entry's label before, `null` when it had none.
      labels: { e1: 'Plan', e2: null, e3: 4 },
      inside: {
        list: [
          { id: 'e1' },
          { id: 'e2', type: 'entry' },
          7,
        ],
      },
      automations: ['a2', 4],
    })
    expect(parseLocalChanges(json)).toEqual({
      properties: { Status: null },
      fields: { e1: { checked: false } },
      labels: { e1: 'Plan', e2: null },
      inside: {
        list: [
          { id: 'e1' },
          { id: 'e2', type: 'entry' },
        ],
      },
      automations: ['a2'],
    })
    expect(parseLocalChanges('{}')).toBeNull()
    expect(parseLocalChanges('[]')).toBeNull()
    expect(parseLocalChanges('not json')).toBeNull()
  })

  it('hands on only a write that changed something', () => {
    const told: Array<[string, LocalChanges]> = []
    onLocalChanges((document, changes) => told.push([document, changes]))
    reportLocalChanges('d1', '{}')
    reportLocalChanges('d1', JSON.stringify({ automations: [] }))
    reportLocalChanges('d1', JSON.stringify({ automations: ['a1'] }))
    expect(told).toEqual([
      ['d1', { properties: {}, fields: {}, labels: {}, inside: {}, automations: ['a1'] }],
    ])
  })
})
