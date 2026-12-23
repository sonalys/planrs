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

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  bull: '\u2022',
  middot: '\u00b7',
  times: '\u00d7',
  divide: '\u00f7',
  plusmn: '\u00b1',
  larr: '\u2190',
  rarr: '\u2192',
  uarr: '\u2191',
  darr: '\u2193',
  Tab: '\t',
  NewLine: '\n',
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAsciiWhitespace(code: number): boolean {
  return (
    code === 32 || code === 9 || code === 10 || code === 12 || code === 13
  )
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45
}

function decodeHtmlEntity(entity: string): string | null {
  if (entity.startsWith('#')) {
    const body = entity.slice(1)
    const hex = body.startsWith('x') || body.startsWith('X')
    const digits = hex ? body.slice(1) : body
    if (
      digits.length === 0 ||
      !(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)
    ) {
      return null
    }
    const codePoint = Number.parseInt(digits, hex ? 16 : 10)
    if (
      !Number.isFinite(codePoint) ||
      codePoint <= 0 ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return '\ufffd'
    }
    return String.fromCodePoint(codePoint)
  }
  return NAMED_HTML_ENTITIES[entity] ?? null
}

function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input
  let out = ''
  let i = 0
  const len = input.length
  while (i < len) {
    if (input.charCodeAt(i) === 38) {
      const semi = input.indexOf(';', i + 1)
      if (semi > i + 1 && semi - i <= 24) {
        const decoded = decodeHtmlEntity(input.slice(i + 1, semi))
        if (decoded !== null) {
          out += decoded
          i = semi + 1
          continue
        }
      }
    }
    out += input[i] ?? ''
    i += 1
  }
  return out
}

function findRawTextCloseEnd(
  html: string,
  fromIndex: number,
  tagName: string,
): number {
  const len = html.length
  const closeLen = tagName.length
  let cursor = fromIndex
  while (cursor < len) {
    const lt = html.indexOf('<', cursor)
    if (lt < 0) return len
    if (
      html.charCodeAt(lt + 1) === 47 &&
      html.slice(lt + 2, lt + 2 + closeLen).toLowerCase() === tagName
    ) {
      const after = lt + 2 + closeLen
      const boundary = after < len ? html.charCodeAt(after) : 0
      if (
        boundary === 62 ||
        boundary === 47 ||
        isAsciiWhitespace(boundary)
      ) {
        const gt = html.indexOf('>', after)
        return gt < 0 ? len : gt + 1
      }
    }
    cursor = lt + 1
  }
  return len
}

interface CommentHtmlSummary {
  plainText: string
  hasEmbedded: boolean
  mentionIds: UserId[]
}

function inspectCommentHtml(html: string): CommentHtmlSummary {
  const len = html.length
  let text = ''
  let hasEmbedded = false
  const mentionIds = new Set<UserId>()
  let i = 0

  while (i < len) {
    if (html.charCodeAt(i) !== 60) {
      const nextLt = html.indexOf('<', i)
      const end = nextLt < 0 ? len : nextLt
      text += html.slice(i, end)
      i = end
      continue
    }

    if (html.startsWith('<!--', i)) {
      if (html.charCodeAt(i + 4) === 62) {
        i += 5
        continue
      }
      if (html.charCodeAt(i + 4) === 45 && html.charCodeAt(i + 5) === 62) {
        i += 6
        continue
      }
      const commentEnd = html.indexOf('-->', i + 4)
      i = commentEnd < 0 ? len : commentEnd + 3
      continue
    }

    const next = i + 1 < len ? html.charCodeAt(i + 1) : 0
    if (next === 47 || next === 33 || next === 63) {
      const gt = html.indexOf('>', i + 2)
      i = gt < 0 ? len : gt + 1
      continue
    }

    if (!isAsciiLetter(next)) {
      text += '<'
      i += 1
      continue
    }

    let nameEnd = i + 2
    while (nameEnd < len && isTagNameChar(html.charCodeAt(nameEnd))) {
      nameEnd += 1
    }
    const tagName = html.slice(i + 1, nameEnd).toLowerCase()
    const boundary = nameEnd < len ? html.charCodeAt(nameEnd) : 0
    const validBoundary =
      boundary === 62 || boundary === 47 || isAsciiWhitespace(boundary)
    if (validBoundary && (tagName === 'hr' || tagName === 'img')) {
      hasEmbedded = true
    }

    let cursor = nameEnd
    while (cursor < len) {
      while (
        cursor < len &&
        (isAsciiWhitespace(html.charCodeAt(cursor)) ||
          html.charCodeAt(cursor) === 47)
      ) {
        cursor += 1
      }
      if (cursor >= len) break
      if (html.charCodeAt(cursor) === 62) {
        cursor += 1
        break
      }

      const attrStart = cursor
      while (cursor < len) {
        const ch = html.charCodeAt(cursor)
        if (isAsciiWhitespace(ch) || ch === 61 || ch === 62 || ch === 47) {
          break
        }
        cursor += 1
      }
      const attrName = html.slice(attrStart, cursor).toLowerCase()

      while (cursor < len && isAsciiWhitespace(html.charCodeAt(cursor))) {
        cursor += 1
      }

      let attrValue: string | null = null
      if (cursor < len && html.charCodeAt(cursor) === 61) {
        cursor += 1
        while (cursor < len && isAsciiWhitespace(html.charCodeAt(cursor))) {
          cursor += 1
        }
        if (cursor < len) {
          const quote = html.charCodeAt(cursor)
          if (quote === 34 || quote === 39) {
            cursor += 1
            const valStart = cursor
            const valEnd = html.indexOf(quote === 34 ? '"' : "'", cursor)
            if (valEnd < 0) {
              attrValue = html.slice(valStart)
              cursor = len
            } else {
              attrValue = html.slice(valStart, valEnd)
              cursor = valEnd + 1
            }
          } else {
            const valStart = cursor
            while (cursor < len) {
              const ch = html.charCodeAt(cursor)
              if (isAsciiWhitespace(ch) || ch === 62) break
              cursor += 1
            }
            attrValue = html.slice(valStart, cursor)
          }
        }
      }

      if (attrName === 'data-user-id' && attrValue !== null) {
        const id = tryUserId(decodeHtmlEntities(attrValue))
        if (id) mentionIds.add(id)
      }
    }

    if (validBoundary && (tagName === 'script' || tagName === 'style')) {
      i = findRawTextCloseEnd(html, cursor, tagName)
      continue
    }

    i = cursor
  }

  return {
    plainText: decodeHtmlEntities(text).trim(),
    hasEmbedded,
    mentionIds: [...mentionIds].sort(),
  }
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
  return inspectCommentHtml(body).plainText
}

export function extractCommentMentionIds(html: string): UserId[] {
  if (
    typeof html !== 'string' ||
    !HTML_TAG_RE.test(html) ||
    !html.toLowerCase().includes('data-user-id')
  ) {
    return []
  }
  return inspectCommentHtml(html).mentionIds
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
    const { plainText, hasEmbedded } = inspectCommentHtml(trimmed)
    if (plainText === '' && !hasEmbedded) return null
    if (plainText.length > MAX_COMMENT_LENGTH) return null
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
