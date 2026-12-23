import {
  type SectionId,
  trySectionId,
  tryUserId,
  type UserId,
} from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'

export const COMMENT_BLOCK_TYPE = 'comment'

const COMMENT_LIKE_FIELD_PREFIX = 'like:'

const COMMENT_DISLIKE_FIELD_PREFIX = 'dislike:'

const COMMENT_REACTION_FIELD_PREFIX = 'react:'

export const MAX_COMMENT_LENGTH = 4000

export const MAX_COMMENT_HTML_LENGTH = 32_000

export const MAX_COMMENTS_TITLE_LENGTH = 120

export const MAX_COMMENT_REACTIONS_PER_COMMENT = 20

export interface CommentsBlockConfig {
  title?: string
}

export interface CommentReaction {
  emoji: string
  users: UserId[]
}

export interface CommentEntryState {
  id: SectionId
  author: UserId
  body: string
  createdAt: string
  editedAt?: string
  resolved?: boolean
  replyTo?: SectionId
  likes: UserId[]
  dislikes: UserId[]
  reactions: CommentReaction[]
}

export interface CommentThread {
  comment: CommentEntryState
  replies: CommentEntryState[]
}

const HTML_TAG_RE = /<[a-z][\s\S]*>/i
const INVALID_EMOJI_CHARS_RE = /[|:\s]|\p{Cc}/u
let graphemeSegmenter: Intl.Segmenter | null | undefined

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (graphemeSegmenter === undefined) {
    graphemeSegmenter =
      typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null
  }
  return graphemeSegmenter
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || Number.isNaN(Date.parse(trimmed))) return null
  return trimmed
}

function parseInertHtml(value: string): HTMLElement | null {
  if (typeof DOMParser === 'undefined') return null
  return new DOMParser().parseFromString(value, 'text/html').body
}

function stripHtmlTags(html: string): string {
  let out = ''
  let inTag = false
  let quote = ''
  for (let i = 0; i < html.length; i += 1) {
    const ch = html[i] ?? ''
    if (inTag) {
      if (quote !== '') {
        if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        inTag = false
      }
    } else if (ch === '<') {
      inTag = true
      quote = ''
    } else if (ch !== '>') {
      out += ch
    }
  }
  return out.trim()
}

export function commentLikeFieldKey(userId: UserId): string {
  return `${COMMENT_LIKE_FIELD_PREFIX}${userId}`
}

export function commentDislikeFieldKey(userId: UserId): string {
  return `${COMMENT_DISLIKE_FIELD_PREFIX}${userId}`
}

export function commentReactionFieldKey(emoji: string, userId: UserId): string {
  return `${COMMENT_REACTION_FIELD_PREFIX}${emoji}:${userId}`
}

export function normalizeReactionEmoji(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 32) return null
  if (INVALID_EMOJI_CHARS_RE.test(trimmed)) return null
  const segmenter = getGraphemeSegmenter()
  if (segmenter) {
    let count = 0
    for (const _segment of segmenter.segment(trimmed)) {
      count += 1
      if (count > 1) return null
    }
    if (count !== 1) return null
  }
  return trimmed
}

export function commentBodyPlainText(body: string): string {
  if (typeof body !== 'string') return ''
  if (!HTML_TAG_RE.test(body)) return body.trim()
  const root = parseInertHtml(body)
  if (!root) return stripHtmlTags(body)
  return (root.textContent ?? '').trim()
}

export function extractCommentMentionIds(html: string): UserId[] {
  if (
    typeof html !== 'string' ||
    !HTML_TAG_RE.test(html) ||
    !html.includes('data-user-id')
  ) {
    return []
  }
  const root = parseInertHtml(html)
  if (!root) return []
  const ids = new Set<UserId>()
  for (const el of root.querySelectorAll('[data-user-id]')) {
    const id = tryUserId(el.getAttribute('data-user-id'))
    if (id) ids.add(id)
  }
  return [...ids].sort()
}

