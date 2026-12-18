import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userId, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import type { EffectivePropertySchemaEntry } from '@/lib/models/types'
import PageProperties from './PageProperties.svelte'

describe('PageProperties schema locks and enum editing', () => {
  it('locks name, type, and deletion for schema-enforced properties while allowing enum value selection', async () => {
    const savePropertyValue = vi.fn().mockResolvedValue(true)
    const confirmRemovePageProperty = vi.fn()
    const schemaByName = new Map<string, EffectivePropertySchemaEntry>([
      [
        'Status',
        {
          name: 'Status',
          type: 'enum',
          item_type: null,
          options: ['a', 'b', 'c'],
          source_folder_key: WORKSPACE_FOLDER_KEY,
          inherited: true,
          structural: false,
        },
      ],
    ])

    render(PageProperties, {
      properties: [
        {
          key: 'prop-status',
          name: 'Status',
          value: { type: 'enum', value: 'a' },
        },
        {
          key: 'prop-note',
          name: 'Note',
          value: { type: 'string', value: 'hello' },
        },
      ],
      schemaByName,
      folderNameByKey: () => 'Workspace',
      pageCanWrite: true,
      propertiesOpen: true,
      editingProperty: 'prop-status',
      propertyNameDraft: 'Status',
      newPropertyName: '',
      newPropertyType: 'string',
      newPropertyValue: '',
      newPropertyReference: null,
      linkOptions: [],
      propertyUserOptions: [],
      propertyDocumentOptions: [],
      referenceValues: {},
      onOpenDocument: () => {},
      onOpenUser: () => {},
      loadReferenceTarget: async () => ({ properties: [], sections: [] }),
      toggleProperties: () => {},
      beginPropertyRowEdit: () => {},
      handlePropertyRowFocusOut: () => {},
      finishPropertyEdit: () => {},
      renamePageProperty: async () => {},
      changePropertyType: async () => {},
      savePropertyValue,
      confirmRemovePageProperty,
      startPropertyEdit: async () => {},
      addPageProperty: async () => {},
    })

    expect(screen.queryByLabelText('Property name Status')).toBeNull()
    expect(screen.queryByLabelText('Type of Status')).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Delete property Status' }),
    ).toBeNull()
    expect(screen.getByText('Enum<String>')).toBeVisible()
    expect(
      screen.getByText('String', { selector: '.property-type-label' }),
    ).toBeVisible()

    const enumSelect = screen.getByLabelText('Enum value') as HTMLSelectElement
    expect([...enumSelect.options].map((option) => option.value)).toEqual([
      'a',
      'b',
      'c',
    ])
    await fireEvent.change(enumSelect, { target: { value: 'c' } })
    expect(savePropertyValue).toHaveBeenCalledWith('prop-status', {
      type: 'enum',
      value: 'c',
    })
  })

  it('supports projected per-user enum editing on read-only pages and keeps metadata projections non-editable', async () => {
    const savePropertyValue = vi.fn().mockResolvedValue(true)
    const startPropertyEdit = vi.fn().mockResolvedValue(undefined)
    const onOpenUser = vi.fn()
    const anaId = userId('0190a000-0000-7000-8000-000000000001')
    const schemaByName = new Map<string, EffectivePropertySchemaEntry>([
      [
        'width',
        {
          name: 'width',
          type: 'enum',
          options: ['thin', 'wide', 'full'],
          default_value: { type: 'enum', value: 'thin' },
          source_folder_key: 'system',
          inherited: true,
          structural: true,
        },
      ],
    ])

    const { rerender } = render(PageProperties, {
      properties: [
        {
          key: 'width',
          name: 'width',
          displayName: 'Width',
          value: { type: 'enum', value: 'thin' },
        },
        {
          key: '__projected:offline_policy',
          name: 'offline_policy',
          displayName: 'Offline policy',
          value: { type: 'enum', value: 'auto' },
          projected: true,
          locked: true,
          lockTitle: 'Per-user device preference',
          typeLabel: 'Enum<String>',
          enumOptions: ['auto', 'pinned', 'excluded'],
          editable: true,
        },
        {
          key: '__projected:created_by',
          name: 'created_by',
          displayName: 'Created by',
          value: { type: 'user', value: { $user: anaId } },
          projected: true,
          locked: true,
          lockTitle: 'Document metadata (read-only)',
          typeLabel: 'User',
          editable: false,
        },
        {
          key: '__projected:created_at',
          name: 'created_at',
          displayName: 'Created at',
          value: { type: 'date', value: '12/18/2026, 10:00:00 AM' },
          projected: true,
          locked: true,
          lockTitle: 'Document metadata (read-only)',
          typeLabel: 'Timestamp',
          editable: false,
        },
      ],
      schemaByName,
      folderNameByKey: () => 'Workspace',
      pageCanWrite: false,
      propertiesOpen: true,
      editingProperty: null,
      propertyNameDraft: '',
      newPropertyName: '',
      newPropertyType: 'string',
      newPropertyValue: '',
      newPropertyReference: null,
      linkOptions: [],
      propertyUserOptions: [{ id: anaId, username: 'ana' }],
      propertyDocumentOptions: [],
      referenceValues: {},
      onOpenDocument: () => {},
      onOpenUser,
      loadReferenceTarget: async () => ({ properties: [], sections: [] }),
      toggleProperties: () => {},
      beginPropertyRowEdit: () => {},
      handlePropertyRowFocusOut: () => {},
      finishPropertyEdit: () => {},
      renamePageProperty: async () => {},
      changePropertyType: async () => {},
      savePropertyValue,
      confirmRemovePageProperty: () => {},
      startPropertyEdit,
      addPageProperty: async () => {},
    })

    const widthRow = document.querySelector<HTMLElement>(
      'tr[data-property-row="width"]',
    )
    const offlineRow = document.querySelector<HTMLElement>(
      'tr[data-property-row="__projected:offline_policy"]',
    )
    const createdByRow = document.querySelector<HTMLElement>(
      'tr[data-property-row="__projected:created_by"]',
    )
    const createdAtRow = document.querySelector<HTMLElement>(
      'tr[data-property-row="__projected:created_at"]',
    )
    expect(widthRow).not.toBeNull()
    expect(offlineRow).not.toBeNull()
    expect(createdByRow).not.toBeNull()
    expect(createdAtRow).not.toBeNull()
    if (!widthRow || !offlineRow || !createdByRow || !createdAtRow) return

    expect(
      within(widthRow).queryByRole('button', { name: 'Edit Width' }),
    ).toBeNull()
    expect(within(widthRow).getByText('Width')).toBeVisible()
    expect(
      within(widthRow).getByLabelText('Enforced by Workspace (structural)'),
    ).toBeVisible()
    expect(within(offlineRow).getByText('Offline policy')).toBeVisible()
    expect(
      within(offlineRow).getByRole('button', { name: 'Edit Offline policy' }),
    ).toBeVisible()
    expect(
      within(offlineRow).getByLabelText('Per-user device preference'),
    ).toBeVisible()
    expect(within(createdByRow).getByText('Created by')).toBeVisible()
    expect(
      within(createdByRow).queryByRole('button', { name: 'Edit Created by' }),
    ).toBeNull()
    expect(within(createdAtRow).getByText('Created at')).toBeVisible()
    expect(
      within(createdAtRow).queryByRole('button', { name: 'Edit Created at' }),
    ).toBeNull()
    expect(within(createdAtRow).getByText('Timestamp')).toBeVisible()

    await fireEvent.click(within(createdByRow).getByRole('button', { name: '@ana' }))
    expect(onOpenUser).toHaveBeenCalledWith(anaId)

    await fireEvent.keyDown(createdAtRow, { key: 'Enter' })
    expect(startPropertyEdit).not.toHaveBeenCalled()

    await fireEvent.keyDown(offlineRow, { key: 'Enter' })
    expect(startPropertyEdit).toHaveBeenCalledWith('__projected:offline_policy')

    await rerender({
      properties: [
        {
          key: 'width',
          name: 'width',
          displayName: 'Width',
          value: { type: 'enum', value: 'thin' },
        },
        {
          key: '__projected:offline_policy',
          name: 'offline_policy',
          displayName: 'Offline policy',
          value: { type: 'enum', value: 'auto' },
          projected: true,
          locked: true,
          lockTitle: 'Per-user device preference',
          typeLabel: 'Enum<String>',
          enumOptions: ['auto', 'pinned', 'excluded'],
          editable: true,
        },
      ],
      schemaByName,
      folderNameByKey: () => 'Workspace',
      pageCanWrite: false,
      propertiesOpen: true,
      editingProperty: '__projected:offline_policy',
      propertyNameDraft: 'offline_policy',
      newPropertyName: '',
      newPropertyType: 'string',
      newPropertyValue: '',
      newPropertyReference: null,
      linkOptions: [],
      propertyUserOptions: [{ id: anaId, username: 'ana' }],
      propertyDocumentOptions: [],
      referenceValues: {},
      onOpenDocument: () => {},
      onOpenUser,
      loadReferenceTarget: async () => ({ properties: [], sections: [] }),
      toggleProperties: () => {},
      beginPropertyRowEdit: () => {},
      handlePropertyRowFocusOut: () => {},
      finishPropertyEdit: () => {},
      renamePageProperty: async () => {},
      changePropertyType: async () => {},
      savePropertyValue,
      confirmRemovePageProperty: () => {},
      startPropertyEdit,
      addPageProperty: async () => {},
    })

    const policySelect = screen.getByLabelText('Enum value') as HTMLSelectElement
    expect([...policySelect.options].map((option) => option.value)).toEqual([
      'auto',
      'pinned',
      'excluded',
    ])
    await fireEvent.change(policySelect, { target: { value: 'pinned' } })
    expect(savePropertyValue).toHaveBeenCalledWith(
      '__projected:offline_policy',
      { type: 'enum', value: 'pinned' },
    )
  })
})
