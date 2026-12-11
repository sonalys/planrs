import {
  type SectionId,
  trySectionId,
  tryUserId,
  type UserId,
} from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'

/**
 * Child block type storing a single comment inside a `comments` block
 * (DR-0099, FR-COMMENT-004).
 */
export const COMMENT_BLOCK_TYPE = 'comment'

/** Field key prefix for per-user comment likes in `map:fields` (FR-COMMENT-018). */
const COMMENT_LIKE_FIELD_PREFIX = 'like:'

/** Field key prefix for per-user comment dislikes in `map:fields` (FR-COMMENT-018). */
const COMMENT_DISLIKE_FIELD_PREFIX = 'dislike:'

/** Field key prefix for per-(emoji, user) comment reactions in `map:fields` (FR-COMMENT-019). */
const COMMENT_REACTION_FIELD_PREFIX = 'react:'

/** Maximum plain-text character length of a comment body (FR-COMMENT-008, FR-COMMENT-015). */
export const MAX_COMMENT_LENGTH = 4000

/** Maximum HTML character length of a rich-text comment body (FR-COMMENT-015). */
export const MAX_COMMENT_HTML_LENGTH = 32_000

/** Maximum character length of a comments section title (FR-COMMENT-002). */
export const MAX_COMMENTS_TITLE_LENGTH = 120

/** Maximum number of distinct active reaction emojis per comment (FR-COMMENT-019). */
export const MAX_COMMENT_REACTIONS_PER_COMMENT = 20

/** Section metadata stored under key `comments` in `map:blocks` (DR-0099). */
export interface CommentsBlockConfig {
  title?: string
}

/** Aggregated emoji reaction on a comment or reply (FR-COMMENT-019). */
export interface CommentReaction {
  emoji: string
  users: UserId[]
}

/** Normalized state of one child `comment` block (DR-0099, FR-COMMENT-004). */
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

/** A top-level comment grouped with its chronological 1-level replies (FR-COMMENT-016). */
export interface CommentThread {
  comment: CommentEntryState
  replies: CommentEntryState[]
}

const HTML_TAG_RE = /<[a-z][\s\S]*>/i
const INVALID_EMOJI_CHARS_RE = /[|:\s]|\p{Cc}/u
const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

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

/** Field key storing `userId`'s like on a comment block (`like:<userId>`). */
export function commentLikeFieldKey(userId: UserId): string {
  return `${COMMENT_LIKE_FIELD_PREFIX}${userId}`
}

/** Field key storing `userId`'s dislike on a comment block (`dislike:<userId>`). */
export function commentDislikeFieldKey(userId: UserId): string {
  return `${COMMENT_DISLIKE_FIELD_PREFIX}${userId}`
}

/** Field key storing `userId`'s emoji reaction (`react:<emoji>:<userId>`). */
export function commentReactionFieldKey(emoji: string, userId: UserId): string {
  return `${COMMENT_REACTION_FIELD_PREFIX}${emoji}:${userId}`
}

/**
 * Validates and normalizes an emoji reaction (`FR-COMMENT-019`): must be a
 * single non-empty grapheme cluster of at most 32 UTF-16 code units containing
 * no `|`, `:`, whitespace, or control characters.
 */
export function normalizeReactionEmoji(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 32) return null
  if (INVALID_EMOJI_CHARS_RE.test(trimmed)) return null
  if (graphemeSegmenter) {
    let count = 0
    for (const _segment of graphemeSegmenter.segment(trimmed)) {
      count += 1
      if (count > 1) return null
    }
    if (count !== 1) return null
  }
  return trimmed
}

/**
 * Extracts plain text from either plain-text or rich-text HTML comment bodies
 * using inert `DOMParser` parsing with zero live DOM injection.
 */
export function commentBodyPlainText(body: string): string {
  if (typeof body !== 'string') return ''
  if (!HTML_TAG_RE.test(body)) return body.trim()
  const root = parseInertHtml(body)
  if (!root) return body.replace(/<[^>]*>/g, '').trim()
  return (root.textContent ?? '').trim()
}

