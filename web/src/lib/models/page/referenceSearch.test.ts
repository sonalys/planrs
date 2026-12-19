import { describe, expect, it } from 'vitest'
import type {
  ReferenceDocumentOption,
  ReferenceTargetDetails,
} from './referencePicker'
import {
  buildReferenceSearchGroups,
  extractDocumentReferenceItems,
} from './referenceSearch'

const docRoadmap: ReferenceDocumentOption = {
  id: 'doc-1',
  title: 'Roadmap Q1',
  properties: [
    { path: 'title', label: 'Title', depth: 0, value: 'Roadmap Q1', type: 'string' },
    { path: 'Status', label: 'Status', depth: 0, value: 'On Track', type: 'string' },
    { path: 'Budget', label: 'Budget', depth: 0, value: '12500', type: 'integer' },
  ],
}

const docTracker: ReferenceDocumentOption = {
  id: 'doc-2',
  title: 'Grocery Tracker',
  properties: [
    { path: 'title', label: 'Title', depth: 0, value: 'Grocery Tracker', type: 'string' },
    { path: 'Owner', label: 'Owner', depth: 0, value: 'Ada Lovelace', type: 'string' },
  ],
}

const docShared: ReferenceDocumentOption = {
  id: 'doc-3',
  title: 'Shared resources',
  properties: [
    { path: 'Owner', label: 'Owner', depth: 0, value: 'Grace', type: 'string' },
  ],
}

const trackerDetails: ReferenceTargetDetails = {
  properties: docTracker.properties ?? [],
  sections: [
    { key: 'h-1', label: 'Heading', value: 'Weekly shopping' },
    { key: 'chk-1', label: 'Checklist', value: 'Buy oat milk' },
    { key: 'task-1', label: 'Recurring task', value: 'Clean espresso grinder' },
  ],
  tables: [
    {
      id: 'tbl-expenses',
      name: 'Expenses',
      columns: [
        { id: 'c-item', name: 'Item' },
        { id: 'c-cost', name: 'Cost' },
      ],
      rows: [
        {
          id: 'r-1',
          index: 1,
          cells: [
            { columnId: 'c-item', key: 'r-1:c-item', value: 'Cold brew beans' },
            { columnId: 'c-cost', key: 'r-1:c-cost', value: '24' },
          ],
        },
        {
          id: 'r-2',
          index: 2,
          cells: [
            { columnId: 'c-item', key: 'r-2:c-item', value: 'Matcha powder' },
            { columnId: 'c-cost', key: 'r-2:c-cost', value: '38' },
          ],
        },
      ],
    },
  ],
}

