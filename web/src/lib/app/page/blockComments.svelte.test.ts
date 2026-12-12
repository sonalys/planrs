import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import { initWasm, readBlock, WasmCrdtDocument } from '@/lib/api/wasm'
import { accessState } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { clearNotices } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  type DocumentId,
  newDocumentId,
  newSectionId,
  type SectionId,
  userId,
} from '@/lib/models/ids'
import {
  MAX_COMMENT_LENGTH,
  MAX_COMMENT_REACTIONS_PER_COMMENT,
  MAX_COMMENTS_TITLE_LENGTH,
  parseCommentsConfig,
} from '@/lib/models/page/comments'
import {
  addComment,
  blockComments,
  deleteComment,
  editComment,
  toggleCommentDislike,
  toggleCommentLike,
  toggleCommentReaction,
  toggleCommentResolved,
  updateCommentsConfig,
} from './blockComments.svelte'
import { pageDocumentState, refreshSnapshot } from './pageDocument.svelte'
import { clearPageHistory, stepPageHistory } from './pageHistory'
import { forgetSectionState } from './pageSectionMutations'
import {
  referencesState,
  stopReferenceValueSubscriptions,
  updateRichTextReferences,
} from './references.svelte'

const ALICE = userId('0190a000-0000-7000-8000-0000000000a1')
const BOB = userId('0190a000-0000-7000-8000-0000000000b2')

interface Replica {
  document: WasmCrdtDocument
  sent: Uint8Array[]
  socket: DocumentSocket
}

let pageId: DocumentId
let commentsSectionId: SectionId

function replicaOf(document: WasmCrdtDocument): Replica {
  const sent: Uint8Array[] = []
  return {
    document,
    sent,
    socket: {
      sendUpdate: (update: Uint8Array) => sent.push(update),
    } as unknown as DocumentSocket,
  }
}

function openReplica(replica: Replica): void {
  routingState.selectedId = pageId
  pageDocumentState.crdt = replica.document
  pageDocumentState.socket = replica.socket
  pageDocumentState.collabDoc = null
  refreshSnapshot()
}

function cloneReplica(source: Replica): Replica {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(source.document.encodeState())
  return replicaOf(document)
}

function syncReplicas(first: Replica, second: Replica): void {
  const fromFirst = first.sent.splice(0)
  const fromSecond = second.sent.splice(0)
  for (const update of fromSecond) first.document.applyUpdate(update)
  for (const update of fromFirst) second.document.applyUpdate(update)
}

function makeCommentsPage(): Replica {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(
    0,
    JSON.stringify({ id: commentsSectionId, type: 'comments', comments: {} }),
  )
  const replica = replicaOf(document)
  openReplica(replica)
  return replica
}

beforeAll(() => initWasm())

beforeEach(() => {
  pageId = newDocumentId()
  commentsSectionId = newSectionId()
  accessState.pageCanWrite = true
  accessState.pageSchemaBlocked = false
  accessState.accessControl = null
  documentsState.documents = []
  authState.session = {
    user_id: ALICE,
    username: 'alice',
    groups: ['member'],
  }
  clearPageHistory()
  clearNotices()
})

