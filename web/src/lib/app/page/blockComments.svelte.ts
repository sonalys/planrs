import {
  readBlock,
  readBlocksInside,
  setBlockFields,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  type DocumentId,
  newSectionId,
  type SectionId,
  trySectionId,
  type UserId,
} from '@/lib/models/ids'
import {
  COMMENT_BLOCK_TYPE,
  type CommentEntryState,
  type CommentsBlockConfig,
  commentDislikeFieldKey,
  commentLikeFieldKey,
  commentReactionFieldKey,
  commentsFromBlocks,
  extractCommentMentionIds,
  isCommentBlock,
  MAX_COMMENT_REACTIONS_PER_COMMENT,
  normalizeComment,
  normalizeCommentBody,
  normalizeCommentsConfigForWrite,
  normalizeReactionEmoji,
  parseCommentsConfig,
} from '@/lib/models/page/comments'
import type { CoreBlock } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import {
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import { removeRichTextReferences } from './references.svelte'

/*
 * DR-0099: a `comments` block stores section metadata (`title?`) under record
 * key `comments` in `map:blocks` and each comment as a child `comment` block
 * (`parent` = comments block id) whose fields (`author`, `body`, `createdAt`,
 * `editedAt?`, `resolved?`, `replyTo?`, `mentions?`, `like:<userId>`,
 * `react:<emoji>:<userId>`) live in `map:fields`, so concurrent posts,
 * replies, likes, reactions, and edits merge without loss online and offline
 * (`FR-COMMENT-004`, `FR-COMMENT-016`–`FR-COMMENT-019`).
 */

const COMMENTS_BLOCK_TYPE = 'comments'

class BlockCommentsState {
  bySection = $derived.by(() => {
    const inside = pageDocumentState.snapshot.inside ?? {}
    const result: Record<string, CommentEntryState[]> = {}
    for (const [sectionId, children] of Object.entries(inside)) {
      if (!children.some(isCommentBlock)) continue
      result[sectionId] = commentsFromBlocks(children)
    }
    return result
  })
}

const blockCommentsState = new BlockCommentsState()

/**
 * Reactive list of normalized, chronologically ordered comments inside
 * `sectionId` (`FR-COMMENT-004`, `FR-COMMENT-005`).
 */
export function blockComments(sectionId: string): CommentEntryState[] {
  return blockCommentsState.bySection[sectionId] ?? []
}

function currentMemberId(): UserId | null {
  return authState.session?.user_id ?? authState.currentUserSummary?.id ?? null
}

function sameOpenPage(pageId: DocumentId | null): boolean {
  return pageId !== null && routingState.selectedId === pageId
}

function extractCommentFields(block: CoreBlock): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(block)) {
    if (key === 'id' || key === 'type' || key === 'parent') continue
    if (value !== undefined) fields[key] = structuredClone(value)
  }
  return fields
}

function addCommentBlocks(
  document: WasmCrdtDocument,
  sectionId: SectionId,
  entries: ReadonlyArray<{
    id: SectionId
    fields: Readonly<Record<string, unknown>>
  }>,
  made: (update: Uint8Array) => void,
): void {
  if (entries.length === 0) return
  const container = readBlock(document, sectionId)
  if (!container || container.type !== COMMENTS_BLOCK_TYPE) return
  // Pass all fields directly inside `addBlocks` so `all_fields_in_map` routes
  // them to `map:fields` in one atomic CRDT update and rejects oversized
  // payloads without committing an orphan block (DR-0099, FR-COMMENT-004).
  made(
    document.addBlocks(
      JSON.stringify(
        entries.map(({ id, fields }) => ({
          block: { ...fields, id, type: COMMENT_BLOCK_TYPE },
          parent: sectionId,
        })),
      ),
    ),
  )
}

