import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import PageMeta from './PageMeta.svelte'
import PageProperties from '@/lib/components/properties/PageProperties.svelte'
import PagePropertiesHarness from '@/test/PagePropertiesHarness.svelte'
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
  groups: ['admin'],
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

  // FR-SECTION-148
  it('renders page actions after the updated line and invokes each handler', async () => {
    const onsharepage = vi.fn()
    const onopenautomations = vi.fn()
    const oncopypagelink = vi.fn()
    const onopenofflinemenu = vi.fn()
    const ontrashpage = vi.fn()
    render(
      PageMeta,
      metaProps({
        canSharePage: true,
        selectedOffline: true,
        selectedOfflineLabel: 'Saved offline',
        selectedOfflineStatus: 'cached',
        offlineMenuOpen: false,
        onsharepage,
        onopenautomations,
        oncopypagelink,
        onopenofflinemenu,
        ontrashpage,
      }),
    )

    const updated = screen.getByText(/Updated by/)
    const actions = screen.getByRole('group', { name: 'Page actions' })
    expect(
      updated.compareDocumentPosition(actions) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    // FR-SECTION-149: Copy link appears first in the page action icon row.
    const actionButtons = within(actions).getAllByRole('button')
    expect(actionButtons[0]).toHaveAccessibleName('Copy link to page')

    await fireEvent.click(screen.getByRole('button', { name: 'Share page' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Automations' }))
    await fireEvent.click(
      screen.getByRole('button', { name: 'Copy link to page' }),
    )
    const offlineButton = screen.getByRole('button', { name: 'Saved offline' })
    expect(offlineButton).toHaveAttribute('aria-haspopup', 'menu')
    expect(offlineButton).toHaveAttribute('aria-expanded', 'false')
    await fireEvent.click(offlineButton)
    await fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }))

    expect(onsharepage).toHaveBeenCalledOnce()
    expect(onopenautomations).toHaveBeenCalledOnce()
    expect(oncopypagelink).toHaveBeenCalledOnce()
    expect(onopenofflinemenu).toHaveBeenCalledOnce()
    expect(ontrashpage).toHaveBeenCalledOnce()
  })

  // FR-SECTION-148
  it('omits destructive page actions without write access and hides automations/offline on trashed pages', () => {
    const { unmount } = render(
      PageMeta,
      metaProps({
        pageCanWrite: false,
        onsharepage: vi.fn(),
        onopenautomations: vi.fn(),
        oncopypagelink: vi.fn(),
        onopenofflinemenu: vi.fn(),
        ontrashpage: vi.fn(),
      }),
    )
    expect(screen.queryByRole('button', { name: 'Move to trash' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Share page' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Automations' })).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Copy link to page' }),
    ).toBeVisible()
    unmount()

    render(
      PageMeta,
      metaProps({
        selectedDeletedAt: '2026-11-27T11:00:00Z',
        pageCanWrite: false,
        onopenautomations: vi.fn(),
        oncopypagelink: vi.fn(),
        onopenofflinemenu: vi.fn(),
        ontrashpage: vi.fn(),
      }),
    )
    expect(screen.queryByRole('button', { name: 'Automations' })).toBeNull()
    expect(
      screen.queryByRole('button', {
        name: 'Will be available offline after it loads',
      }),
    ).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Copy link to page' }),
    ).toBeVisible()
  })

  // FR-AUTO-288
  it('shows a failed-run error indicator on the Automations action when any page automation errored', () => {
    const { container, rerender } = render(
      PageMeta,
      metaProps({
        automationsErrored: false,
        onopenautomations: vi.fn(),
      }),
    )

    const okBtn = screen.getByRole('button', { name: 'Automations' })
    expect(okBtn).not.toHaveClass('has-error')
    expect(container.querySelector('.page-action-error-dot')).toBeNull()

    rerender(
      metaProps({
        automationsErrored: true,
        onopenautomations: vi.fn(),
      }),
    )

    const errBtn = screen.getByRole('button', {
      name: 'Automations — last run failed',
    })
    expect(errBtn).toHaveClass('has-error')
    expect(errBtn).toHaveAttribute('title', 'Automations — last run failed')
    expect(container.querySelector('.page-action-error-dot')).not.toBeNull()
  })
})

type PropertyProps = ComponentProps<typeof PageProperties>

