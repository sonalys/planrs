import { describe, expect, it } from 'vitest'
import {
  documentId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import {
  customEffectiveEntries,
  defaultSchemaValue,
  effectiveSchemaVersionFor,
  folderAncestorsChain,
  formatSchemaEntryType,
  propertyValueMatchesSchemaEntry,
  rebaseFolderSubtreeKeys,
  resolveFolderPropertySchema,
  validateEnumOptionDraft,
  validateFolderMoveCompatibility,
  validateNewSchemaEntry,
} from './propertySchemas'
import type {
  DocumentSummary,
  FolderPropertySchemaRecord,
} from '@/lib/models/types'
import type { ResolvedFolder } from './indexTree'

const CHILD_FOLDER = `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000002`
const GRANDCHILD_FOLDER = `${CHILD_FOLDER}/0190a000-0000-7000-8000-000000000003`

describe('propertySchemas', () => {
  it('validates list-based enum options and formats human-readable schema type labels', () => {
    expect(validateEnumOptionDraft('  todo  ', [])).toEqual({
      ok: true,
      value: 'todo',
    })
    expect(validateEnumOptionDraft('todo', ['todo']).ok).toBe(false)
    expect(validateEnumOptionDraft('   ', []).ok).toBe(false)
    expect(
      formatSchemaEntryType({ type: 'enum', item_type: null }),
    ).toBe('Enum<String>')
    expect(
      formatSchemaEntryType({ type: 'list', item_type: 'integer' }),
    ).toBe('List<Integer>')
    expect(
      formatSchemaEntryType({ type: 'string', item_type: null }),
    ).toBe('String')
    expect(
      formatSchemaEntryType({ type: 'url', item_type: null }),
    ).toBe('URL')
    expect(
      formatSchemaEntryType({ type: 'dict', item_type: null }),
    ).toBe('Dictionary')
    expect(
      defaultSchemaValue({ type: 'enum', options: ['todo', 'done'] }),
    ).toEqual({ type: 'enum', value: 'todo' })
  })

  it('builds ancestor chains rooted at the workspace', () => {
    expect(folderAncestorsChain(WORKSPACE_FOLDER_KEY)).toEqual([
      WORKSPACE_FOLDER_KEY,
    ])
    expect(folderAncestorsChain(GRANDCHILD_FOLDER)).toEqual([
      WORKSPACE_FOLDER_KEY,
      CHILD_FOLDER,
      GRANDCHILD_FOLDER,
    ])
  })

  it('includes mandatory workspace structural properties and resolves top-down inheritance', () => {
    const records: FolderPropertySchemaRecord[] = [
      {
        folder_key: WORKSPACE_FOLDER_KEY,
        version: 3,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [
          {
            name: 'Status',
            type: 'enum',
            options: ['todo', 'doing', 'done'],
          },
        ],
      },
      {
        folder_key: CHILD_FOLDER,
        version: 5,
        updated_at: '2026-12-14T00:01:00Z',
        entries: [
          {
            name: 'Status',
            type: 'string',
          },
          {
            name: 'Priority',
            type: 'integer',
          },
        ],
      },
    ]

    const resolvedWorkspace = resolveFolderPropertySchema(
      WORKSPACE_FOLDER_KEY,
      records,
    )
    expect(
      resolvedWorkspace.inherited.some(
        (entry) => entry.name === 'title' && entry.structural && entry.inherited,
      ),
    ).toBe(true)
    expect(
      resolvedWorkspace.inherited.some(
        (entry) =>
          entry.name === 'content_type' && entry.structural && entry.inherited,
      ),
    ).toBe(true)
    expect(
      resolvedWorkspace.inherited.find((entry) => entry.name === 'width'),
    ).toMatchObject({
      name: 'width',
      type: 'enum',
      options: ['thin', 'wide', 'full'],
      default_value: { type: 'enum', value: 'thin' },
      inherited: true,
      structural: true,
    })

    const resolvedChild = resolveFolderPropertySchema(CHILD_FOLDER, records)
    expect(resolvedChild.effective_version).toBe(5)
    expect(resolvedChild.own_version).toBe(5)
    expect(resolvedChild.own.map((e) => e.name)).toEqual(['Priority'])

    const custom = customEffectiveEntries(resolvedChild)
    expect(custom).toHaveLength(2)
    expect(custom[0]).toMatchObject({
      name: 'Status',
      type: 'enum',
      options: ['todo', 'doing', 'done'],
      inherited: true,
      structural: false,
    })
    expect(custom[1]).toMatchObject({
      name: 'Priority',
      type: 'integer',
      inherited: false,
      structural: false,
    })

    expect(effectiveSchemaVersionFor(GRANDCHILD_FOLDER, records)).toBe(5)
    expect(formatSchemaEntryType(custom[0])).toBe('Enum<String>')
  })

  it('rejects overriding workspace structural or inherited parent properties and validates default values', () => {
    const resolved = resolveFolderPropertySchema(CHILD_FOLDER, [
      {
        folder_key: WORKSPACE_FOLDER_KEY,
        version: 1,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [{ name: 'Owner', type: 'string' }],
      },
    ])

    const structuralOverride = validateNewSchemaEntry(
      'title',
      'integer',
      'string',
      [],
      resolved.inherited,
      resolved.own,
    )
    expect(structuralOverride.ok).toBe(false)

    const widthOverride = validateNewSchemaEntry(
      'width',
      'string',
      'string',
      [],
      resolved.inherited,
      resolved.own,
    )
    expect(widthOverride.ok).toBe(false)

    const inheritedOverride = validateNewSchemaEntry(
      'Owner',
      'boolean',
      'string',
      [],
      resolved.inherited,
      resolved.own,
    )
    expect(inheritedOverride.ok).toBe(false)

    const badDefault = validateNewSchemaEntry(
      'Stage',
      'enum',
      'string',
      ['a', 'b', 'c'],
      resolved.inherited,
      resolved.own,
      undefined,
      { type: 'enum', value: 'z' },
    )
    expect(badDefault.ok).toBe(false)

    const validEnum = validateNewSchemaEntry(
      'Stage',
      'enum',
      'string',
      ['a', 'b', 'c'],
      resolved.inherited,
      resolved.own,
      undefined,
      { type: 'enum', value: 'b' },
    )
    expect(validEnum).toEqual({
      ok: true,
      entry: {
        name: 'Stage',
        type: 'enum',
        options: ['a', 'b', 'c'],
        default_value: { type: 'enum', value: 'b' },
      },
    })
  })

  it('validates property values against schema types and enum options', () => {
    const enumSchema = {
      type: 'enum' as const,
      options: ['a', 'b', 'c'],
    }
    expect(
      propertyValueMatchesSchemaEntry({ type: 'enum', value: 'b' }, enumSchema),
    ).toBe(true)
    expect(
      propertyValueMatchesSchemaEntry({ type: 'enum', value: 'd' }, enumSchema),
    ).toBe(false)
    expect(
      propertyValueMatchesSchemaEntry(
        { type: 'string', value: 'b' },
        enumSchema,
      ),
    ).toBe(false)

    const listSchema = {
      type: 'list' as const,
      item_type: 'integer',
    }
    expect(
      propertyValueMatchesSchemaEntry(
        { type: 'list', item_type: 'integer', value: [1, 2] },
        listSchema,
      ),
    ).toBe(true)
    expect(
      propertyValueMatchesSchemaEntry(
        { type: 'list', item_type: 'string', value: ['x'] },
        listSchema,
      ),
    ).toBe(false)
  })

  it('blocks moving folders with own or descendant schemas and incompatible non-empty moves', () => {
    const folderAKey = `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000002`
    const folderASubKey = `${folderAKey}/0190a000-0000-7000-8000-000000000003`
    const folderBKey = `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000004`
    const folderCKey = `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000005`

    const page: DocumentSummary = {
      id: documentId('0190a000-0000-7000-8000-000000000099'),
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
      deleted_at: null,
      deleted_by: null,
      properties: { content_type: 'page', folder: folderAKey, title: 'Doc' },
    }
    const subFolder: ResolvedFolder = {
      id: '0.0.0',
      blockId: '0190a000-0000-7000-8000-000000000013',
      name: 'Sub',
      depth: 2,
      filter: { folder: folderASubKey },
      pages: [],
      children: [],
    }
    const emptyFolderA: ResolvedFolder = {
      id: '0.0',
      blockId: '0190a000-0000-7000-8000-000000000012',
      name: 'Renamed Folder A',
      depth: 1,
      filter: { folder: folderAKey },
      pages: [],
      children: [subFolder],
    }
    const nonEmptyFolderA: ResolvedFolder = {
      ...emptyFolderA,
      pages: [page],
    }
    const oldParents = new Map<string, string | null>([
      [emptyFolderA.blockId, WORKSPACE_FOLDER_KEY],
      [subFolder.blockId, folderAKey],
    ])

    const ownSchemaRecords: FolderPropertySchemaRecord[] = [
      {
        folder_key: folderAKey,
        version: 1,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [{ name: 'Priority', type: 'integer' }],
      },
    ]
    expect(
      validateFolderMoveCompatibility(
        [emptyFolderA],
        oldParents,
        folderBKey,
        ownSchemaRecords,
      ).ok,
    ).toBe(false)
    expect(
      validateFolderMoveCompatibility(
        [nonEmptyFolderA],
        oldParents,
        WORKSPACE_FOLDER_KEY,
        ownSchemaRecords,
      ).ok,
    ).toBe(true)

    const subSchemaRecords: FolderPropertySchemaRecord[] = [
      {
        folder_key: folderASubKey,
        version: 2,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [{ name: 'Owner', type: 'string' }],
      },
    ]
    expect(
      validateFolderMoveCompatibility(
        [emptyFolderA],
        oldParents,
        folderBKey,
        subSchemaRecords,
      ).ok,
    ).toBe(false)

    const targetSchemaRecords: FolderPropertySchemaRecord[] = [
      {
        folder_key: folderBKey,
        version: 3,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [{ name: 'Status', type: 'enum', options: ['a', 'b'] }],
      },
    ]
    expect(
      validateFolderMoveCompatibility(
        [emptyFolderA],
        oldParents,
        folderBKey,
        targetSchemaRecords,
      ).ok,
    ).toBe(true)
    expect(
      validateFolderMoveCompatibility(
        [nonEmptyFolderA],
        oldParents,
        folderBKey,
        targetSchemaRecords,
      ).ok,
    ).toBe(false)
    expect(
      validateFolderMoveCompatibility(
        [nonEmptyFolderA],
        oldParents,
        folderCKey,
        targetSchemaRecords,
      ).ok,
    ).toBe(true)
  })

  it('rebases moved folder keys using UUID segments so paths remain rename-resilient', () => {
    const leafA = '0190a000-0000-7000-8000-000000000002'
    const leafSub = '0190a000-0000-7000-8000-000000000003'
    const targetB = `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000004`
    const pageId = documentId('0190a000-0000-7000-8000-000000000088')
    const folder: ResolvedFolder = {
      id: '0.0',
      blockId: '0190a000-0000-7000-8000-000000000022',
      name: 'Arbitrary Display Name',
      depth: 1,
      filter: { folder: `${WORKSPACE_FOLDER_KEY}/${leafA}` },
      pages: [
        {
          id: pageId,
          created_at: '2026-12-14T00:00:00Z',
          updated_at: '2026-12-14T00:00:00Z',
          deleted_at: null,
          deleted_by: null,
          properties: {
            content_type: 'page',
            folder: `${WORKSPACE_FOLDER_KEY}/${leafA}`,
            title: 'Page',
          },
        },
      ],
      children: [
        {
          id: '0.0.0',
          blockId: '0190a000-0000-7000-8000-000000000023',
          name: 'Another Renamed Folder',
          depth: 2,
          filter: { folder: `${WORKSPACE_FOLDER_KEY}/${leafA}/${leafSub}` },
          pages: [],
          children: [],
        },
      ],
    }

    const result = rebaseFolderSubtreeKeys(folder, targetB)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.plan.blockUpdates).toEqual([
        {
          blockId: folder.blockId,
          filter: { folder: `${targetB}/${leafA}` },
        },
        {
          blockId: folder.children[0].blockId,
          filter: { folder: `${targetB}/${leafA}/${leafSub}` },
        },
      ])
      expect(result.plan.pageMoves).toEqual([
        { pageId, folderKey: `${targetB}/${leafA}` },
      ])
    }
  })
})