/**
 * Extracts deduplicated, sorted member `UserId` values from `@` mentions
 * (`[data-user-id]`) inside a rich-text comment body via inert HTML parsing
 * (`FR-COMMENT-017`). Never touches or injects into the live DOM.
 */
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

/**
 * DR-0067 tolerant reader for a `comments` block's stored config
 * (`FR-COMMENT-014`): accepts `{}` or `{ title?: string }`, ignoring malformed
 * or blank titles and capping overlong stored titles without mutating data.
 * Returns `undefined` when `raw` is not a plain object.
 */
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

/**
 * Validates and normalizes an outgoing `CommentsBlockConfig` for writing
 * (`FR-COMMENT-002`). Returns `null` when a non-blank title exceeds
 * `MAX_COMMENTS_TITLE_LENGTH`, `{}` when blank or omitted, or `{ title }`.
 */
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

/**
 * Trims and validates a plain-text or rich-text HTML comment body for posting
 * or editing (`FR-COMMENT-008`, `FR-COMMENT-010`, `FR-COMMENT-015`). Returns
 * `null` when blank, longer than `MAX_COMMENT_LENGTH` plain-text chars, or
 * longer than `MAX_COMMENT_HTML_LENGTH` HTML chars.
 */
export function normalizeCommentBody(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_COMMENT_HTML_LENGTH) return null
  if (HTML_TAG_RE.test(trimmed)) {
    const root = parseInertHtml(trimmed)
    const plain = root
      ? (root.textContent ?? '').trim()
      : trimmed.replace(/<[^>]*>/g, '').trim()
    const hasEmbedded = Boolean(root?.querySelector('hr, img'))
    if (plain === '' && !hasEmbedded) return null
    if (plain.length > MAX_COMMENT_LENGTH) return null
    return trimmed
  }
  if (trimmed.length > MAX_COMMENT_LENGTH) return null
  return trimmed
}

/** Whether `block`, a child block inside a `comments` block, is a `comment`. */
export function isCommentBlock(block: CoreBlock): boolean {
  return block.type === COMMENT_BLOCK_TYPE
}

/**
 * DR-0067 tolerant reader for one child `comment` block (`FR-COMMENT-014`,
 * `FR-COMMENT-016`, `FR-COMMENT-018`, `FR-COMMENT-019`): returns `null` if the
 * block is not a `comment` or lacks a valid UUID `id`, valid UUID `author`,
 * non-empty string `body`, or parseable `createdAt`. Extracts optional
 * `editedAt`, `resolved`, `replyTo`, sorted unique `likes`, and stably ordered
 * `reactions` without mutating stored data.
 */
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

/**
 * Extracts and orders valid comments from child `CoreBlock` records
 * (`FR-COMMENT-005`, `FR-COMMENT-014`): chronological by `createdAt` (oldest
 * first) with stable fallback to CRDT display order when timestamps tie.
 */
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

/**
 * Groups chronologically ordered comments into 1-level threads (`FR-COMMENT-016`):
 * top-level comments (`!replyTo`) and orphaned replies whose parent no longer
 * exists become thread roots, while replies attach chronologically under their
 * root parent (flattening any chained `replyTo` references safely).
 */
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
  const pendingReplies: Array<{ parentId: SectionId; reply: CommentEntryState }> =
    []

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

/**
 * Formats an ISO-8601 comment timestamp as a concise relative string for recent
 * comments (under 7 days) or a localized calendar date for older comments
 * (`FR-COMMENT-005`). Returns `''` for unparseable timestamps.
 */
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

/**
 * Formats an ISO-8601 comment timestamp as a full localized date and time for
 * tooltip context (`FR-COMMENT-005`, `FR-COMMENT-007`).
 */
export function formatCommentFullTime(iso: string): string {
  const timestamp = Date.parse(iso)
  if (Number.isNaN(timestamp)) return ''
  return fullDateTimeFormatter.format(new Date(timestamp))
}