function propertyProps(overrides: Partial<PropertyProps> = {}): PropertyProps {
  return {
    properties: [{ key: 'Status', name: 'Status', value: 'Draft' }],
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
    savePropertyValue: vi.fn().mockResolvedValue(true),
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

  // FR-PROP-104: an Enter that confirms an input method's composition
  // (isComposing, or Safari's key code 229 after it ended) adds, saves,
  // and renames nothing; the next Enter does.
  it('leaves an Enter that confirms a composition to the input method', async () => {
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    const renamePageProperty = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(
      PageProperties,
      propertyProps({ addPageProperty, renamePageProperty }),
    )

    const name = screen.getByLabelText('New property name')
    await fireEvent.input(name, { target: { value: '状態' } })
    await fireEvent.keyDown(name, { key: 'Enter', isComposing: true })
    await fireEvent.keyDown(name, { key: 'Enter', keyCode: 229 })
    const value = screen.getByLabelText('New property value')
    await fireEvent.keyDown(value, { key: 'Enter', isComposing: true })
    expect(addPageProperty).not.toHaveBeenCalled()
    await fireEvent.keyDown(value, { key: 'Enter' })
    expect(addPageProperty).toHaveBeenCalledOnce()

    await rerender(
      propertyProps({
        addPageProperty,
        renamePageProperty,
        editingProperty: 'Status',
        propertyNameDraft: 'Status',
        newPropertyType: 'boolean',
      }),
    )
    const checkbox = screen.getByRole('checkbox', { name: 'New property value' })
    await fireEvent.keyDown(checkbox, { key: 'Enter', keyCode: 229 })
    expect(addPageProperty).toHaveBeenCalledOnce()
    const rename = screen.getByLabelText('Property name Status')
    await fireEvent.keyDown(rename, { key: 'Enter', isComposing: true })
    await fireEvent.keyDown(rename, { key: 'Enter', keyCode: 229 })
    expect(renamePageProperty).not.toHaveBeenCalled()
    await fireEvent.keyDown(rename, { key: 'Enter' })
    expect(renamePageProperty).toHaveBeenCalledWith('Status', 'Status', true)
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

  // FR-PROP-032, FR-PROP-057
  it('describes the colour button with the reason a drafted colour is refused', async () => {
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    render(
      PageProperties,
      propertyProps({
        newPropertyType: 'color',
        newPropertyValue: 'nope',
        addPageProperty,
      }),
    )

    const name = screen.getByLabelText('New property name')
    await fireEvent.input(name, { target: { value: 'Accent' } })
    await fireEvent.keyDown(name, { key: 'Enter' })

    expect(
      screen.getByRole('button', { name: 'New property value: nope' }),
    ).toHaveAttribute('aria-describedby', 'new-property-problem')
    expect(document.getElementById('new-property-problem')).toHaveTextContent(
      'Enter a color as #rrggbb',
    )
  })

  it('does not add an empty draft when focus leaves the new property row', async () => {
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    render(PageProperties, propertyProps({ addPageProperty }))

    const name = screen.getByLabelText('New property name')
    await fireEvent.focusOut(name, { relatedTarget: document.body })

    expect(addPageProperty).not.toHaveBeenCalled()
  })
})

describe('PageProperties keyboard and errors', () => {
  // FR-PROP-014
  it('does not add the draft while focus only moves inside the row', async () => {
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    render(PageProperties, propertyProps({ addPageProperty }))

    const name = screen.getByLabelText('New property name')
    await fireEvent.input(name, { target: { value: 'Related' } })
    // A control removed from the row loses focus to nowhere before the next
    // control takes it.
    await fireEvent.focusOut(name, { relatedTarget: null })
    screen.getByLabelText('New property value').focus()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(addPageProperty).not.toHaveBeenCalled()
  })

  // FR-PROP-014
  it('keeps the draft while its reference is being chosen', async () => {
    const user = userEvent.setup()
    const onadd = vi.fn()
    render(PagePropertiesHarness, { onadd })

    await user.type(screen.getByLabelText('New property name'), 'Related')
    await user.selectOptions(
      screen.getByLabelText('New property type'),
      'reference',
    )
    await user.click(screen.getByRole('button', { name: 'Reference target' }))
    await user.type(await screen.findByLabelText('Search documents'), 'Road')
    await user.click(screen.getByRole('button', { name: 'Roadmap' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onadd).not.toHaveBeenCalled()

    await user.click(await screen.findByRole('button', { name: /Roadmap/ }))
    await user.click(document.body)
    await waitFor(() =>
      expect(onadd).toHaveBeenCalledWith('Related', {
        type: 'reference',
        value: { $ref: 'doc-1' },
      }),
    )
  })

  // FR-PROP-011
  it('adds the draft when focus is lost to the page', async () => {
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    render(PageProperties, propertyProps({ addPageProperty }))

    const name = screen.getByLabelText('New property name')
    await fireEvent.input(name, { target: { value: 'Owner' } })
    await fireEvent.focusOut(name, { relatedTarget: null })

    await waitFor(() => expect(addPageProperty).toHaveBeenCalledOnce())
  })

  // FR-PROP-028
  it('returns to the name field after Enter adds a property', async () => {
    const user = userEvent.setup()
    const onadd = vi.fn()
    render(PagePropertiesHarness, { onadd })

    await user.type(screen.getByLabelText('New property name'), 'Count')
    await user.type(screen.getByLabelText('New property value'), 'three{Enter}')

    await waitFor(() => expect(onadd).toHaveBeenCalledOnce())
    await waitFor(() =>
      expect(screen.getByLabelText('New property name')).toHaveFocus(),
    )
  })

  // FR-PROP-029
  it('adds a boolean property on Enter from its checkbox', async () => {
    const user = userEvent.setup()
    const onadd = vi.fn()
    render(PagePropertiesHarness, { onadd })

    await user.type(screen.getByLabelText('New property name'), 'Done')
    await user.selectOptions(
      screen.getByLabelText('New property type'),
      'boolean',
    )
    await user.click(screen.getByLabelText('New property value'))
    await user.keyboard('{Enter}')

    await waitFor(() =>
      expect(onadd).toHaveBeenCalledWith('Done', {
        type: 'boolean',
        value: true,
      }),
    )
  })

  // FR-PROP-032, FR-PROP-107
  it('shows a draft problem on the field at fault and suppresses duplicate toast', async () => {
    const user = userEvent.setup()
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    render(PageProperties, propertyProps({ addPageProperty }))

    const name = screen.getByLabelText('New property name')
    await user.type(name, 'Status{Enter}')

    expect(name).toHaveAttribute('aria-invalid', 'true')
    expect(name).toHaveAccessibleDescription('That property already exists.')
    // The page still validates the draft itself, with duplicate toast suppressed.
    expect(addPageProperty).toHaveBeenCalledExactlyOnceWith({
      suppressValidationNotice: true,
    })

    await user.type(name, '2')
    expect(name).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText('That property already exists.')).toBeNull()
  })

  // FR-PROP-107
  it('shows an explicit Add button for new list and dict properties and type-specific placeholders', async () => {
    const user = userEvent.setup()
    const addPageProperty = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(
      PageProperties,
      propertyProps({
        newPropertyType: 'url',
        addPageProperty,
      }),
    )

    expect(screen.getByLabelText('New property value')).toHaveAttribute(
      'placeholder',
      'https://…',
    )

    await rerender(
      propertyProps({
        newPropertyType: 'coordinates',
        addPageProperty,
      }),
    )
    expect(screen.getByLabelText('New property value')).toHaveAttribute(
      'placeholder',
      'lat, lng',
    )

    await rerender(
      propertyProps({
        newPropertyType: 'list',
        newPropertyName: '',
        addPageProperty,
      }),
    )
    const addButton = screen.getByRole('button', { name: 'Add' })
    expect(addButton).toBeVisible()
    // Clicking Add with an empty name focuses the name field instead of doing nothing.
    await user.click(addButton)
    expect(screen.getByLabelText('New property name')).toHaveFocus()
    expect(addPageProperty).not.toHaveBeenCalled()

    await rerender(
      propertyProps({
        newPropertyType: 'dict',
        newPropertyName: 'Meta',
        addPageProperty,
      }),
    )
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(addPageProperty).toHaveBeenCalledOnce()
  })

  // FR-PROP-032
  it('marks an invalid drafted value', async () => {
    const user = userEvent.setup()
    render(PagePropertiesHarness, {})

    await user.type(screen.getByLabelText('New property name'), 'Count')
    await user.selectOptions(
      screen.getByLabelText('New property type'),
      'integer',
    )
    const value = screen.getByLabelText('New property value')
    await user.type(value, 'abc{Enter}')

    expect(value).toHaveAttribute('aria-invalid', 'true')
    expect(value).toHaveAccessibleDescription('Enter a number')
    expect(screen.getByLabelText('New property name')).toHaveValue('Count')
  })

  // FR-PROP-016
  it('keeps the property name when Escape cancels a rename', async () => {
    const renamePageProperty = vi.fn().mockResolvedValue(undefined)
    const finishPropertyEdit = vi.fn()
    render(
      PageProperties,
      propertyProps({
        editingProperty: 'Status',
        propertyNameDraft: 'Status',
        renamePageProperty,
        finishPropertyEdit,
      }),
    )

    const name = screen.getByLabelText('Property name Status')
    await fireEvent.input(name, { target: { value: 'Total' } })
    await fireEvent.keyDown(name, { key: 'Escape' })
    expect(finishPropertyEdit).toHaveBeenCalled()
    // Closing the row removes the field, which loses focus as it goes.
    await fireEvent.focusOut(name, { relatedTarget: null })

    expect(renamePageProperty).toHaveBeenCalledWith('Status', 'Status', false)
  })

  // FR-PROP-015, FR-PROP-020
  it('closes an edited value on Escape without saving and focuses its edit button', async () => {
    const user = userEvent.setup()
    render(PagePropertiesHarness, {
      initial: { Status: { type: 'string', value: 'draft' } },
    })

    await user.click(screen.getByRole('button', { name: 'Edit Status' }))
    const value = await screen.findByRole('textbox', { name: 'Property value' })
    await user.click(value)
    await user.keyboard('ed{Escape}')

    const edit = await screen.findByRole('button', { name: 'Edit Status' })
    await waitFor(() => expect(edit).toHaveFocus())
    expect(screen.getByText('draft')).toBeVisible()
  })

  // FR-PROP-020
  it('saves an edited value on Enter and focuses its edit button', async () => {
    const user = userEvent.setup()
    render(PagePropertiesHarness, {
      initial: { Status: { type: 'string', value: 'draft' } },
    })

    await user.click(screen.getByRole('button', { name: 'Edit Status' }))
    const value = await screen.findByRole('textbox', { name: 'Property value' })
    await user.click(value)
    await user.keyboard('ed{Enter}')

    const edit = await screen.findByRole('button', { name: 'Edit Status' })
    await waitFor(() => expect(edit).toHaveFocus())
    expect(screen.getByText('drafted')).toBeVisible()
  })

  // FR-PROP-017
  it('keeps the row open on a value that cannot be saved without trapping focus', async () => {
    const user = userEvent.setup()
    render(PagePropertiesHarness, {
      initial: { Count: { type: 'integer', value: 42 } },
    })

    await user.click(screen.getByRole('button', { name: 'Edit Count' }))
    const value = await screen.findByRole('textbox', { name: 'Property value' })
    await user.clear(value)
    await user.type(value, 'abc')
    await user.click(document.body)

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a number'),
    )
    expect(value).toBeInTheDocument()
    expect(value).toHaveValue('abc')
    expect(value).toHaveAttribute('aria-invalid', 'true')
    expect(value).not.toHaveFocus()
  })

  // FR-PROP-103: a property with no name is labelled "Unnamed property",
  // never by its id, on the row and in the names of its controls.
  it('labels a property with no name without its id', async () => {
    const id = '3bc97b97-d2d8-5c47-b0c6-48f98cb33459'
    const unnamed = [{ key: id, name: id, value: 'x', unnamed: true }]
    const { rerender } = render(
      PageProperties,
      propertyProps({ properties: unnamed }),
    )

    expect(screen.getByText('Unnamed property')).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Edit Unnamed property' }),
    ).toBeVisible()
    expect(screen.queryByText(id)).toBeNull()

    await rerender(
      propertyProps({ properties: unnamed, editingProperty: id }),
    )
    expect(screen.getByLabelText('Property name Unnamed property')).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Delete property Unnamed property' }),
    ).toBeVisible()
    expect(document.body.innerHTML).not.toContain(`Edit ${id}`)
  })

  // FR-PROP-103: two properties with no name are told apart, in the
  // table's order: "Unnamed property", then "Unnamed property 2".
  it('numbers the properties with no name so their controls differ', () => {
    const first = '3bc97b97-d2d8-5c47-b0c6-48f98cb33459'
    const second = '0190a000-0000-7000-8000-0000000000aa'
    render(
      PageProperties,
      propertyProps({
        properties: [
          { key: first, name: first, value: 'x', unnamed: true },
          { key: 'Status', name: 'Status', value: 'Draft' },
          { key: second, name: second, value: 'y', unnamed: true },
        ],
      }),
    )

    const edits = screen
      .getAllByRole('button', { name: /^Edit / })
      .map((button) => button.getAttribute('aria-label'))
    expect(edits).toEqual([
      'Edit Unnamed property',
      'Edit Status',
      'Edit Unnamed property 2',
    ])
    expect(new Set(edits).size).toBe(edits.length)
    expect(screen.getByText('Unnamed property 2')).toBeVisible()
  })

  // FR-PROP-018
  it('exposes the full property name as a tooltip', () => {
    const long = 'x'.repeat(120)
    render(
      PageProperties,
      propertyProps({ properties: [{ key: long, name: long, value: 'v' }] }),
    )

    expect(screen.getByText(long)).toHaveAttribute('title', long)
  })
})