function resolveTopLevelReplyTarget(
  document: WasmCrdtDocument,
  sectionId: SectionId,
  replyTo: SectionId,
): SectionId | null {
  const target = readBlock(document, replyTo)
  if (!target || !isCommentBlock(target) || target.parent !== sectionId) {
    return null
  }
  const visited = new Set<SectionId>([replyTo])
  let rootId: SectionId = replyTo
  let current: CoreBlock = target
  while (true) {
    const parentId = trySectionId(current.replyTo)
    if (!parentId || visited.has(parentId)) break
    const parent = readBlock(document, parentId)
    if (!parent || !isCommentBlock(parent) || parent.parent !== sectionId) break
    visited.add(parentId)
    rootId = parentId
    current = parent
  }
  return rootId
}

function mentionsFieldValue(
  body: string,
): Array<{ $user: UserId }> | null {
  const ids = extractCommentMentionIds(body)
  return ids.length > 0 ? ids.map((id) => ({ $user: id })) : null
}

/**
 * Updates the section metadata (`title?`) on a `comments` block
 * (`FR-COMMENT-002`, `FR-COMMENT-013`). Resolves to `true` when a CRDT update
 * was sent.
 */
export async function updateCommentsConfig(
  sectionId: SectionId,
  next: CommentsBlockConfig,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const normalized = normalizeCommentsConfigForWrite(next)
  if (normalized === null) return false
  const pageId = routingState.selectedId
  let previous: CommentsBlockConfig = {}

  const write = writePageBlocksOutcome((document, made) => {
    const block = readBlock(document, sectionId)
    if (!block || block.type !== COMMENTS_BLOCK_TYPE) return
    previous = parseCommentsConfig(block.comments) ?? {}
    if (sameValue(previous, normalized)) return
    made(
      document.patchBlock(sectionId, JSON.stringify({ comments: normalized })),
    )
  })

  if (write.sent && pageId) {
    const applyConfig = (config: CommentsBlockConfig) => {
      if (!sameOpenPage(pageId)) return
      writePageBlocksOutcome((document, made) => {
        const block = readBlock(document, sectionId)
        if (!block || block.type !== COMMENTS_BLOCK_TYPE) return
        made(
          document.patchBlock(sectionId, JSON.stringify({ comments: config })),
        )
      })
    }
    pushPageHistory({
      undo: () => applyConfig(previous),
      redo: () => applyConfig(normalized),
    })
  }
  return write.sent
}

/**
 * Appends a new child `comment` block (or 1-level reply when `replyTo` is
 * given) inside `sectionId` authored by the signed-in member, indexing any
 * `@` mentions in `map:fields` (`FR-COMMENT-004`, `FR-COMMENT-008`,
 * `FR-COMMENT-013`, `FR-COMMENT-015`–`FR-COMMENT-017`).
 */
export async function addComment(
  sectionId: SectionId,
  body: string,
  replyTo?: SectionId,
): Promise<SectionId | null> {
  if (!requirePageWrite()) return null
  const trimmed = normalizeCommentBody(body)
  if (trimmed === null) return null
  const author = currentMemberId()
  if (!author) return null

  const commentId = newSectionId()
  const createdAt = new Date().toISOString()
  const mentions = mentionsFieldValue(trimmed)
  const pageId = routingState.selectedId
  let capturedFields: Record<string, unknown> = {
    author,
    body: trimmed,
    createdAt,
    ...(mentions ? { mentions } : {}),
  }

  const write = writePageBlocksOutcome((document, made) => {
    if (replyTo !== undefined) {
      const normalizedParent = resolveTopLevelReplyTarget(
        document,
        sectionId,
        replyTo,
      )
      if (!normalizedParent) return
      capturedFields = { ...capturedFields, replyTo: normalizedParent }
    }
    addCommentBlocks(
      document,
      sectionId,
      [{ id: commentId, fields: capturedFields }],
      made,
    )
  })

  if (write.sent && pageId) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          const existing = readBlock(document, commentId)
          if (
            !existing ||
            !isCommentBlock(existing) ||
            existing.parent !== sectionId
          ) {
            return
          }
          capturedFields = extractCommentFields(existing)
          made(document.removeBlockTrees(JSON.stringify([commentId])))
        })
      },
      redo: () => {
        if (!sameOpenPage(pageId)) return
        writePageBlocksOutcome((document, made) => {
          addCommentBlocks(
            document,
            sectionId,
            [{ id: commentId, fields: capturedFields }],
            made,
          )
        })
      },
    })
  }
  return write.sent ? commentId : null
}

