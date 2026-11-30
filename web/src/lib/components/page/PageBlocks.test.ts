import { fireEvent, render, screen } from '@testing-library/svelte'
import type { ComponentProps } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import PageMeta from './PageMeta.svelte'
import PageProperties from './PageProperties.svelte'
import { documentId, userId } from '@/lib/models/ids'
import type { ActivityPerson, DocumentActivity, WhoAmI } from '@/lib/models/types'

/*
 * Requirements: the page meta line shows who created/updated the page, marks
 * trashed pages read-only with a restore action, and offers the section
 * arrangement toggle. The properties table lists user properties, opens the
 * editor on click, and exposes the new-property row for writers only.
 */

const session: WhoAmI = {
  user_id: userId('0190a000-0000-7000-8000-0000000000aa'),
  username: 'admin',
  role: 'admin',
}

const activity: DocumentActivity = {
  author: { id: userId('0190a000-0000-7000-8000-000000000001'), username: 'ana' },
  author_at: '2026-11-26T09:00:00Z',
  last_editor: { id: userId('0190a000-0000-7000-8000-000000000002'), username: 'bo' },
  last_editor_at: '2026-11-27T10:00:00Z',
  deleted_by: null,
  deleted_at: null,
}

type MetaProps = ComponentProps<typeof PageMeta>

function metaProps(overrides: Partial<MetaProps> = {}): MetaProps {
  return {
    pageActivity: activity,
    pageEditedLabel: '',
    selectedDeletedAt: null,
    session,
    isAdmin: true,
    canWriteReference: () => true,
    selectedId: documentId('0190a000-0000-7000-8000-000000000010'),
    networkOnline: true,
    restoreTrashedPage: vi.fn(),
    pageCanWrite: true,
    activityName: (person: ActivityPerson | null | undefined) =>
      person?.username ?? 'Unknown',
    openUserProfile: vi.fn(),
    ...overrides,
  }
}

describe('PageMeta', () => {
  it('credits the author and last editor', () => {
    render(PageMeta, metaProps())
    expect(screen.getByText(/Created by/)).toBeVisible()
    expect(screen.getByText('ana')).toBeVisible()
    expect(screen.getByText(/Updated by/)).toBeVisible()
    expect(screen.getByText('bo')).toBeVisible()
  })

  it('marks a trashed page read-only and restores it', async () => {
    const restoreTrashedPage = vi.fn().mockResolvedValue(undefined)
    render(
      PageMeta,
      metaProps({
        pageActivity: { ...activity, deleted_by: activity.author },
        selectedDeletedAt: '2026-11-27T11:00:00Z',
        pageCanWrite: false,
        restoreTrashedPage,
      }),
    )

    expect(screen.getByText('In Trash')).toBeVisible()
    expect(screen.getByText('This page is read-only.')).toBeVisible()
    await fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    expect(restoreTrashedPage).toHaveBeenCalledOnce()
  })
})

type PropertyProps = ComponentProps<typeof PageProperties>

function propertyProps(overrides: Partial<PropertyProps> = {}): PropertyProps {
  return {
    properties: [['Status', 'Draft']] as Array<[string, unknown]>,
    pageCanWrite: true,
    propertiesOpen: true,
    editingProperty: null,
    propertyNameDraft: '',
    newPropertyName: '',
    newPropertyType: 'string' as const,
    newPropertyValue: '',
    newPropertyReference: null,
    linkOptions: [],
    propertyUserOptions: [],
    propertyDocumentOptions: [],
    referenceValues: {},
    onOpenDocument: vi.fn(),
    onOpenUser: vi.fn(),
    loadReferenceTarget: vi.fn(),
    toggleProperties: vi.fn(),
    beginPropertyRowEdit: vi.fn(),
    handlePropertyRowFocusOut: vi.fn(),
    finishPropertyEdit: vi.fn(),
    renamePageProperty: vi.fn().mockResolvedValue(undefined),
    changePropertyType: vi.fn().mockResolvedValue(undefined),
    savePageProperties: vi.fn().mockResolvedValue(true),
    confirmRemovePageProperty: vi.fn(),
    startPropertyEdit: vi.fn().mockResolvedValue(undefined),
    addPageProperty: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

describe('PageProperties', () => {
  it('lists user properties and opens the row editor on click', async () => {
    const beginPropertyRowEdit = vi.fn()
    render(PageProperties, propertyProps({ beginPropertyRowEdit }))

    expect(screen.getByRole('table')).toBeVisible()
    expect(screen.getByText('Status')).toBeVisible()
    expect(screen.getByText('Draft')).toBeVisible()

    await fireEvent.click(screen.getByText('Status'))
    expect(beginPropertyRowEdit).toHaveBeenCalledOnce()
  })

  it('keeps the add row for writers and hides it for readers', () => {
    const { unmount } = render(PageProperties, propertyProps())
    expect(screen.getByLabelText('New property name')).toBeVisible()
    unmount()

    render(PageProperties, propertyProps({ pageCanWrite: false }))
    expect(screen.queryByLabelText('New property name')).toBeNull()
  })

  // FR-PROP-013
  it('adds a drafted property on Enter without an add button', async () => {
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    render(PageProperties, propertyProps({ addPageProperty }))

    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull()
    const name = screen.getByLabelText('New property name')
    await fireEvent.input(name, { target: { value: 'Owner' } })
    await fireEvent.keyDown(name, { key: 'Enter' })
    expect(addPageProperty).toHaveBeenCalledOnce()
  })

  // FR-PROP-011
  it('adds the drafted property when focus leaves the new property row', async () => {
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    render(PageProperties, propertyProps({ addPageProperty }))

    const name = screen.getByLabelText('New property name')
    await fireEvent.input(name, { target: { value: 'Owner' } })
    await fireEvent.focusOut(name, { relatedTarget: document.body })

    expect(addPageProperty).toHaveBeenCalledOnce()
  })

  it('does not add an empty draft when focus leaves the new property row', async () => {
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    render(PageProperties, propertyProps({ addPageProperty }))

    const name = screen.getByLabelText('New property name')
    await fireEvent.focusOut(name, { relatedTarget: document.body })

    expect(addPageProperty).not.toHaveBeenCalled()
  })
})
