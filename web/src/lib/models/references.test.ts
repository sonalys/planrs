import { describe, expect, it } from 'vitest'
import { documentId } from '@/lib/models/ids'
import { nestedPropertyReferences } from '@/lib/models/references'

const PAGE = documentId('0190a000-0000-7000-8000-000000000201')
const OTHER = documentId('0190a000-0000-7000-8000-000000000202')

describe('nestedPropertyReferences', () => {
  it('collects section and property references from typed values', () => {
    expect(
      nestedPropertyReferences({
        owner: { type: 'reference', value: { $ref: PAGE, property: 'owner' } },
        doc: { type: 'reference', value: { $ref: OTHER } },
        links: {
          type: 'list',
          item_type: 'reference',
          value: [{ $ref: PAGE, property: 'owner' }, { $ref: OTHER }],
        },
        nested: {
          type: 'dict',
          value: {
            source: {
              type: 'reference',
              value: { $ref: OTHER, section: 'overview' },
            },
          },
        },
      }),
    ).toEqual([
      { id: PAGE, section: null, property: 'owner' },
      { id: OTHER, section: 'overview', property: null },
    ])
  })

  it('ignores plain page references', () => {
    expect(
      nestedPropertyReferences({
        owner: { type: 'reference', value: { $ref: PAGE } },
        alias: PAGE,
      }),
    ).toEqual([])
  })
})
