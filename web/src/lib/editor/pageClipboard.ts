import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  parseChecklistClipboard,
  serializeChecklistClipboard,
  type ChecklistClipboardEntry,
} from './checklistClipboard'
import { clipboardEntryNewBlocks } from './entryLabelXml'
import { inertHtml } from './richText'
import {
  COMMENT_BLOCK_TYPE,
  type CommentReaction,
  type CommentsBlockConfig,
  commentBodyPlainText,
  commentDislikeFieldKey,
  commentLikeFieldKey,
  commentReactionFieldKey,
  extractCommentMentionIds,
  MAX_COMMENT_REACTIONS_PER_COMMENT,
  normalizeCommentBody,
  normalizeReactionEmoji,
  parseCommentsConfig,
} from '@/lib/models/page/comments'
import {
  type EmbedBlockConfig,
  parseEmbedConfig,
} from '@/lib/models/page/embed'
import { type FileBlockConfig, parseFileConfig } from '@/lib/models/page/file'
import { parseImageConfig } from '@/lib/models/page/image'
import {
  linkBlockAlign,
  linkBlockLayout,
  parseLinkValue,
} from '@/lib/models/page/link'
import {
  formatDecimalCoordinates,
  MAP_OBJECT_BLOCK_TYPE,
  type MapDisplayFields,
  readMapCoordinates,
  readMapDisplayFields,
  readMapName,
  remappedMapLinkEnds,
} from '@/lib/models/map/map'
import { type MathBlockConfig, parseMathConfig } from '@/lib/models/page/math'
import {
  POLL_OPTION_BLOCK_TYPE,
  type PollClipboardConfig,
  parsePollConfig,
} from '@/lib/models/page/poll'
import { recurringScheduleSummary } from '@/lib/api/wasmRecurring'
import {
  parseAssigneeGroups,
  parseAssignees,
  parsePoolMode,
  parseRecurringConfig,
  parseRecurringSchedule,
  parseRotateAfter,
  parseRotationMode,
  parseScheduleMode,
  RECURRING_COMPLETION_BLOCK_TYPE,
  RECURRING_TASK_BLOCK_TYPE,
  type RecurringClipboardCompletion,
  type RecurringClipboardConfig,
  type RecurringClipboardTask,
} from '@/lib/models/page/recurring'
import { canvasPlainText, remappedArrowEnds } from '@/lib/models/canvas/canvas'
import {
  type CanvasObjectId,
  type ColumnId,
  type MapObjectId,
  newCanvasObjectId,
  newColumnId,
  newMapObjectId,
  newRowId,
  type SectionId,
  type TableRowKey,
  tryCanvasObjectId,
  tryColumnId,
  tryMapObjectId,
  tryDocumentId,
  trySectionId,
  tryTableRowKey,
  tryUserId,
  type UserId,
  uuidv7,
} from '@/lib/models/ids'
import { tableColumnType } from '@/lib/models/page/properties'
import { tableConfigToBlocks } from '@/lib/models/page/tableView'
import type {
  ImageBlockConfig,
  LinkBlockConfig,
  PageSectionEntry,
  TableSectionConfig,
} from '@/lib/models/types'

export const PAGE_CLIPBOARD_MIME = 'application/x-planrs-page+json'

export const PAGE_COPY_EVENT = 'planrs-copy-range'

export interface PageCopyDetail {
  range: Range
  entries: ChecklistClipboardEntry[]
}

const PAGE_CLIPBOARD_VERSION = 1

type ViewLink = NonNullable<PageSectionEntry['view']>

export interface CanvasClipboardObject {
  id: CanvasObjectId
  type: 'canvas_object' | 'checklist' | 'table'
  fields: Record<string, unknown>
  entries?: ChecklistClipboardEntry[]
  table?: TableSectionConfig
}

export interface CanvasClipboardConfig {
  height?: number
  objects: CanvasClipboardObject[]
}

export const CANVAS_CLIPBOARD_MIME = 'application/x-planrs-canvas+json'

export interface CanvasObjectsClipboardPayload {
  version: 1
  sourceSectionId?: string
  objects: CanvasClipboardObject[]
}

export function serializeCanvasObjectsClipboard(
  objects: readonly CanvasClipboardObject[],
  sourceSectionId?: string,
): string {
  return JSON.stringify({
    version: PAGE_CLIPBOARD_VERSION,
    ...(sourceSectionId ? { sourceSectionId } : {}),
    objects,
  })
}

export function parseCanvasObjectsClipboard(
  raw: string,
): CanvasObjectsClipboardPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.version !== PAGE_CLIPBOARD_VERSION) {
      return null
    }
    const canvas = parseCanvas({ objects: parsed.objects })
    if (!canvas || canvas.objects.length === 0) return null
    return {
      version: 1,
      ...(typeof parsed.sourceSectionId === 'string' &&
      parsed.sourceSectionId !== ''
        ? { sourceSectionId: parsed.sourceSectionId }
        : {}),
      objects: canvas.objects,
    }
  } catch {
    return null
  }
}

