import {
  type ExpressionValues,
  expressionValues,
} from '@/lib/models/automations/expressionValues'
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
  evaluateRecurringTask,
  isRecurringCompletionBlock,
  isRecurringTaskBlock,
  normalizeRecurringTask,
} from '@/lib/models/page/recurring'
import {
  INTERNAL_PROPERTY_KEYS,
  propertyEntry,
  propertyInputValue,
  tableColumnType,
} from '@/lib/models/page/properties'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import { blockChecklistForSection } from '@/lib/app/page/blockChecklists.svelte'
import { nextRecurringOccurrence } from '@/lib/app/page/blockRecurring.svelte'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import {
  pagePropertiesState,
  pagePropertyKey,
} from '@/lib/app/page/pageProperties.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

export function pageVariables(): PageVariable[] {
  return [...propertyVariables(), ...blockVariables()].map(
    ({ handle, ...placed }) => ({
      key: variableKey(handle),
      label: handle.source?.label ?? '',
      description: variableDescription(handle),
      ...placed,
      handle,
    }),
  )
}

const NO_BLOCKS: readonly CoreBlock[] = Object.freeze([])

export interface PageBlock {
  pageId: DocumentId
  block: PageSectionEntry

  inside: readonly CoreBlock[]
}

export function pageBlock(blockId: string): PageBlock | null {
  const pageId = routingState.selectedId
  const block = pageSectionsState.pageSections.find(
    (section) => section.id === blockId,
  )
  if (
    !pageId ||
    !block ||
    (block.type !== 'checklist' && block.type !== 'table')
  )
    return null
  return {
    pageId,
    block,
    inside: pageDocumentState.snapshot.inside?.[blockId] ?? NO_BLOCKS,
  }
}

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

function short(text: string, limit = 40): string {
  const chars = [...text]
  return chars.length > limit
    ? `${chars
        .slice(0, limit - 1)
        .join('')
        .trimEnd()}…`
    : text
}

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

function dictEntries(stored: unknown): Record<string, unknown> | null {
  const entry = propertyEntry(stored)
  if (entry.type === 'dict')
    return isPlainObject(entry.value) ? entry.value : null
  return entry.value === stored && isPlainObject(stored) ? stored : null
}

function drawnAs(stored: unknown): { value: unknown } {
  const entries = dictEntries(stored)
  return {
    value:
      entries && propertyEntry(stored).type !== 'dict'
        ? { type: 'dict', value: entries }
        : stored,
  }
}

function valueType(stored: unknown): ValueType {
  return dictEntries(stored) ? 'dict' : storedValueType(stored)
}

const MAX_DEPTH = 8

interface Inside {
  path: string[]
  hints?: string[]
  document: string | null
  block?: string | null
  typed?: boolean
  property: string

  keys: string[]

  label: string
  source: Omit<NonNullable<AutomationHandle['source']>, 'label'>

  place?: ValuePlace
}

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
  for (const [name, stored] of Object.entries(
    pagePropertiesState.pageProperties,
  )) {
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

export function pageExpressionValues(
  forEach: string | null = null,
): ExpressionValues {
  return expressionValues({
    variables: pageVariables(),
    doc: routingState.selectedId ?? '',
    property: (key) => {
      const id = pagePropertyKey(key)
      const shown = pagePropertiesState.userPageProperties.find(
        (property) => property.key === id,
      )
      return { id, name: shown?.name ?? key }
    },
    forEach,
  })
}

function blockLabels(
  sections: readonly PageSectionEntry[],
): Map<string, string> {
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
      section.type !== 'poll' &&
      section.type !== 'recurring'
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
    if (section.type === 'recurring') {
      const ownTitle = section.recurring?.title?.trim() ?? ''
      labels.set(
        section.id,
        short(ownTitle) || heading || `Recurring tasks ${counts[section.type]}`,
      )
      continue
    }
    const kind = section.type === 'table' ? 'Table' : 'Checklist'
    labels.set(section.id, heading || `${kind} ${counts[section.type]}`)
  }
  return labels
}

interface TableColumn {
  id: string
  name: string
  type: ValueType
  field: string
  itemType?: ValueType
}

interface RowCell {
  column: TableColumn
  field: string
  slot: Slot
  stored: unknown
}

interface TableRow {
  rowIndex: number
  id: string
  hint: string
  fields: Record<string, Slot>
  cells: RowCell[]
}