/**
 * Updates `body`, `editedAt`, and `mentions` on an existing child `comment`
 * block (`FR-COMMENT-004`, `FR-COMMENT-010`, `FR-COMMENT-013`,
 * `FR-COMMENT-015`, `FR-COMMENT-017`).
 */
export async function editComment(
  sectionId: SectionId,
  commentId: SectionId,
  body: string,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const trimmed = normalizeCommentBody(body)
  if (trimmed === null) return false

  const pageId = routingState.selectedId
  const editedAt = new Date().toISOString()
  const nextMentions = mentionsFieldValue(trimmed)
  let previousBody: string | null = null
  let previousEditedAt: string | null = null
  let previousMentions: unknown = null

  const write = writePageBlocksOutcome((document, made) => {
    const existing = readBlock(document, commentId)
    if (
      !existing ||
      !isCommentBlock(existing) ||
      existing.parent !== sectionId
    ) {
      return
    }
    if (existing.body === trimmed) return
    previousBody = typeof existing.body === 'string' ? existing.body : null
    previousEditedAt =
      typeof existing.editedAt === 'string' ? existing.editedAt : null
    previousMentions =
      existing.mentions !== undefined ? structuredClone(existing.mentions) : null
    made(
      setBlockFields(document, commentId, {
        body: trimmed,
        editedAt,
        mentions: nextMentions,
      }),
    )
  })

  if (write.sent && pageId) {
    const applyFields = (
      nextBody: string | null,
      nextEditedAt: string | null,
      mentionsValue: unknown,
    ) => {
      if (!sameOpenPage(pageId)) return
      writePageBlocksOutcome((document, made) => {
        const existing = readBlock(document, commentId)
        if (
          !existing ||
          !isCommentBlock(existing) ||
          existing.parent !== sectionId
        ) {
          return
        }
        made(
          setBlockFields(document, commentId, {
            body: nextBody,
            editedAt: nextEditedAt,
            mentions: mentionsValue,
          }),
        )
      })
    }
    pushPageHistory({
      undo: () => applyFields(previousBody, previousEditedAt, previousMentions),
      redo: () => applyFields(trimmed, editedAt, nextMentions),
    })
  }
  return write.sent
}

/**
 * Toggles the `resolved` field on an existing child `comment` block
 * (`FR-COMMENT-004`, `FR-COMMENT-011`, `FR-COMMENT-013`).
 */
export async function toggleCommentResolved(
  sectionId: SectionId,
  commentId: SectionId,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const pageId = routingState.selectedId
  let previousResolved = false
  let nextResolved = true

  const write = writePageBlocksOutcome((document, made) => {
    const existing = readBlock(document, commentId)
    if (
      !existing ||
      !isCommentBlock(existing) ||
      existing.parent !== sectionId
    ) {
      return
    }
    previousResolved = existing.resolved === true
    nextResolved = !previousResolved
    made(
      setBlockFields(document, commentId, {
        resolved: nextResolved ? true : null,
      }),
    )
  })

  if (write.sent && pageId) {
    const applyResolved = (resolved: boolean) => {
      if (!sameOpenPage(pageId)) return
      writePageBlocksOutcome((document, made) => {
        const existing = readBlock(document, commentId)
        if (
          !existing ||
          !isCommentBlock(existing) ||
          existing.parent !== sectionId
        ) {
          return
        }
        made(
          setBlockFields(document, commentId, {
            resolved: resolved ? true : null,
          }),
        )
      })
    }
    pushPageHistory({
      undo: () => applyResolved(previousResolved),
      redo: () => applyResolved(nextResolved),
    })
  }
  return write.sent
}

