import { tick } from 'svelte'
import { cacheJson, readJson } from '@/lib/api/offline'
import { errorText, trimPropertyName } from '@/lib/api/wasm'
import { tryDocumentId, tryUserId } from '@/lib/models/ids'
import { linkText, parseLinkValue } from '@/lib/models/page/link'
import {
  DEFAULT_DOCUMENT_WIDTH,
  DOCUMENT_WIDTH_PROPERTY,
  DOCUMENT_WIDTH_VALUES,
  documentWidthFromProperties,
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
import type {
  ActivityPerson,
  EffectivePropertySchemaEntry,
} from '@/lib/models/types'
import {
  CIRCULAR_REFERENCE,
  referenceValueKey,
} from '@/lib/models/page/references'
import { activityName } from '@/lib/models/workspace/users'
import { glueLeadingIcon } from '@/lib/table/tableCells'
import { createDraft, sameRecord } from '@/lib/utils/draft.svelte'
import { formatTime } from '@/lib/utils/format'
import { accessState, canReadReference } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import {
  documentsState,
  documentSummary,
  pageTitle,
  userUsername,
} from '@/lib/app/core/documents.svelte'
import { showError } from '@/lib/app/core/notices.svelte'
import { offlinePolicyFor } from '@/lib/app/core/offline.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { membersState } from '@/lib/app/workspace/members.svelte'
import { customSchemaByNameForFolder } from '@/lib/app/workspace/propertySchemas.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import {
  createOpenPagePropertyById,
  OFFLINE_POLICY_VALUES,
  PROJECTED_CREATED_AT_KEY,
  PROJECTED_CREATED_BY_KEY,
  PROJECTED_OFFLINE_POLICY_KEY,
  PROJECTED_UPDATED_AT_KEY,
  PROJECTED_UPDATED_BY_KEY,
  propertyWriteError,
  removeOpenPageProperty,
  renameOpenPagePropertyById,
  savePageProperties,
  savePropertyValue,
} from './pagePropertyStore'

export {
  OFFLINE_POLICY_VALUES,
  PROJECTED_CREATED_AT_KEY,
  PROJECTED_CREATED_BY_KEY,
  PROJECTED_OFFLINE_POLICY_KEY,
  PROJECTED_UPDATED_AT_KEY,
  PROJECTED_UPDATED_BY_KEY,
  removeOpenPageProperty,
  savePageProperties,
  savePropertyValue,
  setPageWidth,
  updateDocumentProperties,
} from './pagePropertyStore'

export interface PanelProperty {
  key: string
  name: string
  displayName?: string
  value: unknown

  unnamed: boolean
  projected?: boolean
  locked?: boolean
  lockTitle?: string
  typeLabel?: string
  enumOptions?: readonly string[]
  editable?: boolean
}

function projectedActivityUserValue(
  person: ActivityPerson | null | undefined,
): unknown {
  if (!person) return { type: 'user', value: null }
  if (person.id === '*') return { type: 'string', value: 'Guest' }
  const id = tryUserId(person.id)
  if (
    id &&
    (person.username?.trim() ||
      membersState.userDirectory.some((entry) => entry.id === id))
  ) {
    return { type: 'user', value: { $user: id } }
  }
  return {
    type: 'string',
    value: activityName(person, membersState.userDirectory),
  }
}