export const MAP_CLIPBOARD_MIME = 'application/x-planrs-map+json'

export interface MapClipboardObject {
  id: MapObjectId
  type?: 'map_object' | 'canvas_object' | 'checklist' | 'table'
  fields: Record<string, unknown>
  entries?: ChecklistClipboardEntry[]
  table?: TableSectionConfig
}

export interface MapObjectsClipboardPayload {
  version: 1
  sourceSectionId?: string
  objects: MapClipboardObject[]
}

export function serializeMapObjectsClipboard(
  objects: readonly MapClipboardObject[],
  sourceSectionId?: string,
): string {
  return JSON.stringify({
    version: PAGE_CLIPBOARD_VERSION,
    ...(sourceSectionId ? { sourceSectionId } : {}),
    objects,
  })
}

export function parseMapObjectsClipboard(
  raw: string,
): MapObjectsClipboardPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.version !== PAGE_CLIPBOARD_VERSION) {
      return null
    }
    const map = parseMapClipboard({ objects: parsed.objects })
    if (!map || map.objects.length === 0) return null
    return {
      version: 1,
      ...(typeof parsed.sourceSectionId === 'string' &&
      parsed.sourceSectionId !== ''
        ? { sourceSectionId: parsed.sourceSectionId }
        : {}),
      objects: map.objects,
    }
  } catch {
    return null
  }
}

export interface MapClipboardConfig extends MapDisplayFields {
  height?: number
  objects: MapClipboardObject[]
}

interface CommentClipboardEntry {
  id?: SectionId
  author: UserId
  body: string
  createdAt: string
  editedAt?: string
  resolved?: boolean
  replyTo?: SectionId
  likes?: UserId[]
  dislikes?: UserId[]
  reactions?: CommentReaction[]
}

const MAX_PASTED_COMMENT_VOTE_FIELDS = 900

interface CommentsClipboardConfig {
  config: CommentsBlockConfig
  entries: CommentClipboardEntry[]
}

export type PageClipboardBlock =
  | { type: 'text'; html: string }
  | { type: 'checklist'; entries: ChecklistClipboardEntry[] }
  | { type: 'table'; table: TableSectionConfig }
  | { type: 'view'; view: ViewLink }
  | { type: 'canvas'; canvas: CanvasClipboardConfig }
  | { type: 'image'; image: ImageBlockConfig }
  | { type: 'link'; link: LinkBlockConfig }
  | { type: 'poll'; poll: PollClipboardConfig }
  | { type: 'map'; map: MapClipboardConfig }
  | { type: 'file'; file: FileBlockConfig }
  | { type: 'math'; math: MathBlockConfig }
  | { type: 'embed'; embed: EmbedBlockConfig }
  | { type: 'comments'; comments: CommentsClipboardConfig }
  | { type: 'recurring'; recurring: RecurringClipboardConfig }

interface PageClipboardPayload {
  version: typeof PAGE_CLIPBOARD_VERSION
  blocks: PageClipboardBlock[]
}