/**
 * Toggles the signed-in member's like (`like:<userId>`) or dislike
 * (`dislike:<userId>`) on a comment or reply atomically in `map:fields`
 * (`FR-COMMENT-018`, `FR-COMMENT-013`). Turning one on atomically clears the
 * opposite vote for the same user in the same `setBlockFields` call.
 */
async function toggleCommentVote(
  sectionId: SectionId,
  commentId: SectionId,
  kind: 'like' | 'dislike',
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const userId = currentMemberId()
  if (!userId) return false

  const pageId = routingState.selectedId
  const likeKey = commentLikeFieldKey(userId)
  const dislikeKey = commentDislikeFieldKey(userId)
  let previousLiked = false
  let previousDisliked = false
  let nextLiked = false
  let nextDisliked = false

  const write = writePageBlocksOutcome((document, made) => {
    const existing = readBlock(document, commentId)
    if (
      !existing ||
      !isCommentBlock(existing) ||
      existing.parent !== sectionId
    ) {
      return
    }
    previousLiked = existing[likeKey] === true
    previousDisliked = existing[dislikeKey] === true
    if (kind === 'like') {
      nextLiked = !previousLiked
      nextDisliked = nextLiked ? false : previousDisliked
    } else {
      nextDisliked = !previousDisliked
      nextLiked = nextDisliked ? false : previousLiked
    }
    const patch: Record<string, true | null> = {}
    if (nextLiked !== previousLiked) patch[likeKey] = nextLiked ? true : null
    if (nextDisliked !== previousDisliked) {
      patch[dislikeKey] = nextDisliked ? true : null
    }
    if (Object.keys(patch).length === 0) return
    made(setBlockFields(document, commentId, patch))
  })

  if (write.sent && pageId) {
    const applyVote = (liked: boolean, disliked: boolean) => {
      if (!sameOpenPage(pageId)) return
      writePageBlocksOutcome((document, made) => {
        const existing = readBlock(document, commentId)
        if (
          !existing ||
          !isCommentBlock(existing) ||
          existing.parent !== sectionId
        ) {
          return
        }
        made(
          setBlockFields(document, commentId, {
            [likeKey]: liked ? true : null,
            [dislikeKey]: disliked ? true : null,
          }),
        )
      })
    }
    pushPageHistory({
      undo: () => applyVote(previousLiked, previousDisliked),
      redo: () => applyVote(nextLiked, nextDisliked),
    })
  }
  return write.sent
}

/**
 * Toggles the signed-in member's thumbs-up like (`like:<userId>`) on a comment
 * or reply, clearing any active dislike atomically (`FR-COMMENT-018`).
 */
export async function toggleCommentLike(
  sectionId: SectionId,
  commentId: SectionId,
): Promise<boolean> {
  return toggleCommentVote(sectionId, commentId, 'like')
}

/**
 * Toggles the signed-in member's thumbs-down dislike (`dislike:<userId>`) on a
 * comment or reply, clearing any active like atomically (`FR-COMMENT-018`).
 */
export async function toggleCommentDislike(
  sectionId: SectionId,
  commentId: SectionId,
): Promise<boolean> {
  return toggleCommentVote(sectionId, commentId, 'dislike')
}

/**
 * Toggles the signed-in member's emoji reaction (`react:<emoji>:<userId>`) on
 * a comment or reply atomically in `map:fields` (`FR-COMMENT-019`,
 * `FR-COMMENT-013`), enforcing `MAX_COMMENT_REACTIONS_PER_COMMENT`.
 */