describe('buildReferenceSearchGroups', () => {
  it('lists recent pages first on empty query and preserves up to 100 pages', () => {
    const docs = Array.from({ length: 12 }, (_, index) => ({
      id: `doc-${index + 1}`,
      title: `Page ${index + 1}`,
    }))
    const result = buildReferenceSearchGroups({
      query: '',
      documents: docs,
      recentDocIds: ['doc-10', 'doc-3'],
      folderNameByDocId: new Map([['doc-10', 'Planning']]),
    })

    expect(result.groups.map((group) => group.key)).toEqual(['recent', 'pages'])
    expect(result.groups[0]?.label).toBe('Recent pages')
    expect(result.groups[0]?.items.map((item) => item.doc.id)).toEqual([
      'doc-10',
      'doc-3',
    ])
    expect(result.groups[0]?.items[0]?.subtitle).toBe('Planning')
    expect(result.items).toHaveLength(12)
    expect(result.availableCategories).toEqual([])
  })

  it('uses offline group label when network is offline', () => {
    const result = buildReferenceSearchGroups({
      query: '',
      documents: [docRoadmap, docTracker],
      recentDocIds: ['doc-1'],
      online: false,
    })

    expect(result.groups[0]?.label).toBe('Saved offline pages')
  })

  it('fuzzy-matches page titles with typos and subsequences', () => {
    const typo = buildReferenceSearchGroups({
      query: 'roadmpa',
      documents: [docRoadmap, docTracker, docShared],
    })
    expect(typo.items[0]?.doc.id).toBe('doc-1')

    const subseq = buildReferenceSearchGroups({
      query: 'rdmq1',
      documents: [docRoadmap, docTracker, docShared],
    })
    expect(subseq.items[0]?.doc.id).toBe('doc-1')
  })

  it('does not spam unrelated properties when a single-token query matches only the page title', () => {
    const result = buildReferenceSearchGroups({
      query: 'Shared',
      documents: [docRoadmap, docTracker, docShared],
    })

    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({
      kind: 'page',
      doc: docShared,
    })
  })

  it('finds properties, tables, cells, checklists, recurring tasks, and views globally', () => {
    const detailsByDocId = new Map<string, ReferenceTargetDetails>([
      [docTracker.id, trackerDetails],
    ])

    const propResult = buildReferenceSearchGroups({
      query: 'On Trck',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
    })
    expect(propResult.items[0]).toMatchObject({
      kind: 'property',
      doc: docRoadmap,
      property: 'Status',
      section: null,
    })

    const checklistResult = buildReferenceSearchGroups({
      query: 'oat milk',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
      remoteHits: [
        {
          doc: docTracker,
          snippet: 'Buy oat milk',
          matchedInTitle: false,
          matchedInContent: true,
          score: 180,
          highlightTerms: ['oat', 'milk'],
        },
      ],
    })
    expect(checklistResult.groups[0]?.key).toBe('checklists')
    expect(checklistResult.items[0]).toMatchObject({
      kind: 'checklist',
      doc: docTracker,
      section: 'chk-1',
      title: 'Buy oat milk',
    })
    expect(
      checklistResult.availableCategories.map((entry) => entry.id),
    ).toEqual(['all', 'pages', 'checklists'])

    const cellResult = buildReferenceSearchGroups({
      query: 'Matcha',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
    })
    expect(cellResult.items[0]).toMatchObject({
      kind: 'cell',
      doc: docTracker,
      section: 'r-2:c-item',
      title: 'Matcha powder',
    })

    const columnQuery = buildReferenceSearchGroups({
      query: 'Cost',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
    })
    expect(columnQuery.items.map((item) => item.kind)).toEqual(['table'])
    expect(columnQuery.items[0]?.tableId).toBe('tbl-expenses')

    const taskResult = buildReferenceSearchGroups({
      query: 'espresso grinder',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
    })
    expect(taskResult.items[0]).toMatchObject({
      kind: 'task',
      doc: docTracker,
      section: 'task-1',
    })

    const viewResult = buildReferenceSearchGroups({
      query: 'Weekly shopping',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
      allowViewBlocks: true,
      currentDocumentId: docRoadmap.id,
    })
    expect(viewResult.items[0]).toMatchObject({
      kind: 'view',
      doc: docTracker,
      section: 'h-1',
      insertAsView: true,
    })

    const sameDocView = buildReferenceSearchGroups({
      query: 'Weekly shopping',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
      allowViewBlocks: true,
      currentDocumentId: docTracker.id,
    })
    expect(sameDocView.items.some((item) => item.kind === 'view')).toBe(false)
  })

  it('supports multi-token page + item queries and category filtering', () => {
    const detailsByDocId = new Map<string, ReferenceTargetDetails>([
      [docTracker.id, trackerDetails],
    ])

    const crossField = buildReferenceSearchGroups({
      query: 'tracker milk',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
    })
    expect(crossField.items[0]).toMatchObject({
      kind: 'checklist',
      doc: docTracker,
      section: 'chk-1',
    })

    const filtered = buildReferenceSearchGroups({
      query: 'o',
      category: 'properties',
      documents: [docRoadmap, docTracker],
      detailsByDocId,
    })
    expect(filtered.groups.map((group) => group.key)).toEqual(['properties'])
    expect(filtered.availableCategories.map((entry) => entry.id)).toContain(
      'properties',
    )
    expect(filtered.availableCategories.map((entry) => entry.id)).toContain(
      'pages',
    )
  })

  it('extracts non-title properties and structured blocks without duplicates', () => {
    const extracted = extractDocumentReferenceItems(
      docTracker,
      trackerDetails,
      { allowViewBlocks: true, currentDocumentId: docRoadmap.id },
    )
    expect(extracted.some((item) => item.property === 'title')).toBe(false)
    expect(extracted.map((item) => item.kind)).toEqual([
      'property',
      'view',
      'checklist',
      'task',
      'table',
      'cell',
      'cell',
      'cell',
      'cell',
    ])
  })
})