const WIDTH_SCHEMA_ENTRY: EffectivePropertySchemaEntry = {
  name: DOCUMENT_WIDTH_PROPERTY,
  type: 'enum',
  options: [...DOCUMENT_WIDTH_VALUES],
  default_value: { type: 'enum', value: DEFAULT_DOCUMENT_WIDTH },
  source_folder_key: 'system',
  inherited: true,
  structural: true,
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
  displayDocumentOptions = $derived(
    this.propertyDocumentOptions.map((entry) => ({
      ...entry,
      title: glueLeadingIcon(entry.title),
    })),
  )
  propertyUserOptions = $derived(
    membersState.userDirectory.toSorted((left, right) =>
      left.username.localeCompare(right.username),
    ),
  )
  documentWidth = $derived(
    documentWidthFromProperties(documentsState.selectedDocument?.properties),
  )
  panelPageProperties = $derived.by((): PanelProperty[] => {
    const selectedId = routingState.selectedId
    const selected = documentsState.selectedDocument
    const activity = documentsState.pageActivity
    const createdAt = activity?.author_at ?? selected?.created_at ?? null
    const updatedAt = activity?.last_editor_at ?? selected?.updated_at ?? null
    const rows: PanelProperty[] = [
      {
        key: DOCUMENT_WIDTH_PROPERTY,
        name: DOCUMENT_WIDTH_PROPERTY,
        displayName: 'Width',
        value: { type: 'enum', value: this.documentWidth },
        unnamed: false,
      },
    ]
    if (selectedId && !documentsState.selectedDeletedAt) {
      rows.push({
        key: PROJECTED_OFFLINE_POLICY_KEY,
        name: 'offline_policy',
        displayName: 'Offline policy',
        value: { type: 'enum', value: offlinePolicyFor(selectedId) },
        unnamed: false,
        projected: true,
        locked: true,
        lockTitle: 'Per-user device preference',
        typeLabel: 'Enum<String>',
        enumOptions: OFFLINE_POLICY_VALUES,
        editable: authState.session !== null,
      })
    }
    rows.push(
      {
        key: PROJECTED_CREATED_BY_KEY,
        name: 'created_by',
        displayName: 'Created by',
        value: projectedActivityUserValue(activity?.author),
        unnamed: false,
        projected: true,
        locked: true,
        lockTitle: 'Document metadata (read-only)',
        typeLabel: 'User',
        editable: false,
      },
      {
        key: PROJECTED_CREATED_AT_KEY,
        name: 'created_at',
        displayName: 'Created at',
        value: {
          type: 'date',
          value: createdAt ? formatTime(createdAt) : '',
        },
        unnamed: false,
        projected: true,
        locked: true,
        lockTitle: 'Document metadata (read-only)',
        typeLabel: 'Timestamp',
        editable: false,
      },
      {
        key: PROJECTED_UPDATED_BY_KEY,
        name: 'updated_by',
        displayName: 'Updated by',
        value: projectedActivityUserValue(activity?.last_editor),
        unnamed: false,
        projected: true,
        locked: true,
        lockTitle: 'Document metadata (read-only)',
        typeLabel: 'User',
        editable: false,
      },
      {
        key: PROJECTED_UPDATED_AT_KEY,
        name: 'updated_at',
        displayName: 'Updated at',
        value: {
          type: 'date',
          value: updatedAt ? formatTime(updatedAt) : '',
        },
        unnamed: false,
        projected: true,
        locked: true,
        lockTitle: 'Document metadata (read-only)',
        typeLabel: 'Timestamp',
        editable: false,
      },
    )
    return [...rows, ...this.userPageProperties]
  })
  pageSchemaByName = $derived.by(() => {
    const selected = documentsState.selectedDocument
    const props = selected?.properties
    if (props?.content_type !== 'page') {
      return customSchemaByNameForFolder(null)
    }
    if (typeof props.parent === 'string' && props.parent.trim() !== '') {
      return customSchemaByNameForFolder(null)
    }
    const folder = typeof props.folder === 'string' ? props.folder.trim() : ''
    return customSchemaByNameForFolder(folder === '' ? null : folder)
  })
  panelSchemaByName = $derived.by(() => {
    const map = new Map(this.pageSchemaByName)
    map.set(DOCUMENT_WIDTH_PROPERTY, WIDTH_SCHEMA_ENTRY)
    return map
  })
}

export const pagePropertiesState = new PagePropertiesState()

function panelProperty(key: string): PanelProperty | undefined {
  return pagePropertiesState.panelPageProperties.find(
    (property) => property.key === key,
  )
}

