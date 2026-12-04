import { richTextToPlainText } from '@/lib/editor/richText'
import {
  type AutomationHandle,
  type PageVariable,
  type Slot,
  type ValuePlace,
  type ValueType,
  identifierFor,
  storedValueType,
  variableDescription,
  variableKey,
} from '@/lib/models/automations'
import { isEntryBlock } from '@/lib/models/blockFields'
import { type ChecklistItemState, checklistEntryPage } from '@/lib/models/checklist'
import { type DocumentId, isDocumentId } from '@/lib/models/ids'
import {
  INTERNAL_PROPERTY_KEYS,
  propertyEntry,
  propertyInputValue,
  tableColumnType,
} from '@/lib/models/properties'
import type { CoreBlock, PageSectionEntry, TableColumnConfig, TableSectionConfig } from '@/lib/models/types'
import { tableCellConfig } from '@/lib/table/tableCells'
import { blockChecklistForSection } from './blockChecklists.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from './routing.svelte'
import { tableDataState } from './tableData.svelte'
import { isLocalTableRow, tableRowLabel } from './tableCells.svelte'

/**
 * The variables of the open page an automation may use (FR-AUTO-040,
 * FR-AUTO-076): its properties, every row and cell of its tables, every
 * entry of its checklists and each entry's fields, and every value inside
 * a dictionary, at any depth; each with where its values are stored and
 * their types. A row is an object with a field a column; an entry an
 * object with `checked` and `label`. What holds more lies above what it
 * holds, so the picker's tree expands it (FR-AUTO-080); a single value
 * says what it holds now (FR-AUTO-093). Cells are properties of their
 * row's documents today (DR-0060 stage 3 moves them into the page); an
 * entry of a checklist of the page is fields of its block, or, when it
 * points at a page, that page's properties (DR-0066). A view only points
 * at a block of another page and is never a variable (FR-AUTO-090).
 */
export function pageVariables(): PageVariable[] {
  return [...propertyVariables(), ...blockVariables()].map(({ handle, ...placed }) => ({
    key: variableKey(handle),
    label: handle.source?.label ?? '',
    description: variableDescription(handle),
    ...placed,
    handle,
  }))
}

const NO_BLOCKS: readonly CoreBlock[] = Object.freeze([])

/** A checklist or a table of the open page, to draw as a view's preview does. */
export interface PageBlock {
  pageId: DocumentId
  block: PageSectionEntry
  /** What lies inside it as the page holds it now: a checklist's entries (DR-0060). */
  inside: readonly CoreBlock[]
  /** A row's values as the page holds them now, as "Now" reads them (FR-AUTO-093). */
  values: (id: DocumentId) => Record<string, unknown> | undefined
}

/** A row's values as the open page holds them; none for one it does not. */
function heldRowValues(id: DocumentId): Record<string, unknown> | undefined {
  return tableDataState.tableDocValues[id]
}

/**
 * FR-AUTO-098: the checklist or table `blockId` of the open page, the page
 * an automation belongs to, for the picker to draw the block a value lies
 * in; none when the page holds no such block.
 */
export function pageBlock(blockId: string): PageBlock | null {
  const pageId = routingState.selectedId
  const block = pageSectionsState.pageSections.find((section) => section.id === blockId)
  if (!pageId || !block || (block.type !== 'checklist' && block.type !== 'table')) return null
  return {
    pageId,
    block,
    inside: pageDocumentState.snapshot.inside?.[blockId] ?? NO_BLOCKS,
    values: heldRowValues,
  }
}

/** A variable with where a picker finds it (FR-AUTO-051). */
interface Placed {
  handle: AutomationHandle
  path: string[]
  name: string
  preview?: string
  hints?: string[]
  value?: string
  place?: ValuePlace
  drawn?: { value: unknown; key?: string }
}

/**
 * What a row or an entry holds can be long, and is no name: it is shown
 * only as a short look while picking, never kept (FR-AUTO-054).
 */
