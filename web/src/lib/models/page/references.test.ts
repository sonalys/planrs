import { describe, expect, it } from 'vitest'
import { documentId, type UserId } from '@/lib/models/ids'
import { nestedPropertyReferences, referenceDisplayValue } from './references'

const PAGE = documentId('0190a000-0000-7000-8000-000000000201')
const OTHER = documentId('0190a000-0000-7000-8000-000000000202')
const USER = '0190a000-0000-7000-8000-000000000299' as UserId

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

describe('referenceDisplayValue', () => {
  // FR-EDITOR-062
  it('formats lists, references, users, dicts, and links cleanly without raw JSON or UUIDs', () => {
    const options = {
      resolveDocumentTitle: (id: string) =>
        id === PAGE ? 'Roadmap' : id === OTHER ? 'Launch Plan' : '',
      resolveUserName: (id: string) => (id === USER ? 'alice' : ''),
    }

    expect(
      referenceDisplayValue(
        { type: 'reference', value: { $ref: PAGE } },
        options,
      ),
    ).toBe('Roadmap')
    expect(
      referenceDisplayValue(
        { type: 'reference', value: { $ref: PAGE, property: 'status' } },
        options,
      ),
    ).toBe('Roadmap · status')
    expect(
      referenceDisplayValue(
        {
          type: 'list',
          item_type: 'reference',
          value: [{ $ref: PAGE }, { $ref: OTHER }],
        },
        options,
      ),
    ).toBe('Roadmap, Launch Plan')
    expect(
      referenceDisplayValue(
        {
          type: 'list',
          item_type: 'string',
          value: ['alpha', 'beta', 'gamma', 'delta'],
        },
        options,
      ),
    ).toBe('alpha, beta, gamma, delta')
    expect(
      referenceDisplayValue(
        {
          type: 'dict',
          value: {
            owner: { type: 'user', value: { $user: USER } },
            target: { type: 'reference', value: { $ref: OTHER } },
          },
        },
        options,
      ),
    ).toBe('owner: @alice, target: Launch Plan')
    expect(
      referenceDisplayValue({
        type: 'reference',
        value: { $ref: '0190a000-0000-7000-8000-000000000999' },
      }),
    ).toBe('Page')
    expect(
      referenceDisplayValue({
        type: 'url',
        value: 'https://example.com/docs',
      }),
    ).toBe('https://example.com/docs')
    expect(
      referenceDisplayValue({
        type: 'url',
        value: {
          href: 'https://example.com/docs',
          preview: { title: 'Documentation' },
        },
      }),
    ).toBe('Documentation')
  })
})
