import { describe, expect, it } from 'vitest'
import { documentId } from '@/lib/models/ids'
import type { ResolvedFolder } from './folders'
import {
  buildFolderPathLabels,
  buildSharePageGroups,
  buildSharePlacementLayout,
  defaultNewPageTitle,
  filterShareFolders,
  type ShareDestinationFolder,
  type ShareDestinationPage,
  shareDialogHeading,
  sharePlacementSummary,
  shareSlotAriaLabel,
} from './incomingShare'

const p1 = documentId('0190a000-0000-7000-8000-000000000001')
const p2 = documentId('0190a000-0000-7000-8000-000000000002')
const p3 = documentId('0190a000-0000-7000-8000-000000000003')
const p4 = documentId('0190a000-0000-7000-8000-000000000004')

describe('incomingShare models', () => {
  it('builds readable folder paths while skipping a single workspace root prefix', () => {
    const tree: ResolvedFolder[] = [
      {
        id: '0',
        blockId: 'b-root',
        name: 'Workspace',
        depth: 0,
        filter: { folder: 'root' },
        pages: [],
        children: [
          {
            id: '0.0',
            blockId: 'b-proj',
            name: 'Projects',
            depth: 1,
            filter: { folder: 'proj' },
            pages: [],
            children: [
              {
                id: '0.0.0',
                blockId: 'b-rec',
                name: 'Receipts',
                depth: 2,
                filter: { folder: 'rec' },
                pages: [],
                children: [],
              },
            ],
          },
          {
            id: '0.1',
            blockId: 'b-col',
            kind: 'collection',
            name: 'Recent',
            depth: 1,
            filter: {},
            collectionFilter: { match: 'all', rules: [] },
            pages: [],
            children: [],
          },
        ],
      },
    ]

    const paths = buildFolderPathLabels(tree)
    expect(paths.get('0')).toBe('Workspace')
    expect(paths.get('0.0')).toBe('Projects')
    expect(paths.get('0.0.0')).toBe('Projects / Receipts')
    expect(paths.has('0.1')).toBe(false)
  })

  it('groups destination pages by current, favorites, and recent, and ranks search matches', () => {
    const pages: ShareDestinationPage[] = [
      {
        id: p1,
        title: 'Weekly Notes',
        folderId: '0.0',
        folderPath: 'Work',
        isCurrent: false,
        isFavorite: false,
        updatedAt: '2026-06-01T10:00:00Z',
      },
      {
        id: p2,
        title: 'Receipts 2026',
        folderId: '0.1',
        folderPath: 'Finance / Tax',
        isCurrent: false,
        isFavorite: true,
        updatedAt: '2026-06-02T10:00:00Z',
      },
      {
        id: p3,
        title: 'Active Scratchpad',
        folderId: '0.0',
        folderPath: 'Work',
        isCurrent: true,
        isFavorite: true,
        updatedAt: '2026-05-01T10:00:00Z',
      },
      {
        id: p4,
        title: 'Travel Receipt Archive',
        folderId: '0.2',
        folderPath: 'Trips',
        isCurrent: false,
        isFavorite: false,
        updatedAt: '2026-06-05T10:00:00Z',
      },
    ]

    const grouped = buildSharePageGroups(pages, '')
    expect(grouped.map((g) => g.key)).toEqual(['current', 'favorites', 'recent'])
    expect(grouped[0].items.map((p) => p.id)).toEqual([p3])
    expect(grouped[1].items.map((p) => p.id)).toEqual([p2])
    expect(grouped[2].items.map((p) => p.id)).toEqual([p4, p1])

    const matched = buildSharePageGroups(pages, 'receipt')
    expect(matched).toHaveLength(1)
    expect(matched[0].key).toBe('matches')
    expect(matched[0].items.map((p) => p.id)).toEqual([p2, p4])

    const byFolder = buildSharePageGroups(pages, 'finance')
    expect(byFolder[0].items.map((p) => p.id)).toEqual([p2])
  })

  it('filters folders and generates titles and headings', () => {
    const folders: ShareDestinationFolder[] = [
      { id: '0', blockId: 'b0', name: 'Workspace', path: 'Workspace', depth: 0, folderKey: 'k0' },
      { id: '0.0', blockId: 'b1', name: 'Receipts', path: 'Finance / Receipts', depth: 1, folderKey: 'k1' },
    ]
    expect(filterShareFolders(folders, 'fin').map((f) => f.id)).toEqual(['0.0'])

    expect(
      defaultNewPageTitle([
        { name: 'tax_receipt_2026.pdf', isImage: false, mimeType: 'application/pdf' },
      ]),
    ).toBe('tax receipt 2026')
    expect(
      defaultNewPageTitle([
        { name: 'a.jpg', isImage: true, mimeType: 'image/jpeg' },
        { name: 'b.png', isImage: true, mimeType: 'image/png' },
      ]),
    ).toBe('Shared images (2)')
    expect(
      defaultNewPageTitle([
        { name: 'a.jpg', isImage: true, mimeType: 'image/jpeg' },
        { name: 'b.pdf', isImage: false, mimeType: 'application/pdf' },
      ]),
    ).toBe('Shared files (2)')

    expect(
      shareDialogHeading([{ isImage: true, mimeType: 'image/jpeg' }]),
    ).toBe('Place shared image')
    expect(
      shareDialogHeading([
        { isImage: true, mimeType: 'image/jpeg' },
        { isImage: true, mimeType: 'image/png' },
      ]),
    ).toBe('Place 2 shared images')
    expect(
      shareDialogHeading([
        { isImage: false, mimeType: 'application/pdf' },
      ]),
    ).toBe('Place shared file')

    expect(
      sharePlacementSummary([
        { name: 'receipt.pdf', isImage: false, mimeType: 'application/pdf' },
      ]),
    ).toBe('receipt.pdf')
    expect(
      sharePlacementSummary([
        { name: 'a.jpg', isImage: true, mimeType: 'image/jpeg' },
        { name: 'b.png', isImage: true, mimeType: 'image/png' },
      ]),
    ).toBe('2 images')

    const sections = [
      { id: 's0', empty: true },
      { id: 's1', empty: false, label: 'Heading' },
      { id: 's2', empty: true },
      { id: 's3', empty: true },
      { id: 's4', empty: false, label: 'Canvas' },
      { id: 's5', empty: true },
      { id: 's6', empty: true },
    ]
    const layout = buildSharePlacementLayout(sections, (entry) => entry.empty)
    expect(layout.entries.map((entry) => entry.section.id)).toEqual(['s1', 's4'])
    expect(layout.entries.map((entry) => entry.beforeSlot)).toEqual([
      { insertIndex: 1, prevSectionIndex: null, nextSectionIndex: 1 },
      { insertIndex: 2, prevSectionIndex: 1, nextSectionIndex: 4 },
    ])
    expect(layout.trailingSlot).toEqual({
      insertIndex: 5,
      prevSectionIndex: 4,
      nextSectionIndex: null,
    })

    const labelOf = (index: number) => sections[index]?.label ?? 'Text'
    expect(shareSlotAriaLabel(layout.entries[0].beforeSlot, labelOf)).toBe(
      'Place before Heading',
    )
    expect(shareSlotAriaLabel(layout.entries[1].beforeSlot, labelOf)).toBe(
      'Place between Heading and Canvas',
    )
    expect(shareSlotAriaLabel(layout.trailingSlot, labelOf)).toBe(
      'Place after Canvas',
    )

    const allEmpty = buildSharePlacementLayout(
      [
        { id: 'e0', empty: true },
        { id: 'e1', empty: true },
      ],
      (entry) => entry.empty,
    )
    expect(allEmpty.entries).toEqual([])
    expect(allEmpty.trailingSlot).toEqual({
      insertIndex: 0,
      prevSectionIndex: null,
      nextSectionIndex: null,
    })
    expect(shareSlotAriaLabel(allEmpty.trailingSlot, () => 'Text')).toBe(
      'Place here',
    )
  })
})
