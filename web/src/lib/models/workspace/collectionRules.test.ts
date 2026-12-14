import { describe, expect, it } from 'vitest'
import { documentId } from '@/lib/models/ids'
import type { DocumentSummary } from '@/lib/models/types'
import {
  discoverWorkspaceProperties,
  documentNameGroup,
  folderFilterProperties,
  groupDocuments,
  matchesCollectionFilter,
  nextDefaultFilterProperty,
  normalizeSortName,
  operatorsForPropertyKind,
  parseCollectionFilterGroup,
} from './collectionRules'
import { resolveFolderPropertySchema } from './propertySchemas'

function doc(
  id: string,
  properties: Record<string, unknown>,
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    id: documentId(id),
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-10T10:00:00Z',
    deleted_at: null,
    properties: {
      content_type: 'page',
      folder:
        '0190a000-0000-7000-8000-000000000000/0190a000-0000-7000-8000-000000000001',
      title: 'Untitled',
      ...properties,
    },
    ...overrides,
  }
}

describe('collectionRules', () => {
  it('normalizes titles by stripping leading emojis and bucketing A-Z or #', () => {
    expect(normalizeSortName('🚀 Launch Plan')).toBe('launch plan')
    expect(normalizeSortName('   Alpha ')).toBe('alpha')
    expect(normalizeSortName('')).toBe('untitled')
    expect(documentNameGroup('🚀 Launch Plan')).toBe('L')
    expect(documentNameGroup('123 Roadmap')).toBe('#')
    expect(documentNameGroup('   beta')).toBe('B')
  })

  it('validates persisted collection filter groups and rejects malformed payloads', () => {
    expect(
      parseCollectionFilterGroup({
        match: 'all',
        rules: [{ property: 'Status', operator: 'equals', value: 'Active' }],
      }),
    ).toEqual({
      match: 'all',
      rules: [{ property: 'Status', operator: 'equals', value: 'Active' }],
    })
    expect(parseCollectionFilterGroup({ match: 'xor', rules: [] })).toBeNull()
    expect(
      parseCollectionFilterGroup({
        match: 'all',
        rules: [{ property: '', operator: 'equals', value: 'x' }],
      }),
    ).toBeNull()
    expect(
      parseCollectionFilterGroup({
        match: 'any',
        rules: [{ property: 'Status', operator: 'regex', value: '.*' }],
      }),
    ).toBeNull()
  })

  it('evaluates AND/OR property filter rules across typed properties and matches zero docs when rules are empty', () => {
    const activeDoc = doc('0190a000-0000-7000-8000-000000000001', {
      title: 'Backend Sprint',
      Status: { type: 'string', value: 'Active' },
      Priority: { type: 'integer', value: 2 },
      Done: { type: 'boolean', value: false },
      Tags: { type: 'list', value: ['Backend', 'Urgent'] },
      Due: { type: 'date', value: '2026-12-20' },
    })
    const archivedDoc = doc('0190a000-0000-7000-8000-000000000002', {
      title: 'Old Spec',
      Status: 'Archived',
      Priority: 5,
      Done: true,
      Tags: ['Frontend'],
    })
    const trashedDoc = doc(
      '0190a000-0000-7000-8000-000000000003',
      { title: 'Backend Sprint', Status: 'Active' },
      { deleted_at: '2026-12-11T00:00:00Z' },
    )

    expect(
      matchesCollectionFilter(activeDoc, { match: 'all', rules: [] }),
    ).toBe(false)

    expect(
      matchesCollectionFilter(trashedDoc, {
        match: 'all',
        rules: [{ property: 'Status', operator: 'equals', value: 'Active' }],
      }),
    ).toBe(false)

    const andFilter = {
      match: 'all' as const,
      rules: [
        { property: 'status', operator: 'equals' as const, value: 'active' },
        { property: 'Priority', operator: 'lte' as const, value: '2' },
        { property: 'Done', operator: 'equals' as const, value: 'false' },
        { property: 'Tags', operator: 'includes' as const, value: 'backend' },
        { property: 'Due', operator: 'gte' as const, value: '2026-12-15' },
        { property: 'title', operator: 'contains' as const, value: 'sprint' },
      ],
    }
    expect(matchesCollectionFilter(activeDoc, andFilter)).toBe(true)
    expect(matchesCollectionFilter(archivedDoc, andFilter)).toBe(false)

    const orFilter = {
      match: 'any' as const,
      rules: [
        { property: 'Status', operator: 'equals' as const, value: 'Archived' },
        { property: 'Tags', operator: 'includes' as const, value: 'urgent' },
      ],
    }
    expect(matchesCollectionFilter(activeDoc, orFilter)).toBe(true)
    expect(matchesCollectionFilter(archivedDoc, orFilter)).toBe(true)
  })

  it('discovers custom property names, inferred types, and sample values only from readable standalone pages', () => {
    const props = discoverWorkspaceProperties([
      doc('0190a000-0000-7000-8000-000000000001', {
        Status: { type: 'string', value: 'Active' },
        Points: 3,
        Tags: ['ops', 'infra'],
      }),
      doc(
        '0190a000-0000-7000-8000-000000000002',
        { SecretProp: 'ShouldNotAppear' },
        { deleted_at: '2026-12-12T00:00:00Z' },
      ),
    ])
    expect(props.map((p) => p.name)).toEqual(['Points', 'Status', 'Tags'])
    expect(props.find((p) => p.name === 'Status')?.samples).toEqual(['Active'])
    expect(props.find((p) => p.name === 'Tags')?.kind).toBe('list')
  })

  it('groups documents into date buckets and A-Z/# name buckets while preserving order', () => {
    const now = new Date('2026-12-13T15:00:00Z')
    const d1 = doc(
      '0190a000-0000-7000-8000-000000000001',
      { title: 'Alpha' },
      { updated_at: '2026-12-13T12:00:00Z' },
    )
    const d2 = doc(
      '0190a000-0000-7000-8000-000000000002',
      { title: '123 Spec' },
      { updated_at: '2026-12-12T12:00:00Z' },
    )
    const d3 = doc(
      '0190a000-0000-7000-8000-000000000003',
      { title: 'April Notes' },
      { updated_at: '2026-10-05T12:00:00Z' },
    )

    const byUpdated = groupDocuments([d1, d2, d3], 'updated_at', now)
    expect(byUpdated.map((g) => g.label)).toEqual([
      'Today',
      'Yesterday',
      expect.stringContaining('2026'),
    ])

    const byName = groupDocuments([d2, d1, d3], 'name', now)
    expect(byName.map((g) => [g.label, g.items.length])).toEqual([
      ['#', 1],
      ['A', 2],
    ])

    const todayZ = doc(
      '0190a000-0000-7000-8000-000000000010',
      { title: 'Zeta' },
      { updated_at: '2026-12-13T14:00:00Z' },
    )
    const todayA = doc(
      '0190a000-0000-7000-8000-000000000011',
      { title: '🚀 Alpha' },
      { updated_at: '2026-12-13T11:00:00Z' },
    )
    const todayM = doc(
      '0190a000-0000-7000-8000-000000000012',
      { title: 'Middle' },
      { updated_at: '2026-12-13T13:00:00Z' },
    )
    const byUpdatedSortedByName = groupDocuments(
      [todayZ, todayM, todayA],
      'updated_at',
      now,
      'name',
      'asc',
    )
    expect(byUpdatedSortedByName[0].label).toBe('Today')
    expect(byUpdatedSortedByName[0].items.map((item) => item.id)).toEqual([
      todayA.id,
      todayM.id,
      todayZ.id,
    ])
  })

  it('enforces backend-aligned 32-rule and 512-byte value limits and exact RFC3339 timestamps', () => {
    const valid32 = Array.from({ length: 32 }, (_, idx) => ({
      property: `p${idx}`,
      operator: 'exists',
    }))
    expect(
      parseCollectionFilterGroup({ match: 'all', rules: valid32 }),
    ).not.toBeNull()
    expect(
      parseCollectionFilterGroup({
        match: 'all',
        rules: [...valid32, { property: 'extra', operator: 'exists' }],
      }),
    ).toBeNull()

    expect(
      parseCollectionFilterGroup({
        match: 'all',
        rules: [
          { property: 'title', operator: 'contains', value: 'a'.repeat(512) },
        ],
      }),
    ).not.toBeNull()
    expect(
      parseCollectionFilterGroup({
        match: 'all',
        rules: [
          { property: 'title', operator: 'contains', value: 'a'.repeat(513) },
        ],
      }),
    ).toBeNull()

    const exact = doc(
      '0190a000-0000-7000-8000-000000000020',
      {
        title: 'Exact',
        BadCoords: { type: 'coordinates', value: { lat: null, lng: null } },
      },
      { created_at: '2026-12-13T12:00:00.000Z' },
    )
    expect(
      matchesCollectionFilter(exact, {
        match: 'all',
        rules: [
          {
            property: 'created_at',
            operator: 'equals',
            value: '2026-12-13T12:00:00Z',
          },
          { property: 'BadCoords', operator: 'is_empty' },
        ],
      }),
    ).toBe(true)
    expect(
      matchesCollectionFilter(exact, {
        match: 'all',
        rules: [
          {
            property: 'created_at',
            operator: 'gt',
            value: '2026-12-13T12:00:00Z',
          },
        ],
      }),
    ).toBe(false)
  })

  it('targets inherited and own folder property schema entries with authoritative types and enum/list metadata', () => {
    const schema = resolveFolderPropertySchema('workspace/tasks', [
      {
        folder_key: 'workspace',
        version: 1,
        updated_at: '2026-12-10T00:00:00Z',
        entries: [{ name: 'Owner', type: 'user' }],
      },
      {
        folder_key: 'workspace/tasks',
        version: 2,
        updated_at: '2026-12-11T00:00:00Z',
        entries: [
          { name: 'Status', type: 'enum', options: ['Todo', 'Doing', 'Done'] },
          { name: 'Reviewers', type: 'list', item_type: 'user' },
          { name: 'Meta', type: 'dict' },
        ],
      },
    ])

    const folderDoc = doc('0190a000-0000-7000-8000-000000000031', {
      Status: { type: 'enum', value: 'Todo' },
      Note: { type: 'string', value: 'Local extra' },
    })

    const target = folderFilterProperties(schema, [folderDoc], [
      { name: 'UnrelatedWorkspaceProp', kind: 'string', samples: ['x'] },
    ])

    expect(target.hasSchema).toBe(true)
    expect(target.properties.map((p) => p.name)).toEqual([
      'Owner',
      'Status',
      'Reviewers',
      'Meta',
      'Note',
    ])
    expect(target.properties.filter((p) => p.fromSchema).map((p) => p.name)).toEqual([
      'Owner',
      'Status',
      'Reviewers',
      'Meta',
    ])
    expect(target.properties.find((p) => p.name === 'Status')).toMatchObject({
      kind: 'enum',
      options: ['Todo', 'Doing', 'Done'],
      samples: ['Todo', 'Doing', 'Done'],
      fromSchema: true,
    })
    expect(target.properties.find((p) => p.name === 'Reviewers')).toMatchObject({
      kind: 'list',
      itemType: 'user',
      fromSchema: true,
    })
    expect(operatorsForPropertyKind('dict')).toEqual([
      'is_not_empty',
      'is_empty',
      'exists',
      'not_exists',
    ])
    expect(
      nextDefaultFilterProperty(target.properties, [{ property: 'Owner' }]),
    ).toBe('Status')

    const emptySchema = resolveFolderPropertySchema('workspace/free', [])
    const freeTarget = folderFilterProperties(emptySchema, [folderDoc], [
      { name: 'UnrelatedWorkspaceProp', kind: 'string', samples: ['x'] },
    ])
    expect(freeTarget.hasSchema).toBe(false)
    expect(freeTarget.properties.map((p) => p.name)).toEqual(['Note', 'Status'])
  })
})
