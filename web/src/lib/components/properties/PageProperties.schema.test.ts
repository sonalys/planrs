import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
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
})