export function serializePageClipboard(
  blocks: readonly PageClipboardBlock[],
): string {
  const payload: PageClipboardPayload = {
    version: PAGE_CLIPBOARD_VERSION,
    blocks: [...blocks],
  }
  return JSON.stringify(payload)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTable(value: unknown): TableSectionConfig | null {
  if (!isRecord(value)) return null
  if (!Array.isArray(value.columns) || !Array.isArray(value.rows)) return null
  const columns: TableSectionConfig['columns'] = []
  const columnIds = new Set<string>()
  for (const column of value.columns) {
    if (!isRecord(column)) return null
    const id = tryColumnId(column.id)
    if (!id || typeof column.name !== 'string') return null
    if (typeof column.type !== 'string') return null
    columnIds.add(id)
    columns.push({ id, name: column.name, type: tableColumnType(column.type) })
  }
  const rows: TableSectionConfig['rows'] = []
  for (const row of value.rows) {
    if (!isRecord(row)) return null
    const id = tryTableRowKey(row.id)
    if (!id) return null
    if (row.cells !== undefined && !isRecord(row.cells)) return null
    const cells: Record<string, unknown> = {}
    if (isRecord(row.cells)) {
      for (const [key, cellValue] of Object.entries(row.cells)) {
        if (!tryColumnId(key) || !columnIds.has(key)) return null
        if (cellValue !== undefined) cells[key] = cellValue
      }
    }
    rows.push({ id, cells })
  }
  return { columns, rows }
}

function parseCanvas(value: unknown): CanvasClipboardConfig | null {
  if (!isRecord(value) || !Array.isArray(value.objects)) return null
  const objects: CanvasClipboardObject[] = []
  const seenIds = new Set<string>()
  for (const raw of value.objects) {
    if (!isRecord(raw)) return null
    const id = tryCanvasObjectId(raw.id)
    const type = raw.type
    if (
      !id ||
      seenIds.has(id) ||
      (type !== 'canvas_object' && type !== 'checklist' && type !== 'table') ||
      !isRecord(raw.fields)
    ) {
      return null
    }
    seenIds.add(id)
    let entries: ChecklistClipboardEntry[] | undefined
    if (raw.entries !== undefined) {
      if (!Array.isArray(raw.entries)) return null
      if (!raw.entries.every((item) => isRecord(item))) return null
      if (raw.entries.length > 0) {
        const parsed = parseChecklistClipboard(
          serializeChecklistClipboard(
            raw.entries as unknown as ChecklistClipboardEntry[],
          ),
        )
        entries = parsed ?? []
      } else {
        entries = []
      }
    }
    let table: TableSectionConfig | undefined
    if (raw.table !== undefined) {
      const parsed = parseTable(raw.table)
      if (!parsed) return null
      table = parsed
    }
    const fields: Record<string, unknown> = {}
    for (const [key, fieldValue] of Object.entries(raw.fields)) {
      if (key === '' || key === 'id' || key === 'type' || key === 'parent') {
        continue
      }
      if (fieldValue !== undefined) fields[key] = fieldValue
    }
    objects.push({
      id,
      type,
      fields,
      ...(entries !== undefined ? { entries } : {}),
      ...(table !== undefined ? { table } : {}),
    })
  }
  const height = value.height
  return {
    objects,
    ...(typeof height === 'number' && Number.isFinite(height) && height > 0
      ? { height }
      : {}),
  }
}

function parseMapClipboard(value: unknown): MapClipboardConfig | null {
  if (!isRecord(value) || !Array.isArray(value.objects)) return null
  const objects: MapClipboardObject[] = []
  const seenIds = new Set<string>()
  for (const raw of value.objects) {
    if (!isRecord(raw)) return null
    const id = tryMapObjectId(raw.id)
    if (!id || seenIds.has(id) || !isRecord(raw.fields)) return null
    let type: MapClipboardObject['type']
    if (raw.type !== undefined) {
      if (
        raw.type !== 'map_object' &&
        raw.type !== 'canvas_object' &&
        raw.type !== 'checklist' &&
        raw.type !== 'table'
      ) {
        return null
      }
      type = raw.type
    }
    let entries: ChecklistClipboardEntry[] | undefined
    if (raw.entries !== undefined) {
      if (!Array.isArray(raw.entries)) return null
      if (!raw.entries.every((item) => isRecord(item))) return null
      if (raw.entries.length > 0) {
        const parsed = parseChecklistClipboard(
          serializeChecklistClipboard(
            raw.entries as unknown as ChecklistClipboardEntry[],
          ),
        )
        entries = parsed ?? []
      } else {
        entries = []
      }
    }
    let table: TableSectionConfig | undefined
    if (raw.table !== undefined) {
      const parsed = parseTable(raw.table)
      if (!parsed) return null
      table = parsed
    }
    seenIds.add(id)
    const fields: Record<string, unknown> = {}
    for (const [key, fieldValue] of Object.entries(raw.fields)) {
      if (key === '' || key === 'id' || key === 'type' || key === 'parent') {
        continue
      }
      if (fieldValue !== undefined) fields[key] = fieldValue
    }
    objects.push({
      id,
      ...(type !== undefined ? { type } : {}),
      fields,
      ...(entries !== undefined ? { entries } : {}),
      ...(table !== undefined ? { table } : {}),
    })
  }
  const height = value.height
  const display = readMapDisplayFields(value)
  return {
    objects,
    ...(typeof height === 'number' && Number.isFinite(height) && height > 0
      ? { height }
      : {}),
    ...display,
  }
}

function remapGroupField(raw: unknown, groups: Map<string, string>): unknown {
  if (typeof raw === 'string' && raw !== '') {
    let next = groups.get(raw)
    if (!next) {
      next = uuidv7()
      groups.set(raw, next)
    }
    return next
  }
  if (
    isRecord(raw) &&
    raw.type === 'string' &&
    typeof raw.value === 'string' &&
    raw.value !== ''
  ) {
    let next = groups.get(raw.value)
    if (!next) {
      next = uuidv7()
      groups.set(raw.value, next)
    }
    return { type: 'string', value: next }
  }
  return raw
}

function parsePollClipboard(value: unknown): PollClipboardConfig | null {
  if (!isRecord(value) || !Array.isArray(value.options)) return null
  const poll = parsePollConfig(value.poll)
  if (!poll) return null
  const options: Array<{ label: string }> = []
  for (const option of value.options) {
    if (!isRecord(option) || typeof option.label !== 'string') return null
    options.push({ label: option.label })
  }
  return { poll, options }
}

function parseCommentsClipboard(
  value: unknown,
): CommentsClipboardConfig | null {
  if (!isRecord(value) || !Array.isArray(value.entries)) return null
  const config =
    value.config === undefined ? {} : parseCommentsConfig(value.config)
  if (!config) return null
  const entries: CommentClipboardEntry[] = []
  for (const raw of value.entries) {
    if (!isRecord(raw)) return null
    const author = tryUserId(raw.author)
    const body =
      typeof raw.body === 'string' ? normalizeCommentBody(raw.body) : null
    if (!author || body === null) return null
    if (typeof raw.createdAt !== 'string') return null
    const createdAt = raw.createdAt.trim()
    if (createdAt === '' || Number.isNaN(Date.parse(createdAt))) return null
    let editedAt: string | undefined
    if (raw.editedAt !== undefined) {
      if (typeof raw.editedAt !== 'string') return null
      const trimmedEdit = raw.editedAt.trim()
      if (trimmedEdit === '' || Number.isNaN(Date.parse(trimmedEdit))) {
        return null
      }
      editedAt = trimmedEdit
    }
    const entryId = trySectionId(raw.id) ?? undefined
    const rawReplyTo = trySectionId(raw.replyTo) ?? undefined
    const replyTo =
      rawReplyTo && rawReplyTo !== entryId ? rawReplyTo : undefined
    let voteFieldCount = 0
    let likes: UserId[] | undefined
    if (Array.isArray(raw.likes)) {
      const validLikes = new Set<UserId>()
      for (const item of raw.likes) {
        if (voteFieldCount >= MAX_PASTED_COMMENT_VOTE_FIELDS) break
        const liker = tryUserId(item)
        if (!liker || validLikes.has(liker)) continue
        validLikes.add(liker)
        voteFieldCount += 1
      }
      if (validLikes.size > 0) likes = [...validLikes].sort()
    }
    let dislikes: UserId[] | undefined
    if (Array.isArray(raw.dislikes)) {
      const validDislikes = new Set<UserId>()
      for (const item of raw.dislikes) {
        if (voteFieldCount >= MAX_PASTED_COMMENT_VOTE_FIELDS) break
        const disliker = tryUserId(item)
        if (!disliker || validDislikes.has(disliker)) continue
        validDislikes.add(disliker)
        voteFieldCount += 1
      }
      if (validDislikes.size > 0) dislikes = [...validDislikes].sort()
    }
    let reactions: CommentReaction[] | undefined
    if (Array.isArray(raw.reactions)) {
      const reactionMap = new Map<string, Set<UserId>>()
      for (const item of raw.reactions) {
        if (voteFieldCount >= MAX_PASTED_COMMENT_VOTE_FIELDS) break
        if (
          !isRecord(item) ||
          typeof item.emoji !== 'string' ||
          !Array.isArray(item.users)
        ) {
          continue
        }
        const emoji = normalizeReactionEmoji(item.emoji)
        if (!emoji) continue
        if (
          !reactionMap.has(emoji) &&
          reactionMap.size >= MAX_COMMENT_REACTIONS_PER_COMMENT
        ) {
          continue
        }
        for (const u of item.users) {
          if (voteFieldCount >= MAX_PASTED_COMMENT_VOTE_FIELDS) break
          const uid = tryUserId(u)
          if (!uid) continue
          let set = reactionMap.get(emoji)
          if (!set) {
            if (reactionMap.size >= MAX_COMMENT_REACTIONS_PER_COMMENT) break
            set = new Set<UserId>()
            reactionMap.set(emoji, set)
          }
          if (set.has(uid)) continue
          set.add(uid)
          voteFieldCount += 1
        }
      }
      if (reactionMap.size > 0) {
        reactions = [...reactionMap.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([emoji, users]) => ({ emoji, users: [...users].sort() }))
      }
    }
    entries.push({
      ...(entryId ? { id: entryId } : {}),
      author,
      body,
      createdAt,
      ...(editedAt ? { editedAt } : {}),
      ...(raw.resolved === true ? { resolved: true } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(likes ? { likes } : {}),
      ...(dislikes ? { dislikes } : {}),
      ...(reactions ? { reactions } : {}),
    })
  }
  return { config, entries }
}

function parseRecurringClipboard(
  value: unknown,
): RecurringClipboardConfig | null {
  if (!isRecord(value) || !Array.isArray(value.tasks)) return null
  const config =
    value.config === undefined ? {} : parseRecurringConfig(value.config)
  if (!config) return null
  const tasks: RecurringClipboardTask[] = []
  for (const raw of value.tasks) {
    if (!isRecord(raw) || typeof raw.title !== 'string') return null
    const title = raw.title.trim()
    if (title === '') return null
    const schedule = parseRecurringSchedule(raw.schedule)
    if (!schedule) return null
    const createdAt =
      typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
        ? raw.createdAt.trim()
        : new Date().toISOString()
    const completions: RecurringClipboardCompletion[] = []
    if (Array.isArray(raw.completions)) {
      for (const item of raw.completions) {
        if (!isRecord(item)) continue
        const count = item.count
        const completedBy = tryUserId(item.completedBy)
        const completedAt =
          typeof item.completedAt === 'string' &&
          !Number.isNaN(Date.parse(item.completedAt))
            ? item.completedAt.trim()
            : null
        if (
          typeof count !== 'number' ||
          !Number.isInteger(count) ||
          count < 1 ||
          !completedBy ||
          !completedAt
        ) {
          continue
        }
        const scheduledFor =
          typeof item.scheduledFor === 'string' &&
          !Number.isNaN(Date.parse(item.scheduledFor))
            ? item.scheduledFor.trim()
            : undefined
        completions.push({
          count,
          completedBy,
          completedAt,
          ...(scheduledFor ? { scheduledFor } : {}),
        })
      }
    }
    const rotationSeed =
      typeof raw.rotationSeed === 'number' &&
      Number.isInteger(raw.rotationSeed) &&
      raw.rotationSeed >= 0
        ? raw.rotationSeed
        : 0
    const nextDueAt =
      typeof raw.nextDueAt === 'string' && !Number.isNaN(Date.parse(raw.nextDueAt))
        ? raw.nextDueAt.trim()
        : undefined
    const nextDueCount =
      nextDueAt &&
      typeof raw.nextDueCount === 'number' &&
      Number.isInteger(raw.nextDueCount) &&
      raw.nextDueCount >= 1
        ? raw.nextDueCount
        : nextDueAt
          ? 1
          : undefined
    const nextAssignee = tryUserId(raw.nextAssignee) ?? undefined
    const nextAssigneeCount =
      nextAssignee &&
      typeof raw.nextAssigneeCount === 'number' &&
      Number.isInteger(raw.nextAssigneeCount) &&
      raw.nextAssigneeCount >= 1
        ? raw.nextAssigneeCount
        : nextAssignee
          ? 1
          : undefined
    const assigneeGroups = parseAssigneeGroups(raw.assigneeGroups)
    tasks.push({
      title,
      schedule,
      scheduleMode: parseScheduleMode(raw.scheduleMode),
      rotationMode: parseRotationMode(raw.rotationMode),
      ...(raw.poolMode === 'exclude'
        ? { poolMode: parsePoolMode(raw.poolMode) }
        : {}),
      assignees: parseAssignees(raw.assignees),
      ...(assigneeGroups.length > 0 ? { assigneeGroups } : {}),
      rotateAfter: parseRotateAfter(raw.rotateAfter),
      rotationSeed,
      createdAt,
      ...(nextDueAt ? { nextDueAt, nextDueCount } : {}),
      ...(nextAssignee ? { nextAssignee, nextAssigneeCount } : {}),
      completions,
    })
  }
  return { config, tasks }
}

const DROPPED = Symbol('dropped')

function parseBlock(
  value: unknown,
): PageClipboardBlock | typeof DROPPED | null {
  if (!isRecord(value)) return null
  if (value.type === 'text') {
    return typeof value.html === 'string'
      ? { type: 'text', html: value.html }
      : null
  }
  if (value.type === 'checklist') {
    if (!Array.isArray(value.entries)) return null
    const entries = parseChecklistClipboard(
      serializeChecklistClipboard(value.entries as ChecklistClipboardEntry[]),
    )
    return entries ? { type: 'checklist', entries } : null
  }
  if (value.type === 'table') {
    const table = parseTable(value.table)
    return table ? { type: 'table', table } : null
  }
  if (value.type === 'canvas') {
    const canvas = parseCanvas(value.canvas)
    return canvas ? { type: 'canvas', canvas } : null
  }
  if (value.type === 'view') {
    if (!isRecord(value.view)) return null
    const ref = tryDocumentId(value.view.$ref)
    const block = trySectionId(value.view.block)
    if (!ref || !block) return null
    return { type: 'view', view: { $ref: ref, block } }
  }
  if (value.type === 'image') {
    const image = parseImageConfig(value.image)
    return image ? { type: 'image', image } : DROPPED
  }
  if (value.type === 'link') {
    const link = linkBlockConfig(value.link)
    return link ? { type: 'link', link } : DROPPED
  }
  if (value.type === 'poll') {
    const poll = parsePollClipboard(value.poll)
    return poll ? { type: 'poll', poll } : DROPPED
  }
  if (value.type === 'map') {
    const map = parseMapClipboard(value.map)
    return map ? { type: 'map', map } : DROPPED
  }
  if (value.type === 'file') {
    const file = parseFileConfig(value.file)
    return file && tryDocumentId(file.blob) ? { type: 'file', file } : DROPPED
  }
  if (value.type === 'math') {
    const math = parseMathConfig(value.math)
    return math ? { type: 'math', math } : DROPPED
  }
  if (value.type === 'embed') {
    const embed = parseEmbedConfig(value.embed)
    return embed ? { type: 'embed', embed } : DROPPED
  }
  if (value.type === 'comments') {
    const comments = parseCommentsClipboard(value.comments)
    return comments ? { type: 'comments', comments } : DROPPED
  }
  if (value.type === 'recurring') {
    const recurring = parseRecurringClipboard(value.recurring)
    return recurring ? { type: 'recurring', recurring } : DROPPED
  }
  return null
}

function linkBlockConfig(value: unknown): LinkBlockConfig | null {
  const link = parseLinkValue(value)
  if (!link) return null
  const config: LinkBlockConfig = link.preview
    ? { href: link.href, preview: link.preview }
    : { href: link.href }
  if (link.label) config.label = link.label
  if (linkBlockLayout(value) === 'stacked') config.layout = 'stacked'
  const align = linkBlockAlign(value)
  if (align !== 'left') config.align = align
  return config
}

export function parsePageClipboard(raw: string): PageClipboardBlock[] | null {
  if (raw === '') return null
  try {
    const payload = JSON.parse(raw) as unknown
    if (!isRecord(payload) || payload.version !== PAGE_CLIPBOARD_VERSION) {
      return null
    }
    if (!Array.isArray(payload.blocks) || payload.blocks.length === 0) {
      return null
    }
    const blocks: PageClipboardBlock[] = []
    for (const entry of payload.blocks) {
      const block = parseBlock(entry)
      if (!block) return null
      if (block !== DROPPED) blocks.push(block)
    }
    return blocks.length > 0 ? blocks : null
  } catch {
    return null
  }
}

export function pageClipboardHasStructure(
  blocks: readonly PageClipboardBlock[],
): boolean {
  return blocks.length > 1 || blocks.some((block) => block.type !== 'text')
}

function htmlToText(html: string): string {
  const host = inertHtml(html)
  const parts: string[] = []
  for (const child of host.children) {
    const text = (child.textContent ?? '').trim()
    if (text !== '') parts.push(text)
  }
  if (parts.length > 0) return parts.join('\n')
  return (host.textContent ?? '').trim()
}

export function pageClipboardText(
  blocks: readonly PageClipboardBlock[],
  rendered: (index: number) => string = () => '',
): string {
  return blocks
    .map((block, index) => {
      if (block.type === 'text') return htmlToText(block.html)
      if (block.type === 'checklist') {
        return block.entries.map((entry) => entry.text).join('\n')
      }
      if (block.type === 'link') return block.link.href
      if (block.type === 'poll') {
        return [
          block.poll.poll.question.trim(),
          ...block.poll.options.map((option) => option.label.trim()),
        ]
          .filter((line) => line !== '')
          .join('\n')
      }
      if (block.type === 'map') {
        const lines: string[] = []
        for (const object of block.map.objects) {
          if (
            object.type === 'canvas_object' ||
            object.type === 'checklist' ||
            object.type === 'table'
          ) {
            if (
              typeof object.fields.title === 'string' &&
              object.fields.title.trim() !== ''
            ) {
              lines.push(object.fields.title.trim())
            }
            const text = canvasPlainText(object.fields.text).trim()
            if (text !== '') lines.push(text)
            if (object.entries) {
              for (const entry of object.entries) {
                if (entry.text.trim() !== '') lines.push(entry.text.trim())
              }
            }
            continue
          }
          const kindRaw = object.fields.kind
          const kind =
            kindRaw && typeof kindRaw === 'object'
              ? (kindRaw as { value?: unknown }).value
              : kindRaw
          if (kind === 'link') continue
          const name = readMapName(object.fields.name) ?? ''
          const coords = readMapCoordinates(object.fields.coordinates)
          const formatted = coords
            ? formatDecimalCoordinates(coords.lat, coords.lng)
            : ''
          if (name && formatted) lines.push(`${name} (${formatted})`)
          else if (name) lines.push(name)
          else if (formatted) lines.push(formatted)
        }
        return lines.join('\n')
      }
      if (block.type === 'file') return block.file.name
      if (block.type === 'math') return block.math.latex
      if (block.type === 'embed') return block.embed.url
      if (block.type === 'comments') {
        return [
          block.comments.config.title?.trim() ?? '',
          ...block.comments.entries.map((entry) =>
            commentBodyPlainText(entry.body),
          ),
        ]
          .filter((line) => line !== '')
          .join('\n')
      }
      if (block.type === 'recurring') {
        return [
          block.recurring.config.title?.trim() ?? '',
          ...block.recurring.tasks.map(
            (task) => `${task.title} (${recurringScheduleSummary(task.schedule)})`,
          ),
        ]
          .filter((line) => line !== '')
          .join('\n')
      }
      return rendered(index).trim()
    })
    .filter((text) => text !== '')
    .join('\n\n')
}

function escapeAttribute(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

export function imageClipboardHtml(
  image: ImageBlockConfig,
  src: string,
): string {
  const alt = image.alt?.trim() ? image.alt : 'Image'
  return `<img src="${escapeAttribute(src)}" alt="${escapeAttribute(alt)}">`
}

export interface PageBlockPasteTools {
  newSectionId: () => SectionId

  checklists: boolean

  newColumnId?: () => ColumnId
  newRowId?: () => TableRowKey

  newCanvasObjectId?: () => CanvasObjectId

  newMapObjectId?: () => MapObjectId
}

export interface PastedPageBlocks {
  sections: PageSectionEntry[]

  inside: NewPageBlock[]
}

export async function pageSectionsFromClipboard(
  blocks: readonly PageClipboardBlock[],
  tools: PageBlockPasteTools,
): Promise<PastedPageBlocks> {
  const sections: PageSectionEntry[] = []
  const inside: NewPageBlock[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      sections.push({
        id: tools.newSectionId(),
        type: 'text',
        value: block.html,
      })
      continue
    }
    if (block.type === 'view') {
      sections.push({
        id: tools.newSectionId(),
        type: 'view',
        view: { ...block.view },
      })
      continue
    }
    if (block.type === 'table') {
      const id = tools.newSectionId()
      sections.push({ id, type: 'table' })
      inside.push(
        ...tableConfigToBlocks(block.table, id, {
          column: tools.newColumnId ?? newColumnId,
          row: tools.newRowId ?? newRowId,
        }),
      )
      continue
    }
    if (block.type === 'image') {
      sections.push({
        id: tools.newSectionId(),
        type: 'image',
        image: { ...block.image },
      })
      continue
    }
    if (block.type === 'link') {
      sections.push({
        id: tools.newSectionId(),
        type: 'link',
        link: { ...block.link },
      })
      continue
    }
    if (block.type === 'poll') {
      const id = tools.newSectionId()
      sections.push({
        id,
        type: 'poll',
        poll: {
          ...block.poll.poll,
          ...(block.poll.poll.deadlineRef
            ? { deadlineRef: { ...block.poll.poll.deadlineRef } }
            : {}),
        },
      })
      for (const option of block.poll.options) {
        inside.push({
          block: {
            id: tools.newSectionId(),
            type: POLL_OPTION_BLOCK_TYPE,
            label: option.label,
          },
          parent: id,
        })
      }
      continue
    }
    if (block.type === 'map') {
      const id = tools.newSectionId()
      const makeObjectId = tools.newMapObjectId ?? newMapObjectId
      const makeCanvasId = tools.newCanvasObjectId ?? newCanvasObjectId
      const idMap = new Map<string, string>()
      for (const object of block.map.objects) {
        const isCanvasType =
          object.type === 'canvas_object' ||
          object.type === 'checklist' ||
          object.type === 'table'
        idMap.set(
          object.id,
          isCanvasType ? makeCanvasId() : makeObjectId(),
        )
      }
      const groupMap = new Map<string, string>()
      const display = readMapDisplayFields(
        block.map as unknown as Record<string, unknown>,
      )
      sections.push({
        id,
        type: 'map',
        ...(block.map.height !== undefined ? { height: block.map.height } : {}),
        ...display,
      })
      for (const object of block.map.objects) {
        const blockType = object.type ?? MAP_OBJECT_BLOCK_TYPE
        const copyId = idMap.get(object.id) ?? makeObjectId()
        const copiedFields: Record<string, unknown> = structuredClone(
          object.fields,
        )
        if (blockType === MAP_OBJECT_BLOCK_TYPE) {
          Object.assign(
            copiedFields,
            remappedMapLinkEnds(
              copiedFields,
              (end) => idMap.get(end) as MapObjectId | undefined,
            ),
          )
        } else {
          Object.assign(
            copiedFields,
            remappedArrowEnds(
              copiedFields,
              (end) => idMap.get(end) as CanvasObjectId | undefined,
            ),
          )
        }
        if ('group' in copiedFields) {
          copiedFields.group = remapGroupField(copiedFields.group, groupMap)
        }
        inside.push({
          block: {
            id: copyId,
            type: blockType,
            ...copiedFields,
          },
          parent: id,
        })
        if (
          blockType === 'checklist' &&
          object.entries &&
          object.entries.length > 0
        ) {
          const entries = clipboardEntryNewBlocks(
            object.entries,
            tools.newSectionId,
            { normalize: true },
          )
          inside.push(...entries.map((entry) => ({ ...entry, parent: copyId })))
        }
        if (blockType === 'table' && object.table) {
          inside.push(
            ...tableConfigToBlocks(object.table, copyId, {
              column: tools.newColumnId ?? newColumnId,
              row: tools.newRowId ?? newRowId,
            }),
          )
        }
      }
      continue
    }
    if (block.type === 'file') {
      sections.push({
        id: tools.newSectionId(),
        type: 'file',
        file: { ...block.file },
      })
      continue
    }
    if (block.type === 'math') {
      sections.push({
        id: tools.newSectionId(),
        type: 'math',
        math: { ...block.math },
      })
      continue
    }
    if (block.type === 'embed') {
      sections.push({
        id: tools.newSectionId(),
        type: 'embed',
        embed: { ...block.embed },
      })
      continue
    }
    if (block.type === 'comments') {
      const id = tools.newSectionId()
      sections.push({
        id,
        type: 'comments',
        comments: { ...block.comments.config },
      })
      const idMap = new Map<SectionId, SectionId>()
      const allocatedIds = block.comments.entries.map((entry) => {
        const freshId = tools.newSectionId()
        if (entry.id) idMap.set(entry.id, freshId)
        return freshId
      })
      block.comments.entries.forEach((entry, index) => {
        const freshId = allocatedIds[index] ?? tools.newSectionId()
        const remappedReplyTo =
          entry.replyTo !== undefined ? idMap.get(entry.replyTo) : undefined
        const mentionIds = extractCommentMentionIds(entry.body)
        const extraFields: Record<string, unknown> = {}
        for (const liker of entry.likes ?? []) {
          extraFields[commentLikeFieldKey(liker)] = true
        }
        for (const disliker of entry.dislikes ?? []) {
          extraFields[commentDislikeFieldKey(disliker)] = true
        }
        for (const reaction of entry.reactions ?? []) {
          for (const reactor of reaction.users) {
            extraFields[commentReactionFieldKey(reaction.emoji, reactor)] = true
          }
        }
        inside.push({
          block: {
            id: freshId,
            type: COMMENT_BLOCK_TYPE,
            author: entry.author,
            body: entry.body,
            createdAt: entry.createdAt,
            ...(entry.editedAt ? { editedAt: entry.editedAt } : {}),
            ...(entry.resolved ? { resolved: true } : {}),
            ...(remappedReplyTo ? { replyTo: remappedReplyTo } : {}),
            ...(mentionIds.length > 0
              ? { mentions: mentionIds.map((uid) => ({ $user: uid })) }
              : {}),
            ...extraFields,
          },
          parent: id,
        })
      })
      continue
    }
    if (block.type === 'recurring') {
      const id = tools.newSectionId()
      sections.push({
        id,
        type: 'recurring',
        recurring: { ...block.recurring.config },
      })
      for (const task of block.recurring.tasks) {
        const taskId = tools.newSectionId()
        inside.push({
          block: {
            id: taskId,
            type: RECURRING_TASK_BLOCK_TYPE,
            title: task.title,
            schedule: { ...task.schedule },
            scheduleMode: task.scheduleMode,
            rotationMode: task.rotationMode,
            ...(task.poolMode === 'exclude' ? { poolMode: task.poolMode } : {}),
            assignees: [...task.assignees],
            ...(task.assigneeGroups && task.assigneeGroups.length > 0
              ? { assigneeGroups: [...task.assigneeGroups] }
              : {}),
            rotateAfter: task.rotateAfter,
            rotationSeed: task.rotationSeed,
            createdAt: task.createdAt,
            ...(task.nextDueAt
              ? {
                  nextDueAt: task.nextDueAt,
                  nextDueCount: task.nextDueCount ?? 1,
                }
              : {}),
            ...(task.nextAssignee
              ? {
                  nextAssignee: task.nextAssignee,
                  nextAssigneeCount: task.nextAssigneeCount ?? 1,
                }
              : {}),
          },
          parent: id,
        })
        for (const completion of task.completions) {
          inside.push({
            block: {
              id: tools.newSectionId(),
              type: RECURRING_COMPLETION_BLOCK_TYPE,
              count: completion.count,
              completedBy: completion.completedBy,
              completedAt: completion.completedAt,
              ...(completion.scheduledFor
                ? { scheduledFor: completion.scheduledFor }
                : {}),
            },
            parent: taskId,
          })
        }
      }
      continue
    }
    if (block.type === 'canvas') {
      const id = tools.newSectionId()
      const makeObjectId = tools.newCanvasObjectId ?? newCanvasObjectId
      const idMap = new Map<CanvasObjectId, CanvasObjectId>()
      for (const object of block.canvas.objects) {
        idMap.set(object.id, makeObjectId())
      }
      const groupMap = new Map<string, string>()
      sections.push({
        id,
        type: 'canvas',
        ...(block.canvas.height !== undefined
          ? { height: block.canvas.height }
          : {}),
      })
      for (const object of block.canvas.objects) {
        const copyId = idMap.get(object.id) ?? makeObjectId()
        const copiedFields: Record<string, unknown> = structuredClone(
          object.fields,
        )
        Object.assign(
          copiedFields,
          remappedArrowEnds(copiedFields, (end) => idMap.get(end)),
        )
        if ('group' in copiedFields) {
          copiedFields.group = remapGroupField(copiedFields.group, groupMap)
        }
        inside.push({
          block: {
            id: copyId,
            type: object.type,
            ...copiedFields,
          },
          parent: id,
        })
        if (
          object.type === 'checklist' &&
          object.entries &&
          object.entries.length > 0
        ) {
          const entries = clipboardEntryNewBlocks(
            object.entries,
            tools.newSectionId,
            { normalize: true },
          )
          inside.push(...entries.map((entry) => ({ ...entry, parent: copyId })))
        }
        if (object.type === 'table' && object.table) {
          inside.push(
            ...tableConfigToBlocks(object.table, copyId, {
              column: tools.newColumnId ?? newColumnId,
              row: tools.newRowId ?? newRowId,
            }),
          )
        }
      }
      continue
    }
    if (!tools.checklists) continue
    const id = tools.newSectionId()
    const entries = clipboardEntryNewBlocks(block.entries, tools.newSectionId, {
      normalize: true,
    })
    if (entries.length === 0) continue
    sections.push({ id, type: 'checklist' })
    inside.push(...entries.map((entry) => ({ ...entry, parent: id })))
  }
  return { sections, inside }
}
