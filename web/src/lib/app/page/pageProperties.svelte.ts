import { tick } from 'svelte'
import { cacheJson, readJson } from '@/lib/api/offline'
import { errorText, trimPropertyName } from '@/lib/api/wasm'
import { tryDocumentId, tryUserId } from '@/lib/models/ids'
import { linkText, parseLinkValue } from '@/lib/models/page/link'
import {
  INTERNAL_PROPERTY_KEYS,
  isReservedPropertyName,
  parsePropertyValue,
  propertyEntry,
  propertyInputValue,
  propertyRowLabels,
  type PropertyType,
  propertyValueAtPath,
  renamePropertyKey,
} from '@/lib/models/page/properties'
import {
  CIRCULAR_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'
import { createDraft, sameRecord } from '@/lib/utils/draft.svelte'
import { accessState, canReadReference } from '@/lib/app/core/access.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import {
  documentsState,
  documentSummary,
  pageTitle,
  userUsername,
} from '@/lib/app/core/documents.svelte'
import { showError } from '@/lib/app/core/notices.svelte'
import { membersState } from '@/lib/app/workspace/members.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import {
  createOpenPagePropertyById,
  propertyWriteError,
  removeOpenPageProperty,
  renameOpenPagePropertyById,
  savePageProperties,
  savePropertyValue,
} from './pagePropertyStore'

export {
  flushQueuedProperties,
  removeOpenPageProperty,
  savePageProperties,
  savePropertyValue,
  updateDocumentProperties,
} from './pagePropertyStore'

/**
 * A row of the page properties table: on a page read by id (DR-0068 (l)),
 * keyed by the property's id and listed oldest first, an entry with no
 * name showing its id; on any other document, keyed by its name.
 */
export interface PanelProperty {
  key: string
  name: string
  value: unknown
  /**
   * Whether its names entry holds no name (FR-COLLAB-067): the core reads
   * it as named by its id, which the table labels "Unnamed property".
   */
  unnamed: boolean
}

class PagePropertiesState {
  propertyDrafts = createDraft<Record<string, string>>({}, sameRecord)
  editingProperty = $state<string | null>(null)
  propertyNameDraft = $state('')
  propertyRenamePending: string | null = null
  propertyBlurTimer: ReturnType<typeof setTimeout> | null = null
  newPropertyValue = $state('')
  newPropertyReference = $state<unknown>(null)
  newPropertyType = $state<PropertyType>('string')
  propertiesOpen = $state(readJson<boolean>('propertiesOpen', true))
  pageProperties = $derived.by(() => {
    const stored = documentsState.selectedDocument?.properties ?? {}
    const crdt = pageDocumentState.snapshot.properties
    if (crdt && typeof crdt === 'object' && !Array.isArray(crdt)) {
      return {
        ...stored,
        ...(crdt as Record<string, unknown>),
      }
    }
    return stored
  })
  userPageProperties = $derived.by((): PanelProperty[] => {
    if (pageDocumentState.readsById) {
      return (pageDocumentState.snapshot.propertiesById ?? []).map(
        ({ id, name, value }) => ({
          key: id,
          name,
          value,
          unnamed: name === id,
        }),
      )
    }
    return Object.entries(this.pageProperties)
      .filter(([key]) => key !== 'title' && !INTERNAL_PROPERTY_KEYS.has(key))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => ({ key: name, name, value, unnamed: false }))
  })
  propertyDocumentOptions = $derived(
    [...documentsState.documentsById.values()]
      .filter((document) => canReadReference(document.id))
      .sort((left, right) =>
        pageTitle(left.id).localeCompare(pageTitle(right.id)),
      )
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      })),
  )
  propertyUserOptions = $derived(
    membersState.userDirectory.toSorted((left, right) =>
      left.username.localeCompare(right.username),
    ),
  )
}

export const pagePropertiesState = new PagePropertiesState()

/** The row of the table under `key`, if the page shows it. */
function panelProperty(key: string): PanelProperty | undefined {
  return pagePropertiesState.userPageProperties.find(
    (property) => property.key === key,
  )
}

