import { describe, expect, it } from 'vitest'
import {
  checklistDoneProperty,
  checklistDoneState,
  checklistLabelUnchanged,
  checklistLabelValue,
  checklistValueMatches,
  type ChecklistItemState,
} from './checklist'
import { newDocumentId } from './ids'

/*
 * Requirements: checklist values compare by value so unchanged entries keep
 * subscriptions stable. A missing child section is treated as its zero value
 * (`false` for `done`, `""` for `label`). Legacy checklist `view` sections
 * remain readable, while new checklist pages use an `array` section.
 */

function item(values?: Record<string, unknown>): ChecklistItemState {
  const targetId = newDocumentId()
  return {
    key: `checklist:${targetId}`,
    index: 0,
    indent: 0,
    targetId,
    mapping: { label: 'label', done: 'done' },
    values,
    labelIsProperty: false,
    label: 'Write tests',
    done: false,
    loaded: values !== undefined,
    status: 'live',
  }
}

describe('checklist done state', () => {
  // FR-CHECK-022
  it('builds the typed boolean property shape', () => {
    expect(checklistDoneProperty(true)).toEqual({
      type: 'boolean',
      value: true,
    })
    expect(checklistDoneProperty(false)).toEqual({
      type: 'boolean',
      value: false,
    })
  })

  // FR-CHECK-025
  it('reads typed and legacy booleans as the checked state', () => {
    expect(checklistDoneState({ type: 'boolean', value: true })).toBe(true)
    expect(checklistDoneState({ type: 'boolean', value: false })).toBe(false)
    expect(checklistDoneState(true)).toBe(true)
    expect(checklistDoneState(false)).toBe(false)
    expect(checklistDoneState('true')).toBe(false)
    expect(checklistDoneState(undefined)).toBe(false)
  })
})

// FR-CHECK-035
describe('checklistLabelUnchanged', () => {
  it('treats the paragraph form of a stored plain label as unchanged', () => {
    expect(checklistLabelUnchanged('Write tests', '<p>Write tests</p>')).toBe(
      true,
    )
    expect(
      checklistLabelUnchanged('<p>Write tests</p>', '<p>Write tests</p>'),
    ).toBe(true)
  })

  it('reports edited, formatted, and markup-bearing labels as changed', () => {
    expect(checklistLabelUnchanged('Write tests', '<p>Write test</p>')).toBe(
      false,
    )
    expect(
      checklistLabelUnchanged(
        'Write tests',
        '<p><strong>Write tests</strong></p>',
      ),
    ).toBe(false)
    expect(checklistLabelUnchanged('a & b', '<p>a & b</p>')).toBe(false)
  })
})

describe('checklistValueMatches', () => {
  it('matches unchanged section values', () => {
    expect(
      checklistValueMatches(
        item({ label: 'Write tests' }),
        'label',
        'Write tests',
      ),
    ).toBe(true)
    expect(
      checklistValueMatches(item({ label: 'Write tests' }), 'label', 'Other'),
    ).toBe(false)
  })

  it('matches unchanged typed property values', () => {
    const values = {
      properties: {
        title: { type: 'string', value: 'Release' },
        done: { type: 'boolean', value: false },
        owner: { type: 'reference', value: { $ref: newDocumentId() } },
      },
    }
    expect(
      checklistValueMatches(item(values), 'title', {
        type: 'string',
        value: 'Release',
      }),
    ).toBe(true)
    expect(
      checklistValueMatches(item(values), 'done', {
        type: 'boolean',
        value: true,
      }),
    ).toBe(false)
    expect(
      checklistValueMatches(item(values), 'owner', {
        value: { $ref: newDocumentId() },
        type: 'reference',
      }),
    ).toBe(false)
  })

  it('does not treat an unloaded item as unchanged', () => {
    expect(checklistValueMatches(item(), 'label', 'Write tests')).toBe(false)
    expect(checklistValueMatches(item(), 'label', undefined)).toBe(true)
  })
})

// FR-CHECK-012
it('keeps typed text and mapped reference targets in checklist labels', () => {
  const id = newDocumentId()
  const documents = [{ id, title: 'Release' }]
  expect(
    checklistLabelValue({ type: 'string', value: '<p>Notes</p>' }, documents),
  ).toEqual({ label: '<p>Notes</p>' })
  const reference = checklistLabelValue(
    {
      type: 'reference',
      value: { $ref: id, section: 'notes' },
    },
    documents,
  )
  expect(reference.labelIsReference).toBe(true)
  expect(reference.label).toContain(
    `data-doc-ref="${id}" data-doc-section="notes"`,
  )
})