describe('blockComments', () => {
  // FR-COMMENT-004, FR-COMMENT-008
  it('adds child comment blocks authored by the signed-in user in a single atomic update and reads them reactively', async () => {
    const replica = makeCommentsPage()
    expect(blockComments(commentsSectionId)).toEqual([])

    const firstId = await addComment(commentsSectionId, '  First note  ')
    expect(firstId).not.toBeNull()
    expect(replica.sent).toHaveLength(1)
    // FR-COLLAB-090: `map:commenters` is reconciled in the same atomic update.
    expect(JSON.parse(replica.document.commenters())).toEqual([ALICE])

    const list = blockComments(commentsSectionId)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      id: firstId,
      author: ALICE,
      body: 'First note',
    })
    expect(Number.isNaN(Date.parse(list[0]?.createdAt ?? ''))).toBe(false)
    expect(list[0]?.editedAt).toBeUndefined()
    expect(list[0]?.resolved).toBeUndefined()
  })

  // FR-COMMENT-008, FR-COMMENT-013
  it('rejects blank, over-limit, unauthenticated, or missing-section comment posts', async () => {
    const replica = makeCommentsPage()
    expect(await addComment(commentsSectionId, '   \n\t  ')).toBeNull()
    expect(
      await addComment(commentsSectionId, 'x'.repeat(MAX_COMMENT_LENGTH + 1)),
    ).toBeNull()
    expect(await addComment(newSectionId(), 'Orphan comment')).toBeNull()

    authState.session = null
    expect(await addComment(commentsSectionId, 'No user')).toBeNull()
    expect(replica.sent).toHaveLength(0)
    expect(blockComments(commentsSectionId)).toEqual([])
  })

  // FR-COMMENT-010
  it('edits an existing comment body and records editedAt while skipping unchanged edits', async () => {
    const replica = makeCommentsPage()
    const commentId = await addComment(commentsSectionId, 'Original text')
    if (!commentId) throw new Error('expected comment id')
    const sentBeforeEdit = replica.sent.length

    // Unchanged body does not write or mark as edited.
    expect(
      await editComment(commentsSectionId, commentId, '  Original text  '),
    ).toBe(false)
    expect(replica.sent).toHaveLength(sentBeforeEdit)
    expect(blockComments(commentsSectionId)[0]?.editedAt).toBeUndefined()

    // Blank or over-limit edit is refused.
    expect(await editComment(commentsSectionId, commentId, '   ')).toBe(false)
    expect(
      await editComment(
        commentsSectionId,
        commentId,
        'y'.repeat(MAX_COMMENT_LENGTH + 1),
      ),
    ).toBe(false)

    // Real edit updates body and sets editedAt.
    expect(
      await editComment(commentsSectionId, commentId, '  Updated text  '),
    ).toBe(true)
    const updated = blockComments(commentsSectionId)[0]
    expect(updated?.body).toBe('Updated text')
    expect(typeof updated?.editedAt).toBe('string')
    expect(Number.isNaN(Date.parse(updated?.editedAt ?? ''))).toBe(false)
  })

  // FR-COMMENT-011
  it('toggles resolved state between true and omitted', async () => {
    makeCommentsPage()
    const commentId = await addComment(commentsSectionId, 'Needs review')
    if (!commentId) throw new Error('expected comment id')

    expect(await toggleCommentResolved(commentsSectionId, commentId)).toBe(true)
    expect(blockComments(commentsSectionId)[0]?.resolved).toBe(true)

    expect(await toggleCommentResolved(commentsSectionId, commentId)).toBe(true)
    expect(blockComments(commentsSectionId)[0]?.resolved).toBeUndefined()
  })

  // FR-COMMENT-012
  it('deletes a comment block and supports page-history undo and redo', async () => {
    const replica = makeCommentsPage()
    const commentId = await addComment(commentsSectionId, 'Temporary comment')
    if (!commentId) throw new Error('expected comment id')
    expect(blockComments(commentsSectionId)).toHaveLength(1)

    expect(await deleteComment(commentsSectionId, commentId)).toBe(true)
    expect(blockComments(commentsSectionId)).toEqual([])
    expect(readBlock(replica.document, commentId)).toBeNull()
    expect(JSON.parse(replica.document.commenters())).toEqual([])

    // Undo restores the deleted comment with its fields intact in one atomic update.
    replica.sent.splice(0)
    await stepPageHistory('undo')
    expect(replica.sent).toHaveLength(1)
    expect(JSON.parse(replica.document.commenters())).toEqual([ALICE])
    expect(blockComments(commentsSectionId)).toHaveLength(1)
    expect(blockComments(commentsSectionId)[0]).toMatchObject({
      id: commentId,
      author: ALICE,
      body: 'Temporary comment',
    })

    // Redo removes it again.
    await stepPageHistory('redo')
    expect(blockComments(commentsSectionId)).toEqual([])
    expect(JSON.parse(replica.document.commenters())).toEqual([])
  })

  // FR-COMMENT-010, FR-COMMENT-011, FR-COMMENT-012
  it('refuses edit, toggle, and delete when commentId does not belong to sectionId', async () => {
    const replica = makeCommentsPage()
    const commentId = await addComment(commentsSectionId, 'Scoped comment')
    if (!commentId) throw new Error('expected comment id')
    const otherSectionId = newSectionId()
    replica.sent.splice(0)

    expect(await editComment(otherSectionId, commentId, 'Tampered')).toBe(false)
    expect(await toggleCommentResolved(otherSectionId, commentId)).toBe(false)
    expect(await deleteComment(otherSectionId, commentId)).toBe(false)
    expect(replica.sent).toHaveLength(0)
    expect(blockComments(commentsSectionId)).toHaveLength(1)
  })

  // FR-COMMENT-002
  it('updates comments section title config, clears blank title, and rejects overlong title', async () => {
    const replica = makeCommentsPage()
    expect(
      await updateCommentsConfig(commentsSectionId, {
        title: '  Design review  ',
      }),
    ).toBe(true)
    expect(
      parseCommentsConfig(
        readBlock(replica.document, commentsSectionId)?.comments,
      ),
    ).toEqual({ title: 'Design review' })

    // No-op when unchanged.
    expect(
      await updateCommentsConfig(commentsSectionId, { title: 'Design review' }),
    ).toBe(false)

    // Rejects titles over MAX_COMMENTS_TITLE_LENGTH.
    expect(
      await updateCommentsConfig(commentsSectionId, {
        title: 't'.repeat(MAX_COMMENTS_TITLE_LENGTH + 1),
      }),
    ).toBe(false)

    // Clearing title omits `title`.
    expect(
      await updateCommentsConfig(commentsSectionId, { title: '   ' }),
    ).toBe(true)
    expect(
      parseCommentsConfig(
        readBlock(replica.document, commentsSectionId)?.comments,
      ),
    ).toEqual({})
  })

  // FR-COMMENT-004
  it('merges concurrent offline comments and disjoint field edits without loss across replicas', async () => {
    const first = makeCommentsPage()
    const sharedId = await addComment(commentsSectionId, 'Initial discussion')
    if (!sharedId) throw new Error('expected shared comment id')
    first.sent.splice(0)

    const second = cloneReplica(first)

    // Replica 1 (Alice) posts a new comment and edits the shared comment's body offline.
    openReplica(first)
    authState.session = {
      user_id: ALICE,
      username: 'alice',
      groups: ['member'],
    }
    const aliceCommentId = await addComment(
      commentsSectionId,
      'Alice offline post',
    )
    expect(
      await editComment(commentsSectionId, sharedId, 'Edited by Alice'),
    ).toBe(true)

    // Replica 2 (Bob) concurrently posts another comment and resolves the shared comment offline.
    openReplica(second)
    authState.session = { user_id: BOB, username: 'bob', groups: ['member'] }
    const bobCommentId = await addComment(commentsSectionId, 'Bob offline post')
    expect(await toggleCommentResolved(commentsSectionId, sharedId)).toBe(true)

    syncReplicas(first, second)

    openReplica(first)
    const firstList = blockComments(commentsSectionId)
    expect(firstList.map((c) => c.id)).toEqual(
      expect.arrayContaining([sharedId, aliceCommentId, bobCommentId]),
    )
    expect(firstList).toHaveLength(3)
    const mergedShared = firstList.find((c) => c.id === sharedId)
    expect(mergedShared?.body).toBe('Edited by Alice')
    expect(mergedShared?.resolved).toBe(true)
    expect(typeof mergedShared?.editedAt).toBe('string')

    openReplica(second)
    expect(blockComments(commentsSectionId)).toEqual(firstList)
  })

  // FR-COMMENT-013
  it('refuses every mutation when the page is read-only', async () => {
    const replica = makeCommentsPage()
    const commentId = await addComment(commentsSectionId, 'Writable comment')
    if (!commentId) throw new Error('expected comment id')
    replica.sent.splice(0)

    accessState.pageCanWrite = false
    expect(
      await updateCommentsConfig(commentsSectionId, { title: 'Blocked' }),
    ).toBe(false)
    expect(await addComment(commentsSectionId, 'Blocked post')).toBeNull()
    expect(
      await editComment(commentsSectionId, commentId, 'Blocked edit'),
    ).toBe(false)
    expect(await toggleCommentResolved(commentsSectionId, commentId)).toBe(
      false,
    )
    expect(await toggleCommentLike(commentsSectionId, commentId)).toBe(false)
    expect(await toggleCommentDislike(commentsSectionId, commentId)).toBe(false)
    expect(
      await toggleCommentReaction(commentsSectionId, commentId, '👍'),
    ).toBe(false)
    expect(await deleteComment(commentsSectionId, commentId)).toBe(false)
    expect(replica.sent).toHaveLength(0)
    expect(blockComments(commentsSectionId)).toHaveLength(1)
  })

  // FR-COMMENT-016, FR-COMMENT-017: replies, mention indexing, and atomic parent+replies delete/undo
  it('stores 1-level replies, indexes @mentions in map:fields, and deletes/restores parent+replies atomically', async () => {
    const replica = makeCommentsPage()
    const parentId = await addComment(
      commentsSectionId,
      `<p>Review <span data-user-id="${BOB}">@bob</span></p>`,
    )
    if (!parentId) throw new Error('expected parent comment id')

    // Mention is stored in map:fields and reconciled into map:mentions by Rust/WASM.
    expect(readBlock(replica.document, parentId)?.mentions).toEqual([
      { $user: BOB },
    ])
    replica.document.reconcileMentions()
    expect(JSON.parse(replica.document.mentions())).toContain(BOB)

    // Reply targeting parent attaches cleanly; replying to a reply normalizes to top-level parent.
    const reply1Id = await addComment(
      commentsSectionId,
      `<p>On it <span data-user-id="${ALICE}">@alice</span></p>`,
      parentId,
    )
    if (!reply1Id) throw new Error('expected reply1 id')
    const reply2Id = await addComment(
      commentsSectionId,
      '<p>Following up</p>',
      reply1Id,
    )
    if (!reply2Id) throw new Error('expected reply2 id')

    const list = blockComments(commentsSectionId)
    expect(list.find((c) => c.id === reply1Id)?.replyTo).toBe(parentId)
    expect(list.find((c) => c.id === reply2Id)?.replyTo).toBe(parentId)

    // Editing updates/clears mentions and supports undo/redo.
    expect(
      await editComment(commentsSectionId, parentId, '<p>Updated without mention</p>'),
    ).toBe(true)
    expect(readBlock(replica.document, parentId)?.mentions).toBeUndefined()
    await stepPageHistory('undo')
    expect(readBlock(replica.document, parentId)?.mentions).toEqual([
      { $user: BOB },
    ])
    await stepPageHistory('redo')
    expect(readBlock(replica.document, parentId)?.mentions).toBeUndefined()

    // Deleting parent removes parent + both replies in 1 atomic update, and undo restores all 3 in 1 update.
    replica.sent.splice(0)
    expect(await deleteComment(commentsSectionId, parentId)).toBe(true)
    expect(replica.sent).toHaveLength(1)
    expect(blockComments(commentsSectionId)).toEqual([])

    replica.sent.splice(0)
    await stepPageHistory('undo')
    expect(replica.sent).toHaveLength(1)
    expect(blockComments(commentsSectionId).map((c) => c.id)).toEqual([
      parentId,
      reply1Id,
      reply2Id,
    ])
  })

  // FR-COMMENT-018, FR-COMMENT-019: conflict-free CRDT likes and emoji reactions with 20-emoji cap
  it('merges concurrent likes and emoji reactions across replicas and enforces the 20-reaction cap', async () => {
    const first = makeCommentsPage()
    const commentId = await addComment(commentsSectionId, 'Great idea!')
    if (!commentId) throw new Error('expected comment id')
    first.sent.splice(0)

    const second = cloneReplica(first)

    // Alice likes and reacts 👍 on replica 1.
    openReplica(first)
    authState.session = { user_id: ALICE, username: 'alice', groups: ['member'] }
    expect(await toggleCommentLike(commentsSectionId, commentId)).toBe(true)
    expect(await toggleCommentReaction(commentsSectionId, commentId, '👍')).toBe(
      true,
    )

    // Bob concurrently likes and reacts 👍 + 🎉 on replica 2.
    openReplica(second)
    authState.session = { user_id: BOB, username: 'bob', groups: ['member'] }
    expect(await toggleCommentLike(commentsSectionId, commentId)).toBe(true)
    expect(await toggleCommentReaction(commentsSectionId, commentId, '👍')).toBe(
      true,
    )
    expect(await toggleCommentReaction(commentsSectionId, commentId, '🎉')).toBe(
      true,
    )

    syncReplicas(first, second)

    openReplica(first)
    const merged = blockComments(commentsSectionId)[0]
    expect(merged?.likes).toEqual([ALICE, BOB])
    expect(merged?.reactions).toEqual([
      { emoji: '🎉', users: [BOB] },
      { emoji: '👍', users: [ALICE, BOB] },
    ])

    // Toggling dislike while liked atomically clears like and sets dislike in 1 update (mutually exclusive).
    authState.session = { user_id: ALICE, username: 'alice', groups: ['member'] }
    first.sent.splice(0)
    expect(await toggleCommentDislike(commentsSectionId, commentId)).toBe(true)
    expect(first.sent).toHaveLength(1)
    expect(blockComments(commentsSectionId)[0]?.likes).toEqual([BOB])
    expect(blockComments(commentsSectionId)[0]?.dislikes).toEqual([ALICE])
    // Switching back to like atomically clears dislike in 1 update.
    first.sent.splice(0)
    expect(await toggleCommentLike(commentsSectionId, commentId)).toBe(true)
    expect(first.sent).toHaveLength(1)
    expect(blockComments(commentsSectionId)[0]?.likes).toEqual([ALICE, BOB])
    expect(blockComments(commentsSectionId)[0]?.dislikes).toEqual([])
    await stepPageHistory('undo')
    expect(blockComments(commentsSectionId)[0]?.likes).toEqual([BOB])
    expect(blockComments(commentsSectionId)[0]?.dislikes).toEqual([ALICE])
    await stepPageHistory('undo')
    expect(blockComments(commentsSectionId)[0]?.likes).toEqual([ALICE, BOB])
    expect(blockComments(commentsSectionId)[0]?.dislikes).toEqual([])

    // Toggling off removes only the current user's like/reaction and supports undo/redo.
    expect(await toggleCommentLike(commentsSectionId, commentId)).toBe(true)
    expect(blockComments(commentsSectionId)[0]?.likes).toEqual([BOB])
    await stepPageHistory('undo')
    expect(blockComments(commentsSectionId)[0]?.likes).toEqual([ALICE, BOB])

    expect(await toggleCommentReaction(commentsSectionId, commentId, '👍')).toBe(
      true,
    )
    expect(
      blockComments(commentsSectionId)[0]?.reactions.find((r) => r.emoji === '👍')
        ?.users,
    ).toEqual([BOB])
    await stepPageHistory('undo')
    expect(
      blockComments(commentsSectionId)[0]?.reactions.find((r) => r.emoji === '👍')
        ?.users,
    ).toEqual([ALICE, BOB])

    // Invalid emoji is rejected; distinct reactions are capped at MAX_COMMENT_REACTIONS_PER_COMMENT (20).
    expect(
      await toggleCommentReaction(commentsSectionId, commentId, 'bad:emoji'),
    ).toBe(false)
    const extraEmojis = [
      '❤️', '😄', '👀', '🚀', '🔥', '👏', '🙌', '💯', '✅',
      '⚡', '🎯', '🌟', '💡', '🧠', '🛠️', '📦', '📝', '🏆',
    ]
    for (const emoji of extraEmojis) {
      expect(
        await toggleCommentReaction(commentsSectionId, commentId, emoji),
      ).toBe(true)
    }
    expect(blockComments(commentsSectionId)[0]?.reactions).toHaveLength(
      MAX_COMMENT_REACTIONS_PER_COMMENT,
    )
    // 21st distinct emoji is refused while toggling an existing emoji still works.
    expect(
      await toggleCommentReaction(commentsSectionId, commentId, '🍕'),
    ).toBe(false)
    expect(
      await toggleCommentReaction(commentsSectionId, commentId, '🚀'),
    ).toBe(true)
  })

  // FR-COMMENT-015, FR-COMMENT-012: cleanup of comment:<id> rich-text reference subscriptions
  it('cleans up comment:<id> rich-text references on comment delete and comments section removal', async () => {
    makeCommentsPage()
    const targetDoc = newDocumentId()
    const parentId = await addComment(commentsSectionId, 'Parent with ref')
    if (!parentId) throw new Error('expected parent id')
    const replyId = await addComment(
      commentsSectionId,
      'Reply with ref',
      parentId,
    )
    if (!replyId) throw new Error('expected reply id')
    const survivorId = await addComment(commentsSectionId, 'Survivor with ref')
    if (!survivorId) throw new Error('expected survivor id')

    try {
      updateRichTextReferences(`comment:${parentId}`, [
        { id: targetDoc, section: null, property: 'title' },
      ])
      updateRichTextReferences(`comment:${replyId}`, [
        { id: targetDoc, section: null, property: 'title' },
      ])
      updateRichTextReferences(`comment:${survivorId}`, [
        { id: targetDoc, section: null, property: 'title' },
      ])

      expect(`comment:${parentId}` in referencesState.richTextReferences).toBe(
        true,
      )
      expect(`comment:${replyId}` in referencesState.richTextReferences).toBe(
        true,
      )

      // Deleting parent clears both parent and reply reference subscriptions, leaving survivor intact.
      expect(await deleteComment(commentsSectionId, parentId)).toBe(true)
      expect(`comment:${parentId}` in referencesState.richTextReferences).toBe(
        false,
      )
      expect(`comment:${replyId}` in referencesState.richTextReferences).toBe(
        false,
      )
      expect(`comment:${survivorId}` in referencesState.richTextReferences).toBe(
        true,
      )

      // Forgetting the comments section clears all remaining comment reference subscriptions.
      forgetSectionState({ id: commentsSectionId, type: 'comments' })
      expect(`comment:${survivorId}` in referencesState.richTextReferences).toBe(
        false,
      )
    } finally {
      stopReferenceValueSubscriptions()
      referencesState.richTextReferences = {}
    }
  })
})
