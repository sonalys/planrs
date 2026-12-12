import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { documentId, newSectionId, userId } from '@/lib/models/ids'
import type { CommentEntryState } from '@/lib/models/page/comments'
import type { UserDirectoryEntry } from '@/lib/models/types'
import CommentsBlock from './CommentsBlock.svelte'

/*
 * Requirements: FR-COMMENT-020, FR-COMMENT-021, FR-EDITOR-072.
 * Comment @mentions render inline without a background pill; reaction icons and
 * emojis are crisp and prominent inside accessible target chips; the `#`
 * reference picker works smoothly via mouse and keyboard inside comment
 * composer/edit/reply forms without submitting enclosing forms prematurely;
 * and Escape inside rich-text Edit/Reply closes an open picker before
 * cancelling the form and restoring focus.
 */

const ALICE_ID = userId('0190a000-0000-7000-8000-0000000000a1')
const BOB_ID = userId('0190a000-0000-7000-8000-0000000000b2')
const DOC_SHARED_ID = documentId('0190a000-0000-7000-8000-000000000701')
const DOC_TOUR_ID = documentId('0190a000-0000-7000-8000-000000000702')
const HEADING_BLOCK_ID = newSectionId()

const USERS: UserDirectoryEntry[] = [
  {
    id: ALICE_ID,
    username: 'alice',
    first_name: 'Alice',
    last_name: 'Chen',
    avatar_url: null,
  },
  {
    id: BOB_ID,
    username: 'bob',
    first_name: null,
    last_name: null,
    avatar_url: null,
  },
]

function makeComment(
  overrides: Partial<CommentEntryState> = {},
): CommentEntryState {
  return {
    id: newSectionId(),
    author: ALICE_ID,
    body: `<p><span data-user-id="${ALICE_ID}" data-user-label="alice" class="user-mention">@alice</span> checking <span data-doc-ref="${DOC_SHARED_ID}" data-doc-property="title" class="document-reference">Shared resources</span></p>`,
    createdAt: '2026-12-12T08:00:00.000Z',
    likes: [ALICE_ID],
    dislikes: [BOB_ID],
    reactions: [{ emoji: '🎉', users: [ALICE_ID] }],
    ...overrides,
  }
}

