import { describe, expect, it } from 'vitest'
import { documentId, newLocalRowId, newSectionId } from '@/lib/models/ids'
import { linkedDocumentIds } from '@/lib/api/offlineLinks'
import type { Snapshot } from '@/lib/models/types'

/*
 * Requirements: linked documents stay in the offline cache even when they are
 * not in the sidebar rotation. The app follows reference targets, inline
 * rich-text links, view sources, checklist entries, and table rows/cells,
 * downloads their state while online, and keeps them in the persisted access
 * snapshot.
 */

const INLINE = documentId('0190a000-0000-7000-8000-000000000301')
const SECTIONS = documentId('0190a000-0000-7000-8000-000000000302')
const CHECKLIST = documentId('0190a000-0000-7000-8000-000000000303')
const VIEW = documentId('0190a000-0000-7000-8000-000000000304')
const ROW = documentId('0190a000-0000-7000-8000-000000000305')
const CELL = documentId('0190a000-0000-7000-8000-000000000306')
const PROPERTY = documentId('0190a000-0000-7000-8000-000000000307')

describe('linkedDocumentIds', () => {
  it('collects inline, typed, checklist, view, table, and property links', () => {
    const snapshot: Snapshot = {
      shape: {
        name: 'page',
        sections: { title: 'string', checklist: 'array' },
      },
      sections: {
        title: JSON.stringify('Page'),
        overview: `<p>Open <span data-doc-ref="${INLINE}" data-doc-property="title">Inline</span></p>`,
        checklist: [
          { $ref: CHECKLIST, properties: { label: 'title', done: 'done' } },
        ],
        reference: { $ref: SECTIONS, section: 'overview' },
      },
      properties: {
        link: { type: 'reference', value: { $ref: PROPERTY } },
      },
      page_sections: [
        {
          id: newSectionId(),
          type: 'view',
          view: { $ref: VIEW, section: 'table' },
        },
        {
          id: newSectionId(),
          type: 'table',
          table: {
            columns: [],
            rows: [{ $ref: ROW }, { $ref: newLocalRowId() }],
            cells: {
              [`${CELL}|column`]: { $ref: CELL, path: 'title' },
            },
          },
        },
      ],
    }

    expect(new Set(linkedDocumentIds(snapshot))).toEqual(
      new Set([
        INLINE,
        SECTIONS,
        CHECKLIST,
        VIEW,
        ROW,
        CELL,
        PROPERTY,
      ]),
    )
  })

  it('ignores invalid ids and local table rows', () => {
    expect(
      linkedDocumentIds(
        '<span data-doc-ref="not-an-id">Broken</span>',
        { $ref: 'local-row:abc' },
        { targetId: 'also-not-an-id' },
      ),
    ).toEqual([])
  })

  it('accepts several snapshots and de-duplicates targets', () => {
    expect(
      linkedDocumentIds(
        { $ref: INLINE },
        { $ref: INLINE },
        `<span data-doc-ref='${INLINE}'>Again</span>`,
      ),
    ).toEqual([INLINE])
  })
})