function cellItemType(stored: unknown): ValueType | undefined {
  if (
    !isPlainObject(stored) ||
    stored.type !== 'list' ||
    typeof stored.item_type !== 'string'
  )
    return undefined
  return propertyEntry(stored).itemType
}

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
    const type = tableColumnType(
      typeof column.columnType === 'string' ? column.columnType : 'string',
    )
    const field = identifierFor(name, [...names.values()])
    const inferredItemType =
      type === 'list'
        ? rowBlocks
            .map((row) => cellItemType(row[column.id]))
            .find((item) => item !== undefined)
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
    parsedColumns.push({
      id: column.id,
      name,
      type,
      field,
      itemType: inferredItemType,
    })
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
        column.type === 'list'
          ? (cellItemType(stored) ?? column.itemType)
          : undefined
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

function blockSlot(block: string, name: string, type: ValueType): Slot {
  return { name, block, type }
}

const ENTRY_FIELDS: Readonly<Record<string, Slot>> = {
  checked: { name: 'checked', type: 'boolean' },
  label: { name: 'label', type: 'string' },
}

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

type RecurringTaskFieldKey =
  | 'id'
  | 'block_id'
  | 'title'
  | 'status'
  | 'assignee'
  | 'next_assignee'
  | 'due_at'
  | 'completed_count'
  | 'last_completed_by'
  | 'last_completed_at'
  | 'schedule'
  | 'schedule_mode'
  | 'rotation_mode'
  | 'pool_mode'
  | 'assignees'
  | 'rotate_after'
  | 'history'

const RECURRING_TASK_FIELD_SPECS: ReadonlyArray<{
  key: RecurringTaskFieldKey
  slotName: string
  label: string
  type: ValueType
  item_type?: ValueType
}> = [
  { key: 'title', slotName: 'title', label: 'Title', type: 'string' },
  { key: 'status', slotName: 'status', label: 'Status', type: 'string' },
  { key: 'assignee', slotName: 'assignee', label: 'Assignee', type: 'user' },
  {
    key: 'next_assignee',
    slotName: 'next_assignee',
    label: 'Next assignee',
    type: 'user',
  },
  { key: 'due_at', slotName: 'due_at', label: 'Due at', type: 'string' },
  {
    key: 'completed_count',
    slotName: 'completed_count',
    label: 'Completed count',
    type: 'integer',
  },
  {
    key: 'last_completed_by',
    slotName: 'last_completed_by',
    label: 'Last completed by',
    type: 'user',
  },
  {
    key: 'last_completed_at',
    slotName: 'last_completed_at',
    label: 'Last completed at',
    type: 'string',
  },
  {
    key: 'history',
    slotName: 'history',
    label: 'History',
    type: 'list',
    item_type: 'dict',
  },
  { key: 'schedule', slotName: 'schedule', label: 'Schedule', type: 'dict' },
  {
    key: 'schedule_mode',
    slotName: 'schedule_mode',
    label: 'Schedule mode',
    type: 'string',
  },
  {
    key: 'rotation_mode',
    slotName: 'rotation_mode',
    label: 'Rotation mode',
    type: 'string',
  },
  {
    key: 'pool_mode',
    slotName: 'pool_mode',
    label: 'Pool mode',
    type: 'string',
  },
  {
    key: 'assignees',
    slotName: 'assignees',
    label: 'Assignees',
    type: 'list',
    item_type: 'user',
  },
  {
    key: 'rotate_after',
    slotName: 'rotate_after',
    label: 'Rotate after',
    type: 'integer',
  },
  { key: 'id', slotName: '_task_id', label: 'ID', type: 'string' },
  {
    key: 'block_id',
    slotName: '_recurring_block_id',
    label: 'Block ID',
    type: 'string',
  },
]

const RECURRING_TASK_LIST_FIELDS: Record<string, Slot> = Object.fromEntries(
  RECURRING_TASK_FIELD_SPECS.map((spec) => [
    spec.key,
    {
      name: spec.slotName,
      type: spec.type,
      ...(spec.item_type ? { item_type: spec.item_type } : {}),
    },
  ]),
)

