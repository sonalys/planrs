import { richTextToPlainText } from '@/lib/editor/richText'
import {
  type AutomationHandle,
  type PageVariable,
  type Slot,
  type ValueType,
  identifierFor,
  storedValueType,
  variableDescription,
  variableKey,
} from '@/lib/models/automations'
import { isDocumentId } from '@/lib/models/ids'
import { INTERNAL_PROPERTY_KEYS, propertyEntry, tableColumnType } from '@/lib/models/properties'
import type { PageSectionEntry } from '@/lib/models/types'
import { tableCellConfig } from '@/lib/table/tableCells'
import { blockChecklistForSection } from './blockChecklists.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { tableDataState } from './tableData.svelte'
import { isLocalTableRow, tableRowLabel } from './tableCells.svelte'

/**
 * The variables of the open page an automation may use (FR-AUTO-040,
 * FR-AUTO-076): its properties, every row and cell of its tables, every
 * entry of its checklists and each entry's fields, and every value inside
 * a dictionary, at any depth; each with where its values are stored and
 * their types. A row is an object with a field a column; an entry an
 * object with `checked` and `label`. What holds more lies above what it
 * holds, so a picker opens it (FR-AUTO-080). Cells and entries are
 * properties of their row's and entry's documents today (DR-0060 stages
 * 2–3 move them into the page).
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

/** A variable with where a picker finds it (FR-AUTO-051). */
interface Placed {
  handle: AutomationHandle
  path: string[]
  name: string
  preview?: string
  hints?: string[]
}

/**
 * What a row or an entry holds can be long, and is no name: it is shown
 * only as a short look while picking, never kept (FR-AUTO-054).
 */
function short(text: string, limit = 40): string {
  const chars = [...text]
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('').trimEnd()}…` : text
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

function blockVariables(): Placed[] {
  const sections = pageSectionsState.pageSections
  const labels = blockLabels(sections)
  const handles: Placed[] = []
  for (const section of sections) {
    const blockLabel = labels.get(section.id) ?? ''
    if (section.type === 'table' && section.table) {
      const table = section.table
      for (const [rowIndex, row] of table.rows.entries()) {
        if (isLocalTableRow(row.$ref)) continue
        const rowName = `Row ${rowIndex + 1}`
        const rowHint = short(tableRowLabel(row.$ref))
        const hints = ['', rowHint]
        const rowLabel = `${blockLabel} › ${rowName}`
        const tablePath = [`Table: ${blockLabel}`]
        const rowPath = [...tablePath, rowName]
        const cells: Placed[] = []
        const fields: Record<string, Slot> = {}
        const fieldLabels: Record<string, string> = {}
        for (const column of table.columns) {
          const cell = tableCellConfig(table, row.$ref, column)
          if (!cell || !isDocumentId(cell.$ref)) continue
          // The title column shows the row's own page: its title is text.
          // A cell's path is its property, then the keys of a value inside
          // it (FR-AUTO-076).
          const [first = '', ...keys] = cell.path.split('.').filter((key) => key !== '')
          const property = first === '' ? 'title' : first
          const type: ValueType = property === 'title' ? 'string' : tableColumnType(column.type)
          const stored = valueAt(tableDataState.tableDocValues[cell.$ref]?.[property], keys)
          const cellSlot = slot(cell.$ref, property, type, stored, keys)
          const field = identifierFor(column.name, Object.keys(fields))
          fields[field] = cellSlot
          fieldLabels[field] = column.name
          const cellLabel = `${rowLabel} › ${column.name}`
          cells.push({
            path: rowPath,
            hints,
            name: column.name,
            handle: {
              kind: 'property',
              ...cellSlot,
              source: { kind: 'cell', label: cellLabel, block: section.id },
            },
          })
          cells.push(
            ...insideValues(stored, {
              path: [...rowPath, column.name],
              hints: [...hints, ''],
              document: cell.$ref,
              property,
              keys,
              label: cellLabel,
              source: { kind: 'cell', block: section.id },
            }),
          )
        }
        if (cells.length > 0) {
          // The row, picked whole or opened for its cells (FR-AUTO-080).
          handles.push({
            path: tablePath,
            name: rowName,
            preview: rowHint,
            handle: {
              kind: 'object',
              fields,
              source: { kind: 'row', label: rowLabel, block: section.id, fields: fieldLabels },
            },
          })
          handles.push(...cells)
        }
      }
    }
    if (section.type === 'checklist') {
      const items = blockChecklistForSection(section.id)?.items ?? []
      for (const [entryIndex, item] of items.entries()) {
        if (!item.loaded) continue
        const entryLabel = `Entry ${entryIndex + 1}`
        const fields: Record<string, Slot> = {
          checked: slot(item.targetId, item.mapping.done, 'boolean'),
        }
        const fieldLabels: Record<string, string> = { checked: 'ticked' }
        if (item.labelIsProperty) {
          fields.label = slot(item.targetId, item.mapping.label, 'string')
          fieldLabels.label = 'label'
        }
        const checklistPath = [`Checklist: ${blockLabel}`]
        const preview = short(richTextToPlainText(item.label).trim())
        const label = `${blockLabel} › ${entryLabel}`
        // The entry, picked whole or opened for its fields (FR-AUTO-080).
        handles.push({
          path: checklistPath,
          name: entryLabel,
          preview,
          handle: {
            kind: 'object',
            fields,
            source: { kind: 'entry', label, block: section.id, fields: fieldLabels },
          },
        })
        for (const [field, fieldSlot] of Object.entries(fields)) {
          handles.push({
            path: [...checklistPath, entryLabel],
            hints: ['', preview],
            name: fieldLabels[field],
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