function short(text: string, limit = 40): string {
  const chars = [...text]
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('').trimEnd()}…` : text
}

/**
 * What a single value holds now, as a short look (FR-AUTO-093); none for a
 * dictionary, which holds values of its own.
 */
function look(stored: unknown): string | undefined {
  return dictEntries(stored) ? undefined : short(propertyInputValue(stored))
}

function itemType(stored: unknown, type: ValueType): ValueType | undefined {
  return type === 'list' ? propertyEntry(stored).itemType : undefined
}

function slot(
  document: string | null,
  name: string,
  type: ValueType,
  stored?: unknown,
  keys: readonly string[] = [],
): Slot {
  const item = itemType(stored, type)
  return {
    name,
    ...(document ? { document } : {}),
    type,
    ...(item ? { item_type: item } : {}),
    ...(keys.length > 0 ? { path: [...keys] } : {}),
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The entries of a dictionary as stored: a typed one's value, or an
 * untyped object, as the core reads them (FR-AUTO-078).
 */
function dictEntries(stored: unknown): Record<string, unknown> | null {
  const entry = propertyEntry(stored)
  if (entry.type === 'dict') return isPlainObject(entry.value) ? entry.value : null
  // Untyped: propertyEntry gives it back as text.
  return entry.value === stored && isPlainObject(stored) ? stored : null
}

/**
 * A value as the picker draws it (FR-AUTO-099): as stored, an untyped
 * dictionary typed as one, as the values inside it are.
 */
function drawnAs(stored: unknown): { value: unknown } {
  const entries = dictEntries(stored)
  return { value: entries && propertyEntry(stored).type !== 'dict' ? { type: 'dict', value: entries } : stored }
}

/** The type of a stored value; an untyped object is a dictionary. */
function valueType(stored: unknown): ValueType {
  return dictEntries(stored) ? 'dict' : storedValueType(stored)
}

/** The value stored at `keys` inside `stored`, as the core finds it. */
function valueAt(stored: unknown, keys: readonly string[]): unknown {
  let current = stored
  for (const key of keys) {
    const entries = dictEntries(current)
    if (!entries || !Object.hasOwn(entries, key)) return undefined
    current = entries[key]
  }
  return current
}

/** How deep a picker goes into dictionaries inside dictionaries. */
const MAX_DEPTH = 8

/** Where the values inside a dictionary lie, and whose they are. */
interface Inside {
  /** The picker's path to them: the dictionary's, then its name. */
  path: string[]
  hints?: string[]
  document: string | null
  property: string
  /** The dictionary's own keys, from the property in. */
  keys: string[]
  /** How people read the dictionary: `Meta`, `Tasks › Row 1 › Meta`. */
  label: string
  source: Omit<NonNullable<AutomationHandle['source']>, 'label'>
  /** The cell holding the dictionary (FR-AUTO-098); none for a property. */
  place?: ValuePlace
}

/**
 * Each value inside the dictionary `stored` (FR-AUTO-076): an entry, then
 * what lies inside it when it is a dictionary too.
 */
function insideValues(stored: unknown, inside: Inside, depth = 0): Placed[] {
  const entries = depth < MAX_DEPTH ? dictEntries(stored) : null
  if (!entries) return []
  const placed: Placed[] = []
  for (const [key, inner] of Object.entries(entries)) {
    const keys = [...inside.keys, key]
    const label = `${inside.label} › ${key}`
    placed.push({
      path: inside.path,
      hints: inside.hints,
      name: key,
      value: look(inner),
      // FR-AUTO-099: the dictionary holding it, typed or not, its key marked.
      drawn: { value: { type: 'dict', value: entries }, key },
      ...(inside.place ? { place: inside.place } : {}),
      handle: {
        kind: 'property',
        ...slot(inside.document, inside.property, valueType(inner), inner, keys),
        source: { ...inside.source, label },
      },
    })
    placed.push(
      ...insideValues(
        inner,
        {
          ...inside,
          path: [...inside.path, key],
          hints: inside.hints ? [...inside.hints, ''] : undefined,
          keys,
          label,
        },
        depth + 1,
      ),
    )
  }
  return placed
}

function propertyVariables(): Placed[] {
  const path = ['Properties']
  const handles: Placed[] = [
    {
      path,
      name: 'Title',
      value: look(pagePropertiesState.pageProperties.title),
      drawn: { value: pagePropertiesState.pageProperties.title },
      handle: {
        kind: 'property',
        ...slot(null, 'title', 'string'),
        source: { kind: 'property', label: 'Title' },
      },
    },
  ]
  for (const [name, stored] of Object.entries(pagePropertiesState.pageProperties)) {
    if (name === 'title' || INTERNAL_PROPERTY_KEYS.has(name)) continue
    handles.push({
      path,
      name,
      value: look(stored),
      drawn: drawnAs(stored),
      handle: {
        kind: 'property',
        ...slot(null, name, valueType(stored), stored),
        source: { kind: 'property', label: name },
      },
    })
    handles.push(
      ...insideValues(stored, {
        path: [...path, name],
        document: null,
        property: name,
        keys: [],
        label: name,
        source: { kind: 'property' },
      }),
    )
  }
  return handles
}

/** How a block of the page is called: the heading above it, or its kind. */
function blockLabels(sections: readonly PageSectionEntry[]): Map<string, string> {
  const labels = new Map<string, string>()
  const counts: Record<string, number> = {}
  let heading = ''
  for (const section of sections) {
    if (section.type === 'heading' && section.value) {
      heading = short(richTextToPlainText(section.value).trim())
      continue
    }
    if (section.type !== 'table' && section.type !== 'checklist') continue
    counts[section.type] = (counts[section.type] ?? 0) + 1
    const kind = section.type === 'table' ? 'Table' : 'Checklist'
    labels.set(section.id, heading || `${kind} ${counts[section.type]}`)
  }
  return labels
}

/** One cell of a row: its field, and where its value is. */
interface RowCell {
  column: TableColumnConfig
  field: string
  slot: Slot
  stored: unknown
  property: string
  keys: string[]
}

/** A row of a table, as an object with a field a column. */
interface TableRow {
  rowIndex: number
  ref: DocumentId
  fields: Record<string, Slot>
  cells: RowCell[]
}

/**
 * A table's rows as objects (FR-AUTO-040, DR-0065): a field a column, named
 * once for the table, so every row and the table's list share them; and the
 * list's fields, as every row holds them.
 */
function tableRows(table: TableSectionConfig): {
  rows: TableRow[]
  template: Record<string, Slot>
  labels: Record<string, string>
  columns: Record<string, string>
} {
  const names = new Map<string, string>()
  const columns: Record<string, string> = {}
  const labels: Record<string, string> = {}
  const template: Record<string, Slot> = {}
  for (const column of table.columns) {
    const field = identifierFor(column.name, [...names.values()])
    names.set(column.id, field)
    labels[field] = column.name
    columns[field] = column.id
  }
  const rows: TableRow[] = []
  for (const [rowIndex, row] of table.rows.entries()) {
    if (isLocalTableRow(row.$ref) || !isDocumentId(row.$ref)) continue
    const fields: Record<string, Slot> = {}
    const cells: RowCell[] = []
    for (const column of table.columns) {
      const field = names.get(column.id) ?? column.name
      const cell = tableCellConfig(table, row.$ref, column)
      if (!cell || !isDocumentId(cell.$ref)) continue
      // The title column shows the row's own page: its title is text. A
      // cell's path is its property, then the keys of a value inside it
      // (FR-AUTO-076).
      const [first = '', ...keys] = cell.path.split('.').filter((key) => key !== '')
      const property = first === '' ? 'title' : first
      const type: ValueType = property === 'title' ? 'string' : tableColumnType(column.type)
      const stored = valueAt(tableDataState.tableDocValues[cell.$ref]?.[property], keys)
      const cellSlot = slot(cell.$ref, property, type, stored, keys)
      fields[field] = cellSlot
      const { document: _, ...anywhere } = cellSlot
      template[field] ??= anywhere
      cells.push({ column, field, slot: cellSlot, stored, property, keys })
    }
    if (cells.length > 0) rows.push({ rowIndex, ref: row.$ref, fields, cells })
  }
  return { rows, template, labels, columns }
}

/** A field of a block of the page (DR-0066): an entry's `checked`. */
function blockSlot(block: string, name: string, type: ValueType): Slot {
  return { name, block, type }
}

/**
 * The fields of a checklist of the page, as a list names them (DR-0066):
 * each entry's tick and its label, as text (FR-AUTO-040).
 */
const ENTRY_FIELDS: Readonly<Record<string, Slot>> = {
  checked: { name: 'checked', type: 'boolean' },
  label: { name: 'label', type: 'string' },
}

/**
 * Where a list's fields are in an entry block of the page (DR-0066, as the
 * core's `entry_slot` finds them when it runs): an entry of the page's own
 * `checked` and `label` are fields of its block; one that points at a page
 * has its tick as that page's `done` property and its label as its `label`
 * property (`done` and `title` when the entry does not say), values of
 * another document.
 */
export function entryMember(
  fields: Record<string, Slot>,
  entry: { id: string; page?: unknown },
): Record<string, Slot> {
  const page = checklistEntryPage(entry.page)
  return Object.fromEntries(
    Object.entries(fields).map(([field, saved]): [string, Slot] => {
      const name = saved.name.trim()
      const { document: _, block: __, path, ...kept } = saved
      if (page && (name === 'checked' || name === 'label')) {
        const property = name === 'checked' ? page.done : page.label
        const fallback = name === 'checked' ? 'done' : 'title'
        return [
          field,
          {
            ...kept,
            name: property.trim() ? property : fallback,
            document: page.$ref,
            ...(path?.length ? { path } : {}),
          },
        ]
      }
      return [field, { ...kept, name, block: entry.id }]
    }),
  )
}

/**
 * A checklist's entries as objects (FR-AUTO-040, DR-0065): each entry's
 * tick, and its label when that is a property; and the list's fields, its
 * label when every loaded entry's is. A checklist of the page whose
 * entries are blocks (DR-0060, DR-0066) names an entry of its own by the
 * fields of its block and one that points at a page by that page's
 * properties; its list holds both (`inPage`).
 */
function checklistEntries(sectionId: string): {
  inPage: boolean
  entries: Array<{
    entryIndex: number
    item: ChecklistItemState
    fields: Record<string, Slot>
  }>
  template: Record<string, Slot>
  labels: Record<string, string>
} {
  const checklist = blockChecklistForSection(sectionId)
  // A block inside the checklist that is no entry is no member, and is not
  // offered (FR-CHECK-074).
  const items = (checklist?.items ?? []).filter((item) => !item.foreign)
  const labels: Record<string, string> = { checked: 'checked', label: 'label' }
  if (checklist?.entries && !checklist.entries.view) {
    const entries = items.map((item, entryIndex) => {
      const page = item.entryBlock?.page
      const fields: Record<string, Slot> = page
        ? {
            checked: slot(page, item.mapping.done, 'boolean'),
            ...(item.labelIsProperty ? { label: slot(page, item.mapping.label, 'string') } : {}),
          }
        : {
            checked: blockSlot(item.targetId, 'checked', 'boolean'),
            label: blockSlot(item.targetId, 'label', 'string'),
          }
      return { entryIndex, item, fields }
    })
    return { inPage: true, entries, template: { ...ENTRY_FIELDS }, labels }
  }
  const loaded = items.filter((item) => item.loaded)
  const withLabel = loaded.length > 0 && loaded.every((item) => item.labelIsProperty)
  const entries = items.map((item, entryIndex) => {
    const checked = slot(item.targetId, item.mapping.done, 'boolean')
    const label = slot(item.targetId, item.mapping.label, 'string')
    return {
      entryIndex,
      item,
      fields: { checked, ...(item.labelIsProperty ? { label } : {}) },
    }
  })
  const first = items[0]?.mapping ?? { done: 'done', label: 'title' }
  const template: Record<string, Slot> = {
    checked: slot(null, first.done, 'boolean'),
    ...(withLabel ? { label: slot(null, first.label, 'string') } : {}),
  }
  return { inPage: false, entries, template, labels }
}

/** The same place in a document: one property, and the same keys in it. */
function samePlace(slot: Slot, other: Slot): boolean {
  return slot.name === other.name && JSON.stringify(slot.path ?? []) === JSON.stringify(other.path ?? [])
}

/**
 * The members of a list as its block holds them now (DR-0065): each entry
 * or row, in the block's order, with the fields the list was saved with,
 * whatever columns the table has since, each where it is in that member.
 * A field a member has no cell for is its own document's property. The
 * device gives them to a run; none for a block the page no longer holds.
 */
export function listMembers(list: {
  block: string
  fields: Record<string, Slot>
  source?: { columns?: Record<string, string> }
}): Array<Record<string, Slot>> | null {
  const section = pageSectionsState.pageSections.find((entry) => entry.id === list.block)
  const fields = Object.entries(list.fields)
  if (section?.type === 'table' && section.table) {
    const table = section.table
    return table.rows
      .filter((row) => !isLocalTableRow(row.$ref) && isDocumentId(row.$ref))
      .map((row) => {
        const cells = table.columns.flatMap((column) => {
          const cell = tableCellConfig(table, row.$ref, column)
          if (!cell || !isDocumentId(cell.$ref)) return []
          const [first = '', ...keys] = cell.path.split('.').filter((key) => key !== '')
          return [{ column: column.id, slot: slot(cell.$ref, first === '' ? 'title' : first, 'string', undefined, keys) }]
        })
        return Object.fromEntries(
          fields.map(([field, saved]) => {
            // The field's own column first: two columns may show the same
            // property of different documents (a linked title).
            const column = list.source?.columns?.[field]
            const cell =
              cells.find((candidate) => candidate.column === column && samePlace(candidate.slot, saved)) ??
              cells.find((candidate) => samePlace(candidate.slot, saved))
            return [field, { ...saved, document: cell?.slot.document ?? row.$ref }]
          }),
        )
      })
  }
  if (section?.type === 'checklist') {
    const checklist = blockChecklistForSection(list.block)
    // DR-0066: entries that are blocks of the page, in their order.
    if (checklist?.entries && !checklist.entries.view)
      return checklist.entries.blocks
        // A block inside the checklist that is no entry is no member (FR-CHECK-074).
        .filter(isEntryBlock)
        .map((entry) => entryMember(list.fields, entry))
    const items = checklist?.items ?? []
    return items.map((item) =>
      Object.fromEntries(
        fields.map(([field, saved]) => {
          // An entry's tick and label are where its annotation says.
          const name =
            field === 'checked' ? item.mapping.done : field === 'label' ? item.mapping.label : saved.name
          return [field, { ...saved, name, document: item.targetId }]
        }),
      ),
    )
  }
  return null
}

function blockVariables(): Placed[] {
  const sections = pageSectionsState.pageSections
  const labels = blockLabels(sections)
  const handles: Placed[] = []
  for (const section of sections) {
    const blockLabel = labels.get(section.id) ?? ''
    if (section.type === 'table' && section.table) {
      const tablePath = [`Table: ${blockLabel}`]
      const { rows, template, labels: fieldLabels, columns } = tableRows(section.table)
      // The table whole: a list of its rows (DR-0065), or opened for them.
      if (rows.length > 0 || Object.keys(template).length > 0)
        handles.push({
          path: [],
          name: tablePath[0],
          place: { block: section.id },
          handle: {
            kind: 'list',
            block: section.id,
            fields: template,
            source: { kind: 'table', label: blockLabel, block: section.id, fields: fieldLabels, columns },
          },
        })
      for (const { rowIndex, ref, fields, cells } of rows) {
        const rowName = `Row ${rowIndex + 1}`
        const rowHint = short(tableRowLabel(ref))
        const hints = ['', rowHint]
        const rowLabel = `${blockLabel} › ${rowName}`
        const rowPath = [...tablePath, rowName]
        // The row, picked whole or opened for its cells (FR-AUTO-080).
        handles.push({
          path: tablePath,
          name: rowName,
          preview: rowHint,
          place: { block: section.id, row: ref },
          handle: {
            kind: 'object',
            fields,
            source: {
              kind: 'row',
              label: rowLabel,
              block: section.id,
              fields: Object.fromEntries(Object.keys(fields).map((field) => [field, fieldLabels[field]])),
            },
          },
        })
        for (const { column, slot: cellSlot, stored, property, keys } of cells) {
          const cellLabel = `${rowLabel} › ${column.name}`
          const place = { block: section.id, row: ref, column: column.id }
          handles.push({
            path: rowPath,
            hints,
            name: column.name,
            value: look(stored),
            drawn: drawnAs(stored),
            place,
            handle: {
              kind: 'property',
              ...cellSlot,
              source: { kind: 'cell', label: cellLabel, block: section.id },
            },
          })
          handles.push(
            ...insideValues(stored, {
              path: [...rowPath, column.name],
              hints: [...hints, ''],
              document: cellSlot.document ?? null,
              property,
              keys,
              label: cellLabel,
              source: { kind: 'cell', block: section.id },
              place,
            }),
          )
        }
      }
    }
    if (section.type === 'checklist') {
      const checklistPath = [`Checklist: ${blockLabel}`]
      const { inPage, entries, template, labels: fieldLabels } = checklistEntries(section.id)
      // The checklist whole: a list of its entries (DR-0065), or opened for
      // them. One of the page's own entry blocks is offered empty too: it
      // may be watched for the entries it gets (DR-0066).
      if (inPage || entries.length > 0)
        handles.push({
          path: [],
          name: checklistPath[0],
          place: { block: section.id },
          handle: {
            kind: 'list',
            block: section.id,
            ...(inPage ? { in_page: true } : {}),
            fields: template,
            source: {
              kind: 'checklist',
              label: blockLabel,
              block: section.id,
              fields: Object.fromEntries(Object.keys(template).map((field) => [field, fieldLabels[field]])),
            },
          },
        })
      for (const { entryIndex, item, fields } of entries) {
        if (!item.loaded) continue
        const entryLabel = `Entry ${entryIndex + 1}`
        const preview = short(richTextToPlainText(item.label).trim())
        const label = `${blockLabel} › ${entryLabel}`
        // The entry, picked whole or opened for its fields (FR-AUTO-080);
        // its preview names it by its block, or its document.
        const place = { block: section.id, entry: item.targetId }
        handles.push({
          path: checklistPath,
          name: entryLabel,
          preview,
          place,
          handle: {
            kind: 'object',
            fields,
            source: {
              kind: 'entry',
              label,
              block: section.id,
              fields: Object.fromEntries(Object.keys(fields).map((field) => [field, fieldLabels[field]])),
            },
          },
        })
        for (const [field, fieldSlot] of Object.entries(fields)) {
          handles.push({
            path: [...checklistPath, entryLabel],
            hints: ['', preview],
            name: fieldLabels[field],
            value: field === 'checked' ? String(item.done) : preview,
            ...(field === 'checked' || field === 'label' ? { place: { ...place, field } } : {}),
            handle: {
              kind: 'property',
              ...fieldSlot,
              source: { kind: 'entry', label: `${label} › ${fieldLabels[field]}`, block: section.id },
            },
          })
        }
      }
    }
  }
  return handles
}