/**
 * The key of the row that shows the property `name` (FR-PROP-094: the
 * oldest carrying it), or `name` itself when none does.
 */
export function pagePropertyKey(name: string): string {
  return (
    pagePropertiesState.userPageProperties.find(
      (property) => property.name === name,
    )?.key ?? name
  )
}

export function toggleProperties(): void {
  pagePropertiesState.propertiesOpen = !pagePropertiesState.propertiesOpen
  cacheJson('propertiesOpen', pagePropertiesState.propertiesOpen)
}

export function beginPropertyRowEdit(event: MouseEvent, name: string): void {
  if (!accessState.pageCanWrite || pagePropertiesState.editingProperty === name)
    return
  const target = event.target as HTMLElement | null
  if (target?.closest('a, button, input, select, textarea')) return
  const focusName = target?.closest('[data-property-name-cell]') !== null
  void startPropertyEdit(name, focusName)
}

export async function startPropertyEdit(
  name: string,
  focusName = false,
): Promise<void> {
  if (!accessState.pageCanWrite) return
  pagePropertiesState.editingProperty = name
  const property = panelProperty(name)
  // An unnamed property's name field starts empty, not at its id.
  pagePropertiesState.propertyNameDraft = property?.unnamed
    ? ''
    : (property?.name ?? name)
  await tick()
  if (focusName) {
    document
      .querySelector<HTMLInputElement>(
        `[data-property-name-input="${CSS.escape(name)}"]`,
      )
      ?.focus()
    return
  }
  const shell = document.querySelector<HTMLElement>(
    `[data-property-editor="${CSS.escape(name)}"]`,
  )
  const target =
    shell?.querySelector<HTMLElement>(
      'input:not([readonly]), select, textarea',
    ) ?? shell?.querySelector<HTMLElement>('button')
  target?.focus()
}

export function finishPropertyEdit(): void {
  if (pagePropertiesState.propertyBlurTimer) {
    clearTimeout(pagePropertiesState.propertyBlurTimer)
    pagePropertiesState.propertyBlurTimer = null
  }
  pagePropertiesState.editingProperty = null
  pagePropertiesState.propertyNameDraft = ''
}

export function handlePropertyRowFocusOut(
  event: FocusEvent,
  name: string,
): void {
  if (pagePropertiesState.editingProperty !== name) return
  if (pagePropertiesState.propertyRenamePending === name) return
  const row = event.currentTarget as HTMLElement
  const related = event.relatedTarget as Node | null
  if (related !== null && row.contains(related)) return
  if (pagePropertiesState.propertyBlurTimer)
    clearTimeout(pagePropertiesState.propertyBlurTimer)
  // Opening a row replaces the focused pencil button with the editor, which
  // fires a focusout before the editor can take focus. Let focus settle
  // before deciding that the row was left, so opening never closes itself.
  pagePropertiesState.propertyBlurTimer = setTimeout(() => {
    pagePropertiesState.propertyBlurTimer = null
    if (pagePropertiesState.editingProperty !== name) return
    if (pagePropertiesState.propertyRenamePending === name) return
    const current = document.querySelector<HTMLElement>(
      `tr[data-property-row="${CSS.escape(name)}"]`,
    )
    const active = document.activeElement
    if (current && active instanceof Node && current.contains(active)) return
    // A modal opened from the row (the delete confirmation) borrows focus
    // and returns it to its opener, which must still be there to take it.
    if (active instanceof Element && active.closest('dialog[open]')) return
    finishPropertyEdit()
  }, 0)
}

export function handlePropertyPointerDown(event: PointerEvent): void {
  if (pagePropertiesState.editingProperty === null) return
  const target = event.target
  if (!(target instanceof Node)) return
  const row = document.querySelector<HTMLElement>('tr.property-editing')
  if (row?.contains(target)) return
  if (target instanceof Element && target.closest('dialog[open]')) return
  const active = document.activeElement
  if (row && active instanceof HTMLElement && row.contains(active)) {
    // Some controls cancel the default focus change on press. Blur the row
    // explicitly so its draft still commits and the row closes.
    active.blur()
    return
  }
  finishPropertyEdit()
}