export function parseCommentsConfig(
  raw: unknown,
): CommentsBlockConfig | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.title !== 'string') return {}
  const trimmed = raw.title.trim()
  if (trimmed === '') return {}
  const title =
    trimmed.length > MAX_COMMENTS_TITLE_LENGTH
      ? Array.from(trimmed).slice(0, MAX_COMMENTS_TITLE_LENGTH).join('').trim()
      : trimmed
  return title === '' ? {} : { title }
}

export function normalizeCommentsConfigForWrite(
  raw: CommentsBlockConfig,
): CommentsBlockConfig | null {
  if (raw.title === undefined) return {}
  if (typeof raw.title !== 'string') return {}
  const trimmed = raw.title.trim()
  if (trimmed === '') return {}
  if (trimmed.length > MAX_COMMENTS_TITLE_LENGTH) return null
  return { title: trimmed }
}

export function normalizeCommentBody(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_COMMENT_HTML_LENGTH) return null
  if (HTML_TAG_RE.test(trimmed)) {
    const root = parseInertHtml(trimmed)
    const plain = root
      ? (root.textContent ?? '').trim()
      : stripHtmlTags(trimmed)
    const hasEmbedded = Boolean(root?.querySelector('hr, img'))
    if (plain === '' && !hasEmbedded) return null
    if (plain.length > MAX_COMMENT_LENGTH) return null
    return trimmed
  }
  if (trimmed.length > MAX_COMMENT_LENGTH) return null
  return trimmed
}

export function isCommentBlock(block: CoreBlock): boolean {
  return block.type === COMMENT_BLOCK_TYPE
}

export function normalizeComment(block: CoreBlock): CommentEntryState | null {
  if (!isCommentBlock(block)) return null
  const id = trySectionId(block.id)
  if (!id) return null
  const author = tryUserId(block.author)
  if (!author) return null
  if (typeof block.body !== 'string' || block.body.trim() === '') return null
  const createdAt = validTimestamp(block.createdAt)
  if (!createdAt) return null
  const editedAt = validTimestamp(block.editedAt)
  const rawReplyTo = trySectionId(block.replyTo)
  const replyTo = rawReplyTo && rawReplyTo !== id ? rawReplyTo : undefined

  const likeSet = new Set<UserId>()
  const dislikeSet = new Set<UserId>()
  const reactionMap = new Map<string, Set<UserId>>()

  for (const [key, value] of Object.entries(block)) {
    if (value !== true) continue
    if (key.startsWith(COMMENT_LIKE_FIELD_PREFIX)) {
      const liker = tryUserId(key.slice(COMMENT_LIKE_FIELD_PREFIX.length))
      if (liker) likeSet.add(liker)
      continue
    }
    if (key.startsWith(COMMENT_DISLIKE_FIELD_PREFIX)) {
      const disliker = tryUserId(key.slice(COMMENT_DISLIKE_FIELD_PREFIX.length))
      if (disliker) dislikeSet.add(disliker)
      continue
    }
    if (key.startsWith(COMMENT_REACTION_FIELD_PREFIX)) {
      const rest = key.slice(COMMENT_REACTION_FIELD_PREFIX.length)
      const sep = rest.indexOf(':')
      if (sep <= 0) continue
      const emoji = normalizeReactionEmoji(rest.slice(0, sep))
      const reactor = tryUserId(rest.slice(sep + 1))
      if (!emoji || !reactor) continue
      let users = reactionMap.get(emoji)
      if (!users) {
        users = new Set<UserId>()
        reactionMap.set(emoji, users)
      }
      users.add(reactor)
    }
  }

  const likes = [...likeSet].sort()
  const dislikes = [...dislikeSet].sort()
  const reactions: CommentReaction[] = [...reactionMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([emoji, users]) => ({ emoji, users: [...users].sort() }))

  return {
    id,
    author,
    body: block.body,
    createdAt,
    ...(editedAt ? { editedAt } : {}),
    ...(block.resolved === true ? { resolved: true } : {}),
    ...(replyTo ? { replyTo } : {}),
    likes,
    dislikes,
    reactions,
  }
}

