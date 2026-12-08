import { describe, expect, it } from 'vitest'
import { checklistValueMatches, type ChecklistItemState } from './checklist'
import { newDocumentId } from '@/lib/models/ids'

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