function enforcedSchemaForKey(key: string) {
  const property = panelProperty(key)
  if (property?.projected) return undefined
  const name = property?.name ?? key
  return pagePropertiesState.panelSchemaByName.get(name)
}

function isLockedPanelProperty(key: string): boolean {
  const property = panelProperty(key)
  return property?.locked === true || enforcedSchemaForKey(key) !== undefined
}

function canEditPanelProperty(key: string): boolean {
  const property = panelProperty(key)
  if (property?.editable !== undefined) return property.editable
  return accessState.pageCanWrite
}

function lockedPropertyReason(key: string, verb: string): string | null {
  const property = panelProperty(key)
  if (property?.projected) {
    return `Property "${property.name}" is a projected property and ${verb}.`
  }
  const enforced = enforcedSchemaForKey(key)
  if (!enforced) return null
  return enforced.structural
    ? `Property "${enforced.name}" is a structural property and ${verb}.`
    : `Property "${enforced.name}" is enforced by the directory schema and ${verb}.`
}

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
  if (!canEditPanelProperty(name) || pagePropertiesState.editingProperty === name)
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
  if (!canEditPanelProperty(name)) return
  pagePropertiesState.editingProperty = name
  const property = panelProperty(name)
  pagePropertiesState.propertyNameDraft = property?.unnamed
    ? ''
    : (property?.name ?? name)
  await tick()
  if (focusName && !isLockedPanelProperty(name)) {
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
  pagePropertiesState.propertyBlurTimer = setTimeout(() => {
    pagePropertiesState.propertyBlurTimer = null
    if (pagePropertiesState.editingProperty !== name) return
    if (pagePropertiesState.propertyRenamePending === name) return
    const current = document.querySelector<HTMLElement>(
      `tr[data-property-row="${CSS.escape(name)}"]`,
    )
    const active = document.activeElement
    if (current && active instanceof Node && current.contains(active)) return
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
    active.blur()
    return
  }
  finishPropertyEdit()
}

export async function renamePageProperty(
  key: string,
  rawName: string,
  keepEditing: boolean,
): Promise<void> {
  if (pagePropertiesState.propertyRenamePending !== null) return
  const lockReason = lockedPropertyReason(key, 'cannot be renamed')
  if (lockReason) {
    pagePropertiesState.propertyNameDraft = panelProperty(key)?.name ?? key
    showError(lockReason)
    return
  }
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
  if (
    pagePropertiesState.userPageProperties.some(
      (other) => other.key !== key && other.name === nextName,
    )
  ) {
    keep()
    showError('That property already exists.')
    return
  }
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
    return { type, value: parsePropertyValue(type, '') }
  }
}

export async function changePropertyType(
  name: string,
  type: PropertyType,
): Promise<void> {
  if (name === 'title') return
  const lockReason = lockedPropertyReason(name, 'its type cannot be changed')
  if (lockReason) {
    showError(lockReason)
    return
  }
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
  if (pagePropertiesState.pageSchemaByName.has(name)) {
    if (!suppressValidationNotice) {
      showError(
        `Property "${name}" is enforced by the directory schema and already exists.`,
      )
    }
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

async function addPropertyById(
  suppressValidationNotice = false,
): Promise<void> {
  const name = trimPropertyName(pageDocumentState.newPropertyName)
  if (name === '') return
  if (isReservedPropertyName(name)) {
    if (!suppressValidationNotice) showError('That property name is reserved.')
    return
  }
  if (pagePropertiesState.pageSchemaByName.has(name)) {
    if (!suppressValidationNotice) {
      showError(
        `Property "${name}" is enforced by the directory schema and already exists.`,
      )
    }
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

export function confirmRemovePageProperty(key: string): void {
  const lockReason = lockedPropertyReason(key, 'cannot be deleted')
  if (lockReason) {
    showError(lockReason)
    return
  }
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
      setTimeout(() => {
        document.querySelector<HTMLElement>('.new-property-row input')?.focus()
      }, 0)
    },
  })
}