export function commentsFromBlocks(
  blocks: readonly CoreBlock[],
): CommentEntryState[] {
  const entries: Array<{
    comment: CommentEntryState
    ts: number
    index: number
  }> = []
  for (let index = 0; index < blocks.length; index += 1) {
    const raw = blocks[index]
    if (!raw) continue
    const comment = normalizeComment(raw)
    if (!comment) continue
    entries.push({ comment, ts: Date.parse(comment.createdAt), index })
  }
  entries.sort((left, right) => left.ts - right.ts || left.index - right.index)
  return entries.map((entry) => entry.comment)
}

export function commentThreads(
  comments: readonly CommentEntryState[],
): CommentThread[] {
  const byId = new Map<SectionId, CommentEntryState>()
  for (const comment of comments) byId.set(comment.id, comment)

  const resolveRootId = (comment: CommentEntryState): SectionId | null => {
    if (!comment.replyTo) return null
    let current: CommentEntryState | undefined = byId.get(comment.replyTo)
    if (!current) return null
    const visited = new Set<SectionId>([comment.id])
    while (current.replyTo && !visited.has(current.id)) {
      visited.add(current.id)
      const parent = byId.get(current.replyTo)
      if (!parent) break
      current = parent
    }
    return current.id === comment.id ? null : current.id
  }

  const threads: CommentThread[] = []
  const threadById = new Map<SectionId, CommentThread>()
  const pendingReplies: Array<{
    parentId: SectionId
    reply: CommentEntryState
  }> = []

  for (const comment of comments) {
    const rootId = resolveRootId(comment)
    if (rootId === null) {
      const thread: CommentThread = { comment, replies: [] }
      threads.push(thread)
      threadById.set(comment.id, thread)
    } else {
      pendingReplies.push({ parentId: rootId, reply: comment })
    }
  }

  for (const { parentId, reply } of pendingReplies) {
    const parentThread = threadById.get(parentId)
    if (parentThread) {
      parentThread.replies.push(reply)
    } else {
      const promoted: CommentThread = { comment: reply, replies: [] }
      threads.push(promoted)
      threadById.set(reply.id, promoted)
    }
  }

  return threads
}

const relativeFormatter =
  typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function'
    ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
    : null

const sameYearDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
})

const otherYearDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})

const fullDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

export function formatCommentTime(
  iso: string,
  now: number = Date.now(),
): string {
  const timestamp = Date.parse(iso)
  if (Number.isNaN(timestamp)) return ''
  const diffMs = timestamp - now
  const absSeconds = Math.abs(diffMs) / 1000

  if (absSeconds < 45) return 'Just now'

  const absMinutes = Math.round(absSeconds / 60)
  if (absMinutes < 60 && relativeFormatter) {
    const minutes = Math.round(diffMs / 60_000) || (diffMs <= 0 ? -1 : 1)
    return relativeFormatter.format(minutes, 'minute')
  }

  const absHours = Math.round(absSeconds / 3600)
  if (absHours < 24 && relativeFormatter) {
    const hours = Math.round(diffMs / 3_600_000) || (diffMs <= 0 ? -1 : 1)
    return relativeFormatter.format(hours, 'hour')
  }

  const absDays = Math.round(absSeconds / 86_400)
  if (absDays < 7 && relativeFormatter) {
    const days = Math.round(diffMs / 86_400_000) || (diffMs <= 0 ? -1 : 1)
    return relativeFormatter.format(days, 'day')
  }

  const date = new Date(timestamp)
  const referenceYear = new Date(now).getFullYear()
  return date.getFullYear() === referenceYear
    ? sameYearDateFormatter.format(date)
    : otherYearDateFormatter.format(date)
}

export function formatCommentFullTime(iso: string): string {
  const timestamp = Date.parse(iso)
  if (Number.isNaN(timestamp)) return ''
  return fullDateTimeFormatter.format(new Date(timestamp))
}