const RECURRING_TASK_FIELD_LABELS: Record<string, string> = Object.fromEntries(
  RECURRING_TASK_FIELD_SPECS.map((spec) => [spec.key, spec.label]),
)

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
  const items = (checklist?.items ?? []).filter((item) => !item.foreign)
  const labels: Record<string, string> = { checked: 'checked', label: 'label' }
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

export function listMembers(list: {
  block: string
  fields: Record<string, Slot>
}): Array<Record<string, Slot>> | null {
  const section = pageSectionsState.pageSections.find(
    (entry) => entry.id === list.block,
  )
  if (section?.type === 'table') {
    const inside = pageDocumentState.snapshot.inside?.[list.block] ?? NO_BLOCKS
    return inside
      .filter((block) => block.type === 'row')
      .map((row) => entryMember(list.fields, row))
  }
  if (section?.type === 'recurring') {
    const inside = pageDocumentState.snapshot.inside?.[list.block] ?? NO_BLOCKS
    return inside
      .filter(isRecurringTaskBlock)
      .map((task) => entryMember(list.fields, task))
  }
  if (section?.type === 'checklist') {
    const fields = Object.entries(list.fields)
    const checklist = blockChecklistForSection(list.block)
    if (checklist && !checklist.entries.view)
      return checklist.entries.blocks
        .filter(isEntryBlock)
        .map((entry) => entryMember(list.fields, entry))
    const items = checklist?.items ?? []
    return items.map((item) =>
      Object.fromEntries(
        fields.map(([field, saved]) => {
          const name =
            field === 'checked'
              ? item.mapping.done
              : field === 'label'
                ? item.mapping.label
                : saved.name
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
      const {
        rows,
        template,
        labels: fieldLabels,
        columns,
      } = tableRows(section.id)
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
            source: {
              kind: 'table',
              label: blockLabel,
              block: section.id,
              fields: fieldLabels,
              columns,
            },
          },
        })
      for (const { rowIndex, id, hint, fields, cells } of rows) {
        const rowName = `Row ${rowIndex + 1}`
        const hints = ['', hint]
        const rowLabel = `${blockLabel} › ${rowName}`
        const rowPath = [...tablePath, rowName]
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
              fields: Object.fromEntries(
                Object.keys(fields).map((field) => [field, fieldLabels[field]]),
              ),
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
      const {
        inPage,
        entries,
        template,
        labels: fieldLabels,
      } = checklistEntries(section.id)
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
              fields: Object.fromEntries(
                Object.keys(template).map((field) => [
                  field,
                  fieldLabels[field],
                ]),
              ),
            },
          },
        })
      for (const { entryIndex, item, fields } of entries) {
        if (!item.loaded) continue
        const entryLabel = `Entry ${entryIndex + 1}`
        const preview = short(richTextToPlainText(item.label).trim())
        const label = `${blockLabel} › ${entryLabel}`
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
              fields: Object.fromEntries(
                Object.keys(fields).map((field) => [field, fieldLabels[field]]),
              ),
            },
          },
        })
        for (const [field, fieldSlot] of Object.entries(fields)) {
          handles.push({
            path: [...checklistPath, entryLabel],
            hints: ['', preview],
            name: fieldLabels[field],
            value: field === 'checked' ? String(item.done) : preview,
            ...(field === 'checked' || field === 'label'
              ? { place: { ...place, field } }
              : {}),
            handle: {
              kind: 'property',
              ...fieldSlot,
              source: {
                kind: 'entry',
                label: `${label} › ${fieldLabels[field]}`,
                block: section.id,
              },
            },
          })
        }
      }
    }
    if (section.type === 'comments') {
      const commentsPath = `Comments: ${blockLabel}`
      const inside =
        pageDocumentState.snapshot.inside?.[section.id] ?? NO_BLOCKS
      const activeCount = inside.filter(
        (child) => child.type === 'comment' && child.deleted !== true,
      ).length
      handles.push({
        path: [],
        name: commentsPath,
        preview: activeCount === 1 ? '1 comment' : `${activeCount} comments`,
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
      const inside =
        pageDocumentState.snapshot.inside?.[section.id] ?? NO_BLOCKS
      const optionBlocks = inside.filter(
        (child) => child.type === 'poll_option',
      )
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
    if (section.type === 'recurring') {
      const recurringPath = [`Recurring tasks: ${blockLabel}`]
      const insideMap = pageDocumentState.snapshot.inside ?? {}
      const inside = insideMap[section.id] ?? NO_BLOCKS
      const taskBlocks = inside.filter(isRecurringTaskBlock)
      const taskCount = taskBlocks.length
      handles.push({
        path: [],
        name: recurringPath[0],
        preview: taskCount === 1 ? '1 task' : `${taskCount} tasks`,
        place: { block: section.id },
        handle: {
          kind: 'list',
          block: section.id,
          in_page: true,
          fields: { ...RECURRING_TASK_LIST_FIELDS },
          source: {
            kind: 'recurring',
            label: blockLabel,
            block: section.id,
            fields: { ...RECURRING_TASK_FIELD_LABELS },
          },
        },
      })
      const nowMs = Date.now()
      for (const taskBlock of taskBlocks) {
        const completions = (insideMap[taskBlock.id] ?? NO_BLOCKS).filter(
          isRecurringCompletionBlock,
        )
        const task = normalizeRecurringTask(taskBlock, completions)
        if (!task) continue
        const evalState = evaluateRecurringTask(
          task,
          nowMs,
          nextRecurringOccurrence,
          documentsState.pageWriters,
          coreLifecycle.getUserDirectory(),
        )
        const taskName = short(task.title)
        const taskLabel = `${blockLabel} › ${taskName}`
        const taskPath = [...recurringPath, taskName]
        const taskFields: Record<string, Slot> = {}
        for (const spec of RECURRING_TASK_FIELD_SPECS) {
          taskFields[spec.key] = {
            name: spec.slotName,
            block: task.id,
            type: spec.type,
            ...(spec.item_type ? { item_type: spec.item_type } : {}),
          }
        }
        const dueIso =
          evalState.dueAtMs !== null
            ? new Date(evalState.dueAtMs).toISOString()
            : ''
        handles.push({
          path: recurringPath,
          name: taskName,
          preview: evalState.status,
          place: { block: section.id, entry: task.id },
          handle: {
            kind: 'object',
            fields: taskFields,
            source: {
              kind: 'recurring_task',
              label: taskLabel,
              block: task.id,
              fields: { ...RECURRING_TASK_FIELD_LABELS },
            },
          },
        })
        for (const spec of RECURRING_TASK_FIELD_SPECS) {
          if (spec.key === 'id' || spec.key === 'block_id') continue
          let fieldValue: string | undefined
          switch (spec.key) {
            case 'status':
              fieldValue = evalState.status
              break
            case 'title':
              fieldValue = taskName
              break
            case 'assignee':
              fieldValue = evalState.currentAssignee ?? undefined
              break
            case 'next_assignee':
              fieldValue = evalState.nextAssignee ?? undefined
              break
            case 'due_at':
              fieldValue = dueIso || undefined
              break
            case 'completed_count':
              fieldValue = String(evalState.completedCount)
              break
            case 'last_completed_by':
              fieldValue = evalState.lastCompletion?.completedBy ?? undefined
              break
            case 'last_completed_at':
              fieldValue = evalState.lastCompletion?.completedAt ?? undefined
              break
            case 'history':
              fieldValue =
                task.completions.length === 1
                  ? '1 completion'
                  : `${task.completions.length} completions`
              break
            case 'schedule':
              fieldValue =
                'every_minutes' in task.schedule
                  ? `every ${task.schedule.every_minutes}m`
                  : `${task.schedule.cron} (${task.schedule.time_zone})`
              break
            case 'schedule_mode':
              fieldValue = task.scheduleMode
              break
            case 'rotation_mode':
              fieldValue = task.rotationMode
              break
            case 'pool_mode':
              fieldValue = task.poolMode
              break
            case 'assignees':
              fieldValue =
                task.assignees.length === 0
                  ? 'all editors'
                  : task.assignees.length === 1
                    ? '1 member'
                    : `${task.assignees.length} members`
              break
            case 'rotate_after':
              fieldValue = String(task.rotateAfter)
              break
          }
          handles.push({
            path: taskPath,
            name: spec.label,
            ...(fieldValue !== undefined ? { value: fieldValue } : {}),
            place: { block: section.id, entry: task.id, field: spec.key },
            handle: {
              kind: 'property',
              ...taskFields[spec.key],
              source: {
                kind: 'recurring_task_field',
                label: `${taskLabel} › ${spec.label}`,
                block: task.id,
              },
            },
          })
        }
      }
    }
  }
  return handles
}