export async function toggleCommentReaction(
  sectionId: SectionId,
  commentId: SectionId,
  emoji: string,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const normalizedEmoji = normalizeReactionEmoji(emoji)
  if (!normalizedEmoji) return false
  const userId = currentMemberId()
  if (!userId) return false

  const pageId = routingState.selectedId
  const key = commentReactionFieldKey(normalizedEmoji, userId)
  let previousReacted = false
  let nextReacted = true

  const write = writePageBlocksOutcome((document, made) => {
    const existing = readBlock(document, commentId)
    if (
      !existing ||
      !isCommentBlock(existing) ||
      existing.parent !== sectionId
    ) {
      return
    }
    previousReacted = existing[key] === true
    nextReacted = !previousReacted
    if (nextReacted) {
      const parsed = normalizeComment(existing)
      const activeEmojis = new Set(
        parsed?.reactions.map((entry) => entry.emoji) ?? [],
      )
      if (
        !activeEmojis.has(normalizedEmoji) &&
        activeEmojis.size >= MAX_COMMENT_REACTIONS_PER_COMMENT
      ) {
        return
      }
    }
    made(
      setBlockFields(document, commentId, {
        [key]: nextReacted ? true : null,
      }),
    )
  })

  if (write.sent && pageId) {
    const applyReaction = (reacted: boolean) => {
      if (!sameOpenPage(pageId)) return
      writePageBlocksOutcome((document, made) => {
        const existing = readBlock(document, commentId)
        if (
          !existing ||
          !isCommentBlock(existing) ||
          existing.parent !== sectionId
        ) {
          return
        }
        made(
          setBlockFields(document, commentId, {
            [key]: reacted ? true : null,
          }),
        )
      })
    }
    pushPageHistory({
      undo: () => applyReaction(previousReacted),
      redo: () => applyReaction(nextReacted),
    })
  }
  return write.sent
}

/**
 * Removes a child `comment` block (and any child replies when deleting a
 * top-level comment) and all of their fields atomically from the page CRDT
 * with full undo/redo (`FR-COMMENT-004`, `FR-COMMENT-012`, `FR-COMMENT-013`,
 * `FR-COMMENT-016`).
 */
export async function deleteComment(
  sectionId: SectionId,
  commentId: SectionId,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const pageId = routingState.selectedId
  let capturedBlocks: Array<{
    id: SectionId
    fields: Record<string, unknown>
  }> = []

  const write = writePageBlocksOutcome((document, made) => {
    const existing = readBlock(document, commentId)
    if (
      !existing ||
      !isCommentBlock(existing) ||
      existing.parent !== sectionId
    ) {
      return
    }
    const siblings = readBlocksInside(document, sectionId)
    const childReplies = siblings.filter(
      (block) =>
        isCommentBlock(block) &&
        block.id !== commentId &&
        trySectionId(block.replyTo) === commentId,
    )
    capturedBlocks = [
      { id: commentId, fields: extractCommentFields(existing) },
      ...childReplies.flatMap((reply) => {
        const replyId = trySectionId(reply.id)
        return replyId
          ? [{ id: replyId, fields: extractCommentFields(reply) }]
          : []
      }),
    ]
    made(
      document.removeBlockTrees(
        JSON.stringify(capturedBlocks.map((entry) => entry.id)),
      ),
    )
  })

  if (write.sent && capturedBlocks.length > 0) {
    for (const entry of capturedBlocks) {
      removeRichTextReferences(`comment:${entry.id}`)
    }
  }

  if (write.sent && pageId && capturedBlocks.length > 0) {
    pushPageHistory({
      undo: () => {
        if (!sameOpenPage(pageId) || capturedBlocks.length === 0) return
        writePageBlocksOutcome((document, made) => {
          addCommentBlocks(document, sectionId, capturedBlocks, made)
        })
      },
      redo: () => {
        if (!sameOpenPage(pageId) || capturedBlocks.length === 0) return
        writePageBlocksOutcome((document, made) => {
          const presentIds = capturedBlocks
            .map((entry) => entry.id)
            .filter((id) => {
              const block = readBlock(document, id)
              return (
                block !== null &&
                isCommentBlock(block) &&
                block.parent === sectionId
              )
            })
          if (presentIds.length === 0) return
          made(document.removeBlockTrees(JSON.stringify(presentIds)))
          for (const id of presentIds) {
            removeRichTextReferences(`comment:${id}`)
          }
        })
      },
    })
  }
  return write.sent
}