/**
 * Rename the property the row `key` shows to `rawName`: on a page read by
 * id, only its name, through `renameProperty`, so its value and id stay
 * (FR-PROP-088); elsewhere its value moves to the new name. `keepEditing`
 * keeps the row open; from Enter in the name, focus moves to its value.
 */
export async function renamePageProperty(
  key: string,
  rawName: string,
  keepEditing: boolean,
): Promise<void> {
  if (pagePropertiesState.propertyRenamePending !== null) return
  if (pageDocumentState.readsById) {
    await renamePropertyById(key, rawName, keepEditing)
    return
  }
  const oldName = key
  const nextName = rawName.trim()
  if (nextName === oldName) {
    pagePropertiesState.propertyNameDraft = oldName
    if (!keepEditing && pagePropertiesState.editingProperty === oldName) {
      finishPropertyEdit()
    }
    return
  }
  if (nextName === '') {
    pagePropertiesState.propertyNameDraft = oldName
    showError('Property names cannot be empty.')
    return
  }
  if (isReservedPropertyName(nextName)) {
    pagePropertiesState.propertyNameDraft = oldName
    showError('That property name is reserved.')
    return
  }
  if (nextName in pagePropertiesState.pageProperties) {
    pagePropertiesState.propertyNameDraft = oldName
    showError('That property already exists.')
    return
  }
  const renamed = renamePropertyKey(
    pagePropertiesState.pageProperties,
    oldName,
    nextName,
  )
  if (!renamed) {
    pagePropertiesState.propertyNameDraft = oldName
    return
  }
  pagePropertiesState.propertyRenamePending = oldName
  try {
    if (!(await savePageProperties(renamed, true))) {
      pagePropertiesState.propertyNameDraft = oldName
      return
    }
    const drafts = { ...pagePropertiesState.propertyDrafts.value }
    if (Object.hasOwn(drafts, oldName)) {
      drafts[nextName] = drafts[oldName] ?? ''
      delete drafts[oldName]
      pagePropertiesState.propertyDrafts.value = drafts
    }
    pagePropertiesState.propertyNameDraft = nextName
    if (keepEditing) {
      await startPropertyEdit(nextName)
    } else if (pagePropertiesState.editingProperty === oldName) {
      finishPropertyEdit()
    }
  } catch (error) {
    pagePropertiesState.propertyNameDraft = oldName
    showError(errorText(error))
  } finally {
    pagePropertiesState.propertyRenamePending = null
  }
}

async function renamePropertyById(
  key: string,
  rawName: string,
  keepEditing: boolean,
): Promise<void> {
  const property = panelProperty(key)
  if (!property) return
  const nextName = trimPropertyName(rawName)
  const shown = property.unnamed ? '' : property.name
  const keep = (): void => {
    pagePropertiesState.propertyNameDraft = shown
  }
  // Left as it was: an unnamed property left empty stays unnamed.
  if (nextName === shown || nextName === property.name) {
    keep()
    if (!keepEditing && pagePropertiesState.editingProperty === key) {
      finishPropertyEdit()
    }
    return
  }
  if (nextName === '') {
    keep()
    showError('Property names cannot be empty.')
    return
  }
  if (isReservedPropertyName(nextName)) {
    keep()
    showError('That property name is reserved.')
    return
  }
  // FR-PROP-100: a name another property of the page shows.
  if (
    pagePropertiesState.userPageProperties.some(
      (other) => other.key !== key && other.name === nextName,
    )
  ) {
    keep()
    showError('That property already exists.')
    return
  }
  // Enter in the name leaves focus there; leaving it for another field of
  // the row does not.
  const fromName =
    document.activeElement instanceof HTMLElement &&
    document.activeElement.matches('[data-property-name-input]')
  pagePropertiesState.propertyRenamePending = key
  try {
    if (!renameOpenPagePropertyById(key, nextName)) {
      keep()
      return
    }
    pagePropertiesState.propertyNameDraft = nextName
    if (keepEditing) {
      if (fromName) await startPropertyEdit(key)
    } else if (pagePropertiesState.editingProperty === key) {
      finishPropertyEdit()
    }
  } catch (error) {
    keep()
    showError(propertyWriteError(error))
  } finally {
    pagePropertiesState.propertyRenamePending = null
  }
}