describe('CommentsBlock browser UX and #references', () => {
  // FR-COMMENT-020
  it('renders comment @mentions without a background pill and renders prominent reaction icons and emojis', async () => {
    const comment = makeComment()
    const { container, rerender } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
      linkOptions: [{ id: DOC_SHARED_ID, title: 'Shared resources' }],
      referenceValues: { [`${DOC_SHARED_ID}||title`]: 'Shared resources' },
      onAddComment: vi.fn(),
      onToggleLike: vi.fn(),
      onToggleDislike: vi.fn(),
      onToggleReaction: vi.fn(),
    })

    const mention = await waitFor(
      () => {
        const el = container.querySelector<HTMLElement>(
          '.comments-body-rich .user-mention',
        )
        if (!el) throw new Error('mention missing')
        return el
      },
      { timeout: 5000 },
    )
    expect(getComputedStyle(mention).backgroundColor).toBe('rgba(0, 0, 0, 0)')

    const likeBtn = container.querySelector<HTMLElement>('.comments-like-btn')
    const likeSvg = likeBtn?.querySelector('svg')
    const emojiSpan = container.querySelector<HTMLElement>(
      '.comments-reaction-emoji',
    )
    if (!likeBtn || !emojiSpan) throw new Error('reaction controls missing')
    expect(likeBtn.getBoundingClientRect().height).toBeGreaterThanOrEqual(28)
    expect(likeSvg?.getBoundingClientRect().width).toBeGreaterThanOrEqual(15.5)
    expect(likeSvg?.getBoundingClientRect().height).toBeGreaterThanOrEqual(15.5)
    expect(parseFloat(getComputedStyle(emojiSpan).fontSize)).toBeGreaterThanOrEqual(16)

    // Read-only static reaction pills keep the same prominent icon & emoji sizing.
    await rerender({
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: false,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
      linkOptions: [{ id: DOC_SHARED_ID, title: 'Shared resources' }],
      referenceValues: { [`${DOC_SHARED_ID}||title`]: 'Shared resources' },
    })
    const staticLikeSvg = container.querySelector('.comments-like-pill svg')
    const staticEmoji = container.querySelector<HTMLElement>(
      '.comments-reaction-pill .comments-reaction-emoji',
    )
    if (!staticEmoji) throw new Error('static reaction emoji missing')
    expect(staticLikeSvg?.getBoundingClientRect().width).toBeGreaterThanOrEqual(15.5)
    expect(
      parseFloat(getComputedStyle(staticEmoji).fontSize),
    ).toBeGreaterThanOrEqual(16)
  })

  // FR-COMMENT-021, FR-EDITOR-072
  it('supports search-input keyboard selection of #references inside the comment composer without premature form submission', async () => {
    const onAddComment = vi.fn()
    const openDocumentReference = vi.fn()
    const loadReferenceTarget = vi.fn(async (id: string) => ({
      properties: [
        {
          path: 'title',
          label: 'Title',
          depth: 0,
          value: id === DOC_SHARED_ID ? 'Shared resources' : 'Feature tour',
          type: 'string',
        },
      ],
      sections: [
        {
          key: HEADING_BLOCK_ID,
          label: 'Views, tags, tables, and checklists',
          value: 'Views, tags, tables, and checklists',
        },
      ],
    }))
    const resolveReferenceValue = vi.fn(
      async () => 'Views, tags, tables, and checklists',
    )
    const resolveReferencePropertyValue = vi.fn(
      async (id: string) =>
        id === DOC_SHARED_ID ? 'Shared resources' : 'Feature tour',
    )

    const { container } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [makeComment()],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
      linkOptions: [
        { id: DOC_SHARED_ID, title: 'Shared resources' },
        { id: DOC_TOUR_ID, title: 'Feature tour' },
      ],
      referenceValues: {
        [`${DOC_SHARED_ID}||title`]: 'Shared resources',
        [`${DOC_SHARED_ID}|${HEADING_BLOCK_ID}`]:
          'Views, tags, tables, and checklists',
      },
      loadReferenceTarget,
      resolveReferenceValue,
      resolveReferencePropertyValue,
      openDocumentReference,
      onAddComment,
    })

    const composer = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        'form.comments-composer .rich-text-content',
      )
      if (!el) throw new Error('composer editor missing')
      return el
    })

    await userEvent.click(composer)
    await userEvent.keyboard('#')

    const search = await waitFor(() => {
      const el = document.querySelector<HTMLInputElement>(
        '.reference-picker-search',
      )
      if (!el) throw new Error('reference picker search missing')
      return el
    })

    // Clicking the search input keeps the picker open and focused.
    await userEvent.click(search)
    expect(document.activeElement).toBe(search)

    // Typing a filter and pressing Enter transitions to Stage 2 keeping focus
    // inside the picker without submitting the comment form.
    await userEvent.type(search, 'Shared')
    await userEvent.keyboard('{Enter}')

    const picker = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.reference-picker')
      const rows = el?.querySelectorAll('.reference-picker-table button')
      if (!el || !rows || rows.length === 0) {
        throw new Error('Stage 2 rows missing')
      }
      return el
    })
    expect(picker.contains(document.activeElement)).toBe(true)
    expect(onAddComment).not.toHaveBeenCalled()

    // Pressing Enter in Stage 2 inserts the selected section reference without
    // submitting the enclosing comment form.
    await userEvent.keyboard('{Enter}')
    await waitFor(() =>
      expect(
        composer.querySelector(
          `[data-doc-ref="${DOC_SHARED_ID}"][data-doc-section="${HEADING_BLOCK_ID}"]`,
        ),
      ).not.toBeNull(),
    )
    expect(onAddComment).not.toHaveBeenCalled()

    // Submitting posts the HTML carrying the reference, and clicking an existing
    // rendered reference invokes openDocumentReference.
    const postBtn = container.querySelector<HTMLButtonElement>(
      'form.comments-composer button[type="submit"]',
    )
    if (!postBtn) throw new Error('post button missing')
    await userEvent.click(postBtn)
    await waitFor(() => expect(onAddComment).toHaveBeenCalledOnce())
    expect(onAddComment.mock.calls[0]?.[0]).toContain(
      `data-doc-ref="${DOC_SHARED_ID}"`,
    )
    expect(onAddComment.mock.calls[0]?.[0]).toContain(
      `data-doc-section="${HEADING_BLOCK_ID}"`,
    )

    const renderedRef = container.querySelector<HTMLElement>(
      `.comments-body-rich [data-doc-ref="${DOC_SHARED_ID}"]`,
    )
    if (!renderedRef) throw new Error('rendered reference missing')
    await userEvent.click(renderedRef)
    expect(openDocumentReference).toHaveBeenCalledWith(
      DOC_SHARED_ID,
      null,
      'title',
    )
  })

  // FR-COMMENT-021
  it('supports two-step Escape in rich-text inline Edit and Reply forms', async () => {
    const comment = makeComment()
    const { container } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
      linkOptions: [{ id: DOC_SHARED_ID, title: 'Shared resources' }],
      onAddComment: vi.fn(),
      onEditComment: vi.fn(),
    })

    // Inline Edit two-step Escape: first Escape closes # picker, second cancels edit.
    const editBtn = container.querySelector<HTMLButtonElement>(
      'button[title="Edit comment"]',
    )
    if (!editBtn) throw new Error('edit button missing')
    await userEvent.click(editBtn)
    const editEditor = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        'form.comments-edit-form .rich-text-content',
      )
      if (!el) throw new Error('edit editor missing')
      return el
    })
    await userEvent.click(editEditor)
    await userEvent.keyboard(' #')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).not.toBeNull(),
    )

    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )
    expect(
      container.querySelector('form.comments-edit-form'),
    ).not.toBeNull()

    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(container.querySelector('form.comments-edit-form')).toBeNull()
      expect(document.activeElement).toBe(
        container.querySelector('button[title="Edit comment"]'),
      )
    })

    // Reply two-step Escape: first Escape closes # picker, second cancels reply.
    const replyBtn = container.querySelector<HTMLButtonElement>(
      'button.comments-reply-trigger',
    )
    if (!replyBtn) throw new Error('reply button missing')
    await userEvent.click(replyBtn)
    const replyEditor = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        'form.comments-reply-form .rich-text-content',
      )
      if (!el) throw new Error('reply editor missing')
      return el
    })
    await userEvent.click(replyEditor)
    await userEvent.keyboard('#')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).not.toBeNull(),
    )

    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )
    expect(
      container.querySelector('form.comments-reply-form'),
    ).not.toBeNull()

    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(container.querySelector('form.comments-reply-form')).toBeNull()
      expect(document.activeElement).toBe(
        container.querySelector('button.comments-reply-trigger'),
      )
    })
  })
})
