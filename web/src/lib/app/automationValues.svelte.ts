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
 * The variables of the open page an automation may use (FR-AUTO-040): its
 * properties, every cell and every row of its tables, and every entry of
 * its checklists, each with where its values are stored and their types. A
 * row is an object with a field a column; an entry an object with
 * `checked` and `label`. Cells and entries are properties of their row's
 * and entry's documents today (DR-0060 stages 2–3 move them into the page).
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

function slot(document: string | null, name: string, type: ValueType, stored?: unknown): Slot {
  const item = itemType(stored, type)
  return {
    name,
    ...(document ? { document } : {}),
    type,
    ...(item ? { item_type: item } : {}),
  }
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
        ...slot(null, name, storedValueType(stored), stored),
        source: { kind: 'property', label: name },
      },
    })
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
        const hints = ['', short(tableRowLabel(row.$ref))]
        const rowLabel = `${blockLabel} › ${rowName}`
        const rowPath = [`Table: ${blockLabel}`, rowName]
        const cells: Placed[] = []
        const fields: Record<string, Slot> = {}
        const fieldLabels: Record<string, string> = {}
        for (const column of table.columns) {
          const cell = tableCellConfig(table, row.$ref, column)
          if (!cell || !isDocumentId(cell.$ref)) continue
          // The title column shows the row's own page: its title is text.
          const property = cell.path === '' ? 'title' : cell.path
          const type: ValueType = property === 'title' ? 'string' : tableColumnType(column.type)
          const stored = tableDataState.tableDocValues[cell.$ref]?.[property]
          const cellSlot = slot(cell.$ref, property, type, stored)
          const field = identifierFor(column.name, Object.keys(fields))
          fields[field] = cellSlot
          fieldLabels[field] = column.name
          cells.push({
            path: rowPath,
            hints,
            name: column.name,
            handle: {
              kind: 'property',
              ...cellSlot,
              source: { kind: 'cell', label: `${rowLabel} › ${column.name}`, block: section.id },
            },
          })
        }
        if (cells.length > 0) {
          // The row whole first, then each of its cells.
          handles.push({
            path: rowPath,
            hints,
            name: 'Whole row',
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
        handles.push({
          path: [`Checklist: ${blockLabel}`],
          name: entryLabel,
          preview: short(richTextToPlainText(item.label).trim()),
          handle: {
            kind: 'object',
            fields,
            source: {
              kind: 'entry',
              label: `${blockLabel} › ${entryLabel}`,
              block: section.id,
              fields: fieldLabels,
            },
          },
        })
      }
    }
  }
  return handles
}