export function propertyPathLabel(
  properties: Record<string, unknown>,
  path: string,
): string {
  return propertyReferenceLabel(propertyValueAtPath(properties, path))
}

function propertyReferenceLabel(
  value: unknown,
  seen: Set<string> = new Set(),
): string {
  const entry = propertyEntry(value)
  if (entry.type === 'reference') {
    const reference = entry.value as {
      $ref?: unknown
      section?: unknown
      property?: unknown
    } | null
    const ref = tryDocumentId(reference?.$ref)
    if (!ref) return ''
    const section =
      typeof reference?.section === 'string' && reference.section !== ''
        ? reference.section
        : null
    const property =
      typeof reference?.property === 'string' && reference.property !== ''
        ? reference.property
        : null
    if (section === null && property === null) return pageTitle(ref)
    const key = referenceValueKey(ref, section, property)
    if (seen.has(key)) return CIRCULAR_REFERENCE
    seen.add(key)
    if (property !== null) {
      const summary = documentSummary(ref)
      return propertyReferenceLabel(
        propertyValueAtPath(summary?.properties ?? {}, property),
        seen,
      )
    }
    return pageTitle(ref)
  }
  if (entry.type === 'user') {
    const user = entry.value as { $user?: unknown } | null
    const mention = tryUserId(user?.$user)
    return mention ? `@${userUsername(mention)}` : ''
  }
  if (entry.type === 'coordinates') {
    const point = entry.value as { lat?: unknown; lng?: unknown } | null
    return typeof point?.lat === 'number' && typeof point?.lng === 'number'
      ? `${point.lat}, ${point.lng}`
      : ''
  }
  if (entry.type === 'url') return linkLabel(entry.value)
  if (entry.type === 'list' && entry.itemType === 'url') {
    const items = Array.isArray(entry.value) ? entry.value : []
    return items
      .map(linkLabel)
      .filter((text) => text !== '')
      .join(', ')
  }
  if (entry.type === 'list' || entry.type === 'dict') {
    return entry.value === undefined ? '' : JSON.stringify(entry.value)
  }
  if (entry.value === undefined || entry.value === null) return ''
  return typeof entry.value === 'string' ? entry.value : String(entry.value)
}

/** A link's text where a reference shows it (FR-PROP-065), or nothing. */
function linkLabel(value: unknown): string {
  const link = parseLinkValue(value)
  return link ? linkText(link) : ''
}

function propertyValueFor(name: string, type: PropertyType): unknown {
  const raw =
    pagePropertiesState.propertyDrafts.value[name] ??
    propertyInputValue(
      panelProperty(name)?.value ?? pagePropertiesState.pageProperties[name],
    )
  if (name === 'title') return raw
  if (type === 'list') {
    return { type, item_type: 'string', value: [] }
  }
  if (type === 'dict') {
    return { type, value: {} }
  }
  if (type === 'reference' || type === 'user') {
    return { type, value: null }
  }
  if (type === 'boolean') return { type, value: false }
  try {
    return { type, value: parsePropertyValue(type, raw) }
  } catch {
    // A value the new type cannot read must not block the type change;
    // start from that type's empty value instead.
    return { type, value: parsePropertyValue(type, '') }
  }
}

export async function changePropertyType(
  name: string,
  type: PropertyType,
): Promise<void> {
  if (name === 'title') return
  try {
    const value = propertyValueFor(name, type)
    if (!(await savePropertyValue(name, value))) return
    const drafts = { ...pagePropertiesState.propertyDrafts.value }
    delete drafts[name]
    pagePropertiesState.propertyDrafts.value = drafts
  } catch (error) {
    showError(errorText(error))
  }
}

