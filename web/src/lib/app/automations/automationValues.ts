import { type ExpressionValues, expressionValues } from '@/lib/models/automations/expressionValues'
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
} from '@/lib/models/automations/automations'
import { isEntryBlock } from '@/lib/models/page/blockFields'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import type { DocumentId } from '@/lib/models/ids'
import {
  INTERNAL_PROPERTY_KEYS,
  propertyEntry,
  propertyInputValue,
  tableColumnType,
} from '@/lib/models/page/properties'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { blockChecklistForSection } from '@/lib/app/page/blockChecklists.svelte'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { pagePropertiesState, pagePropertyKey } from '@/lib/app/page/pageProperties.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

/**
 * The variables of the open page an automation may use (FR-AUTO-040,
 * FR-AUTO-076, FR-AUTO-223): its properties, every row and cell of its tables,
 * every entry of its checklists and each entry's fields, and every value inside
 * a dictionary, at any depth; each with where its values are stored and
 * their types. A row is an object with a field a column; an entry an
 * object with `checked` and `label`. What holds more lies above what it
 * holds, so the picker's tree expands it (FR-AUTO-080); a single value
 * says what it holds now (FR-AUTO-093). Table columns and rows (DR-0060
 * stage 3) and checklist entries (DR-0066) are blocks of the page itself,
 * with their values in `map:fields`. A view only points at a block of
 * another page and is never a variable (FR-AUTO-090).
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
  /** What lies inside it as the page holds it now: a checklist's entries or a table's columns and rows (DR-0060). */
  inside: readonly CoreBlock[]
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
  block?: string | null,
  typed?: boolean,
): Slot {
  const item = itemType(stored, type)
  return {
    name,
    ...(document ? { document } : {}),
    ...(block ? { block } : {}),
    type,
    ...(item ? { item_type: item } : {}),
    ...(keys.length > 0 ? { path: [...keys] } : {}),
    ...(typed ? { typed: true } : {}),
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

/** How deep a picker goes into dictionaries inside dictionaries. */
const MAX_DEPTH = 8

/** Where the values inside a dictionary lie, and whose they are. */
interface Inside {
  /** The picker's path to them: the dictionary's, then its name. */
  path: string[]
  hints?: string[]
  document: string | null
  block?: string | null
  typed?: boolean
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
        ...slot(
          inside.document,
          inside.property,
          valueType(inner),
          inner,
          keys,
          inside.block,
          inside.typed,
        ),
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

/**
 * What `#` lists in an expression field of the open page's automation
 * (DR-0070 decision 9): the values `pageVariables()` lists, each with the
 * node it is written as, a For each's item fields first when `forEach`
 * names the block of its list (`FR-AUTO-116`). Nothing is stored.
 */
export function pageExpressionValues(forEach: string | null = null): ExpressionValues {
  return expressionValues({
    variables: pageVariables(),
    doc: routingState.selectedId ?? '',
    property: (key) => {
      const id = pagePropertyKey(key)
      const shown = pagePropertiesState.userPageProperties.find((property) => property.key === id)
      return { id, name: shown?.name ?? key }
    },
    forEach,
  })
}

/** How a block of the page is called: its own title/question, the heading above it, or its kind. */
function blockLabels(sections: readonly PageSectionEntry[]): Map<string, string> {
  const labels = new Map<string, string>()
  const counts: Record<string, number> = {}
  let heading = ''
  for (const section of sections) {
    if (section.type === 'heading' && section.value) {
      heading = short(richTextToPlainText(section.value).trim())
      continue
    }
    if (
      section.type !== 'table' &&
      section.type !== 'checklist' &&
      section.type !== 'comments' &&
      section.type !== 'poll'
    ) {
      continue
    }
    counts[section.type] = (counts[section.type] ?? 0) + 1
    if (section.type === 'comments') {
      const ownTitle = section.comments?.title?.trim() ?? ''
      labels.set(
        section.id,
        short(ownTitle) || heading || `Comments ${counts[section.type]}`,
      )
      continue
    }
    if (section.type === 'poll') {
      const question = section.poll?.question?.trim() ?? ''
      labels.set(
        section.id,
        short(question) || heading || `Poll ${counts[section.type]}`,
      )
      continue
    }
    const kind = section.type === 'table' ? 'Table' : 'Checklist'
    labels.set(section.id, heading || `${kind} ${counts[section.type]}`)
  }
  return labels
}

/** One column block of a table, normalized from `snapshot.inside`. */
interface TableColumn {
  id: string
  name: string
  type: ValueType
  field: string
  itemType?: ValueType
}

/** One cell of a row: its field, and where its value is. */
interface RowCell {
  column: TableColumn
  field: string
  slot: Slot
  stored: unknown
}

/** A row of a table, as an object with a field a column. */
interface TableRow {
  rowIndex: number
  id: string
  hint: string
  fields: Record<string, Slot>
  cells: RowCell[]
}

/** The `item_type` of a stored list cell, when it explicitly carries one. */
function cellItemType(stored: unknown): ValueType | undefined {
  if (!isPlainObject(stored) || stored.type !== 'list' || typeof stored.item_type !== 'string')
    return undefined
  return propertyEntry(stored).itemType
}

/**
 * A table's columns and rows as objects (FR-AUTO-040, DR-0065, DR-0060 stage
 * 3, FR-AUTO-223): read directly from the `column` and `row` blocks inside the
 * table block (`snapshot.inside[sectionId]`), building `template` from columns
 * so even 0-row tables (with ≥1 column) are offered in `#` and
 * `ExpressionValues.columns`. Foreign blocks inside the table are ignored
 * (DR-0067).
 */
function tableRows(sectionId: string): {
  rows: TableRow[]
  template: Record<string, Slot>
  labels: Record<string, string>
  columns: Record<string, string>
} {
  const inside = pageDocumentState.snapshot.inside?.[sectionId] ?? NO_BLOCKS
  const columnBlocks = inside.filter((block) => block.type === 'column')
  const rowBlocks = inside.filter((block) => block.type === 'row')
  const names = new Map<string, string>()
  const columns: Record<string, string> = {}
  const labels: Record<string, string> = {}
  const template: Record<string, Slot> = {}
  const parsedColumns: TableColumn[] = []

  for (const column of columnBlocks) {
    const rawName = typeof column.name === 'string' ? column.name : ''
    const name = rawName.trim() ? rawName : 'Column'
    const type = tableColumnType(typeof column.columnType === 'string' ? column.columnType : 'string')
    const field = identifierFor(name, [...names.values()])
    const inferredItemType =
      type === 'list'
        ? rowBlocks.map((row) => cellItemType(row[column.id])).find((item) => item !== undefined)
        : undefined
    names.set(column.id, field)
    labels[field] = name
    columns[field] = column.id
    template[field] = {
      name: column.id,
      type,
      ...(inferredItemType ? { item_type: inferredItemType } : {}),
      typed: true,
    }
    parsedColumns.push({ id: column.id, name, type, field, itemType: inferredItemType })
  }

  const rows: TableRow[] = []
  if (parsedColumns.length === 0) return { rows, template, labels, columns }
  const firstColumn = parsedColumns[0]

  for (const [rowIndex, row] of rowBlocks.entries()) {
    const fields: Record<string, Slot> = {}
    const cells: RowCell[] = []
    for (const column of parsedColumns) {
      const stored = row[column.id]
      const rowItemType =
        column.type === 'list' ? (cellItemType(stored) ?? column.itemType) : undefined
      const cellSlot: Slot = {
        name: column.id,
        block: row.id,
        type: column.type,
        ...(rowItemType ? { item_type: rowItemType } : {}),
        typed: true,
      }
      fields[column.field] = cellSlot
      cells.push({ column, field: column.field, slot: cellSlot, stored })
    }
    const firstStored = row[firstColumn.id]
    const hint =
      firstStored === undefined || dictEntries(firstStored)
        ? ''
        : short(propertyInputValue(firstStored).trim())
    rows.push({ rowIndex, id: row.id, hint, fields, cells })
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

/** Synthesized fields of a comment inside an own-page `comments` block (`DR-0102`, `FR-AUTO-300`). */
const COMMENT_FIELDS: Readonly<Record<string, Slot>> = {
  id: { name: '_comment_id', type: 'string' },
  author: { name: 'author', type: 'user' },
  body: { name: 'body', type: 'string' },
  created_at: { name: 'created_at', type: 'string' },
  edited_at: { name: 'edited_at', type: 'string' },
  resolved: { name: 'resolved', type: 'boolean' },
  reply_to: { name: 'reply_to', type: 'string' },
  likes: { name: 'likes', type: 'list', item_type: 'user' },
  dislikes: { name: 'dislikes', type: 'list', item_type: 'user' },
  like_count: { name: 'like_count', type: 'integer' },
  dislike_count: { name: 'dislike_count', type: 'integer' },
  reactions: { name: 'reactions', type: 'dict' },
  reaction_count: { name: 'reaction_count', type: 'integer' },
}

const COMMENT_FIELD_LABELS: Readonly<Record<string, string>> = {
  id: 'ID',
  author: 'Author',
  body: 'Body',
  created_at: 'Created at',
  edited_at: 'Edited at',
  resolved: 'Resolved',
  reply_to: 'Reply to',
  likes: 'Likes',
  dislikes: 'Dislikes',
  like_count: 'Like count',
  dislike_count: 'Dislike count',
  reactions: 'Reactions',
  reaction_count: 'Reaction count',
}

type PollFieldKey =
  | 'question'
  | 'multiple'
  | 'deadline'
  | 'closed'
  | 'total_votes'
  | 'voter_count'
  | 'voters'
  | 'options'

const POLL_FIELD_SPECS: ReadonlyArray<{
  key: PollFieldKey
  label: string
  type: ValueType
  item_type?: ValueType
}> = [
  { key: 'closed', label: 'Closed', type: 'boolean' },
  { key: 'question', label: 'Question', type: 'string' },
  { key: 'deadline', label: 'Deadline', type: 'string' },
  { key: 'total_votes', label: 'Total votes', type: 'integer' },
  { key: 'voter_count', label: 'Voter count', type: 'integer' },
  { key: 'voters', label: 'Voters', type: 'list', item_type: 'user' },
  { key: 'options', label: 'Options', type: 'list', item_type: 'dict' },
  { key: 'multiple', label: 'Multiple choice', type: 'boolean' },
]

/**
 * Where a list's fields are in an entry block of the page (DR-0066, as the
 * core's `entry_slot` finds them when it runs): `checked` and `label` are
 * fields of its block. An entry stored pointing at a page is the page's own
 * too (FR-CHECK-092).
 */
export function entryMember(
  fields: Record<string, Slot>,
  entry: { id: string },
): Record<string, Slot> {
  return Object.fromEntries(
    Object.entries(fields).map(([field, saved]): [string, Slot] => {
      const { document: _, block: __, path: ___, ...kept } = saved
      return [field, { ...kept, name: saved.name.trim(), block: entry.id }]
    }),
  )
}

/**
 * A checklist's entries as objects (FR-AUTO-040, DR-0065): each entry's
 * tick, and its label when that is a property; and the list's fields, its
 * label when every loaded entry's is. A checklist of the page whose
 * entries are blocks (DR-0060, DR-0066) names each entry by the fields of
 * its block (`inPage`).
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
  // DR-0066: the entries of a checklist of the page, by the fields of their
  // blocks; a view's are another page's and offered as none (FR-CHECK-089:
  // no checklist is a list of other documents).
  if (!checklist || checklist.entries.view) {
    return { inPage: false, entries: [], template: { ...ENTRY_FIELDS }, labels }
  }
  const entries = items.map((item, entryIndex) => ({
    entryIndex,
    item,
    fields: {
      checked: blockSlot(item.targetId, 'checked', 'boolean'),
      label: blockSlot(item.targetId, 'label', 'string'),
    },
  }))
  return { inPage: true, entries, template: { ...ENTRY_FIELDS }, labels }
}

/**
 * The members of a list as its block holds them now (DR-0065, DR-0060 stage 3):
 * each entry or row block, in the block's order, with the fields the list was
 * saved with, whatever columns the table has since, each pointing at that
 * block's fields. None for a block the page no longer holds.
 */
export function listMembers(list: {
  block: string
  fields: Record<string, Slot>
}): Array<Record<string, Slot>> | null {
  const section = pageSectionsState.pageSections.find((entry) => entry.id === list.block)
  if (section?.type === 'table') {
    const inside = pageDocumentState.snapshot.inside?.[list.block] ?? NO_BLOCKS
    // Only `row` blocks inside the table are members (`column` and foreign blocks are ignored).
    return inside
      .filter((block) => block.type === 'row')
      .map((row) => entryMember(list.fields, row))
  }
  if (section?.type === 'checklist') {
    const fields = Object.entries(list.fields)
    const checklist = blockChecklistForSection(list.block)
    // DR-0066: entries that are blocks of the page, in their order.
    if (checklist && !checklist.entries.view)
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
  if (section?.type === 'comments') {
    const inside = pageDocumentState.snapshot.inside?.[list.block] ?? NO_BLOCKS
    return inside
      .filter((block) => block.type === 'comment' && block.deleted !== true)
      .map((comment) => entryMember(list.fields, comment))
  }
  return null
}

function blockVariables(): Placed[] {
  const sections = pageSectionsState.pageSections
  const labels = blockLabels(sections)
  const handles: Placed[] = []
  for (const section of sections) {
    const blockLabel = labels.get(section.id) ?? ''
    if (section.type === 'table') {
      const tablePath = [`Table: ${blockLabel}`]
      const { rows, template, labels: fieldLabels, columns } = tableRows(section.id)
      // The table whole: a list of its rows (DR-0065, DR-0060 stage 3),
      // offered whenever it has at least one column (even with 0 rows).
      if (Object.keys(template).length > 0)
        handles.push({
          path: [],
          name: tablePath[0],
          place: { block: section.id },
          handle: {
            kind: 'list',
            block: section.id,
            in_page: true,
            fields: template,
            source: { kind: 'table', label: blockLabel, block: section.id, fields: fieldLabels, columns },
          },
        })
      for (const { rowIndex, id, hint, fields, cells } of rows) {
        const rowName = `Row ${rowIndex + 1}`
        const hints = ['', hint]
        const rowLabel = `${blockLabel} › ${rowName}`
        const rowPath = [...tablePath, rowName]
        // The row, picked whole or opened for its cells (FR-AUTO-080).
        handles.push({
          path: tablePath,
          name: rowName,
          preview: hint,
          place: { block: section.id, row: id },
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
        for (const { column, slot: cellSlot, stored } of cells) {
          const cellLabel = `${rowLabel} › ${column.name}`
          const place = { block: section.id, row: id, column: column.id }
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
              document: null,
              block: id,
              typed: true,
              property: column.id,
              keys: [],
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
    if (section.type === 'comments') {
      const commentsPath = `Comments: ${blockLabel}`
      const inside = pageDocumentState.snapshot.inside?.[section.id] ?? NO_BLOCKS
      const activeCount = inside.filter(
        (child) => child.type === 'comment' && child.deleted !== true,
      ).length
      handles.push({
        path: [],
        name: commentsPath,
        preview:
          activeCount === 1 ? '1 comment' : `${activeCount} comments`,
        place: { block: section.id },
        handle: {
          kind: 'list',
          block: section.id,
          in_page: true,
          fields: { ...COMMENT_FIELDS },
          source: {
            kind: 'comments',
            label: blockLabel,
            block: section.id,
            fields: { ...COMMENT_FIELD_LABELS },
          },
        },
      })
    }
    if (section.type === 'poll') {
      const pollPath = [`Poll: ${blockLabel}`]
      const inside = pageDocumentState.snapshot.inside?.[section.id] ?? NO_BLOCKS
      const optionBlocks = inside.filter((child) => child.type === 'poll_option')
      let totalVotes = 0
      const uniqueVoters = new Set<string>()
      for (const opt of optionBlocks) {
        for (const [k, v] of Object.entries(opt)) {
          if (v === true && k.startsWith('vote:') && k.length > 5) {
            totalVotes += 1
            uniqueVoters.add(k.slice(5))
          }
        }
      }
      const pollFields: Record<string, Slot> = {}
      const pollFieldLabels: Record<string, string> = {}
      for (const spec of POLL_FIELD_SPECS) {
        pollFields[spec.key] = {
          name: spec.key,
          block: section.id,
          type: spec.type,
          ...(spec.item_type ? { item_type: spec.item_type } : {}),
        }
        pollFieldLabels[spec.key] = spec.label
      }
      const question = section.poll?.question?.trim() ?? ''
      const closed = Boolean(section.poll?.closed)
      const multiple = Boolean(section.poll?.multiple)
      const staticDeadline = section.poll?.deadline?.trim() ?? ''
      const pollPreview = closed
        ? 'Closed'
        : totalVotes === 1
          ? '1 vote'
          : `${totalVotes} votes`
      handles.push({
        path: [],
        name: pollPath[0],
        preview: pollPreview,
        place: { block: section.id },
        handle: {
          kind: 'object',
          fields: pollFields,
          source: {
            kind: 'poll',
            label: blockLabel,
            block: section.id,
            fields: pollFieldLabels,
          },
        },
      })
      for (const spec of POLL_FIELD_SPECS) {
        let fieldValue: string | undefined
        switch (spec.key) {
          case 'closed':
            fieldValue = String(closed)
            break
          case 'question':
            fieldValue = short(question)
            break
          case 'deadline':
            fieldValue = staticDeadline || undefined
            break
          case 'total_votes':
            fieldValue = String(totalVotes)
            break
          case 'voter_count':
            fieldValue = String(uniqueVoters.size)
            break
          case 'multiple':
            fieldValue = String(multiple)
            break
          default:
            break
        }
        handles.push({
          path: pollPath,
          name: spec.label,
          ...(fieldValue !== undefined ? { value: fieldValue } : {}),
          place: { block: section.id, field: spec.key },
          handle: {
            kind: 'property',
            ...pollFields[spec.key],
            source: {
              kind: 'poll_field',
              label: `${blockLabel} › ${spec.label}`,
              block: section.id,
            },
          },
        })
      }
    }
  }
  return handles
}