export async function addPageProperty(options?: {
  suppressValidationNotice?: boolean
}): Promise<void> {
  const suppressValidationNotice = options?.suppressValidationNotice === true
  if (pageDocumentState.readsById) {
    await addPropertyById(suppressValidationNotice)
    return
  }
  const name = pageDocumentState.newPropertyName.trim()
  if (name === '') return
  if (isReservedPropertyName(name)) {
    if (!suppressValidationNotice) showError('That property name is reserved.')
    return
  }
  if (name in pagePropertiesState.pageProperties) {
    if (!suppressValidationNotice) showError('That property already exists.')
    return
  }
  let value: unknown
  try {
    value =
      name === 'title'
        ? pagePropertiesState.newPropertyValue
        : newPropertyDraftValue()
  } catch (error) {
    if (!suppressValidationNotice) showError(errorText(error))
    return
  }
  try {
    const saved = await savePageProperties({ [name]: value })
    if (!saved) return
    clearNewProperty()
  } catch (error) {
    showError(errorText(error))
  }
}

/** The value the new-property row drafts; throws when it cannot be read. */
function newPropertyDraftValue(): unknown {
  const type = pagePropertiesState.newPropertyType
  if (type === 'list') return { type: 'list', item_type: 'string', value: [] }
  if (type === 'dict') return { type: 'dict', value: {} }
  if (type === 'reference') {
    return {
      type: 'reference',
      value:
        pagePropertiesState.newPropertyReference ??
        (pagePropertiesState.newPropertyValue === ''
          ? null
          : { $ref: pagePropertiesState.newPropertyValue }),
    }
  }
  return {
    type,
    value: parsePropertyValue(type, pagePropertiesState.newPropertyValue),
  }
}

function clearNewProperty(): void {
  pageDocumentState.newPropertyName = ''
  pagePropertiesState.newPropertyValue = ''
  pagePropertiesState.newPropertyReference = null
  pagePropertiesState.newPropertyType = 'string'
}

/**
 * DR-0068 (l): create the drafted property through `createProperty`, in
 * one update under the id the page and the trimmed name derive
 * (FR-COLLAB-066, FR-COLLAB-072); a name the page shows is refused
 * (FR-PROP-100).
 */
async function addPropertyById(
  suppressValidationNotice = false,
): Promise<void> {
  const name = trimPropertyName(pageDocumentState.newPropertyName)
  if (name === '') return
  if (isReservedPropertyName(name)) {
    if (!suppressValidationNotice) showError('That property name is reserved.')
    return
  }
  if (
    pagePropertiesState.userPageProperties.some(
      (property) => property.name === name,
    )
  ) {
    if (!suppressValidationNotice) showError('That property already exists.')
    return
  }
  let value: unknown
  try {
    value = newPropertyDraftValue()
  } catch (error) {
    if (!suppressValidationNotice) showError(propertyWriteError(error))
    return
  }
  try {
    if (!createOpenPagePropertyById(name, value)) return
  } catch (error) {
    showError(propertyWriteError(error))
    return
  }
  clearNewProperty()
}

/**
 * Ask, then remove the property the row `key` shows: on a page read by
 * id, through `removePropertyById`, which leaves a tombstone, so a later
 * create of its name makes a new property (FR-PROP-098).
 */
export function confirmRemovePageProperty(key: string): void {
  const label =
    propertyRowLabels(pagePropertiesState.userPageProperties).get(key) ?? key
  requestConfirm({
    title: `Delete property "${label}"?`,
    message: 'The property and its value will be removed from this page.',
    confirmLabel: 'Delete property',
    action: async () => {
      const drafts = { ...pagePropertiesState.propertyDrafts.value }
      delete drafts[key]
      pagePropertiesState.propertyDrafts.value = drafts
      try {
        await removeOpenPageProperty(key)
      } catch (error) {
        showError(errorText(error))
      }
      if (pagePropertiesState.editingProperty === key) finishPropertyEdit()
      // The row that opened the dialog is gone, so once the dialog has
      // closed focus continues at the add row instead of the page.
      setTimeout(() => {
        document.querySelector<HTMLElement>('.new-property-row input')?.focus()
      }, 0)
    },
  })
}
