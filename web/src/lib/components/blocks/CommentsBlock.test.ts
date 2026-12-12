import { fireEvent, render, screen } from '@testing-library/svelte'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('emoji-picker-element/picker', () => {
  class FakeEmojiPicker extends HTMLElement {
    constructor() {
      super()
      const root = this.attachShadow({ mode: 'open' })
      const input = document.createElement('input')
      input.type = 'search'
      input.setAttribute('aria-label', 'Search')
      root.append(input)
    }
  }
  if (!customElements.get('emoji-picker')) {
    customElements.define('emoji-picker', FakeEmojiPicker)
  }
  return { default: FakeEmojiPicker }
})

vi.mock('emoji-picker-element-data/en/emojibase/data.json?url', () => ({
  default: 'data:application/json,[]',
}))

import { newSectionId, userId } from '@/lib/models/ids'
import type { CommentEntryState } from '@/lib/models/page/comments'
import type { UserDirectoryEntry } from '@/lib/models/types'
import { cacheJson, jsonStorageKey } from '@/lib/storage/jsonCache'
import CommentsBlock from './CommentsBlock.svelte'

const ALICE_ID = userId('0190a000-0000-7000-8000-0000000000a1')
const BOB_ID = userId('0190a000-0000-7000-8000-0000000000b2')
const UNKNOWN_ID = userId('0190a000-0000-7000-8000-0000000000f9')

const USERS: UserDirectoryEntry[] = [
  {
    id: ALICE_ID,
    username: 'alice',
    first_name: 'Alice',
    last_name: 'Chen',
    avatar_url: 'https://example.com/alice.png',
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
    body: 'Initial comment body',
    createdAt: '2026-12-11T10:00:00.000Z',
    likes: [],
    dislikes: [],
    reactions: [],
    ...overrides,
  }
}

describe('CommentsBlock', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  // FR-COMMENT-001
  it('renders default title, count, and empty state when there are no comments', () => {
    const { container } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [],
      canWrite: true,
    })
    expect(container.querySelector('article.comments-card')).not.toBeNull()
    expect(screen.getByRole('heading', { name: 'Comments' })).toBeTruthy()
    expect(screen.getByText('No comments yet.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /resolved/i })).toBeNull()
  })

  // FR-COMMENT-001, FR-COMMENT-002
  it('lets a writer edit the section title inline and cancel with Escape', async () => {
    const onUpdateConfig = vi.fn()
    render(CommentsBlock, {
      commentsConfig: { title: 'Review Notes' },
      comments: [],
      canWrite: true,
      onUpdateConfig,
    })
    expect(screen.getByRole('heading', { name: 'Review Notes' })).toBeTruthy()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit section title' }),
    )
    const input = screen.getByLabelText('Section title') as HTMLInputElement
    expect(input.value).toBe('Review Notes')

    // Escape cancels without saving.
    await fireEvent.input(input, { target: { value: 'Discarded' } })
    await fireEvent.keyDown(input, { key: 'Escape' })
    expect(onUpdateConfig).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Review Notes' })).toBeTruthy()

    // Re-open, ignore IME-composing Enter, then submit normally.
    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit section title' }),
    )
    const input2 = screen.getByLabelText('Section title') as HTMLInputElement
    await fireEvent.input(input2, { target: { value: '  Final Notes  ' } })
    await fireEvent.keyDown(input2, { key: 'Enter', isComposing: true })
    expect(onUpdateConfig).not.toHaveBeenCalled()

    await fireEvent.keyDown(input2, { key: 'Enter', keyCode: 229 })
    expect(onUpdateConfig).not.toHaveBeenCalled()

    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onUpdateConfig).toHaveBeenCalledWith({ title: 'Final Notes' })

    // Saving a blank title omits `title`.
    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit section title' }),
    )
    const input3 = screen.getByLabelText('Section title') as HTMLInputElement
    await fireEvent.input(input3, { target: { value: '   ' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onUpdateConfig).toHaveBeenLastCalledWith({})
  })

  // FR-COMMENT-005, FR-COMMENT-006, FR-COMMENT-007
  it('renders chronological comments with avatars, display names, fallback author, timestamps, edited marker, and author profile clicks', async () => {
    const onOpenUser = vi.fn()
    const c1 = makeComment({
      author: ALICE_ID,
      body: 'Line one\nLine two',
      createdAt: '2026-12-11T09:00:00.000Z',
      editedAt: '2026-12-11T09:15:00.000Z',
    })
    const c2 = makeComment({
      author: UNKNOWN_ID,
      body: 'From former member',
      createdAt: '2026-12-11T10:00:00.000Z',
    })

    const { container } = render(CommentsBlock, {
      commentsConfig: { title: 'Feedback' },
      comments: [c1, c2],
      users: USERS,
      canWrite: false,
      onOpenUser,
    })

    const list = container.querySelector('ol.comments-list')
    expect(list).not.toBeNull()
    expect(list?.querySelectorAll('li.comments-item')).toHaveLength(2)

    expect(screen.getByText('Alice Chen')).toBeTruthy()
    expect(screen.getByText('Unknown member')).toBeTruthy()
    expect(screen.getByText('(edited)')).toBeTruthy()

    const times = [...container.querySelectorAll('time')]
    expect(times.map((el) => el.getAttribute('datetime'))).toEqual([
      '2026-12-11T09:00:00.000Z',
      '2026-12-11T10:00:00.000Z',
    ])

    // Alice's avatar image is rendered via MemberAvatar outside the author button.
    const avatarImg = container.querySelector('img.member-avatar-picture')
    expect(avatarImg?.getAttribute('src')).toBe('https://example.com/alice.png')
    const authorBtn = screen.getByRole('button', { name: 'Alice Chen' })
    expect(avatarImg && authorBtn.contains(avatarImg)).toBe(false)

    // Clicking author invokes onOpenUser with their UserId.
    await fireEvent.click(authorBtn)
    expect(onOpenUser).toHaveBeenCalledWith(ALICE_ID)
  })

  // FR-COMMENT-003, FR-COMMENT-011
  it('hides resolved comments by default, remembers the toggle preference, and syncs across tabs', async () => {
    const openComment = makeComment({
      author: ALICE_ID,
      body: 'Still open',
      resolved: undefined,
    })
    const resolvedComment = makeComment({
      author: BOB_ID,
      body: 'Already done',
      resolved: true,
    })

    const { container, unmount } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [openComment, resolvedComment],
      users: USERS,
      canWrite: false,
    })

    // Hidden by default on fresh storage.
    expect(screen.getByText('Still open')).toBeTruthy()
    expect(screen.queryByText('Already done')).toBeNull()
    const showBtn = screen.getByRole('button', { name: 'Show resolved (1)' })
    expect(showBtn.getAttribute('aria-pressed')).toBe('false')

    // Toggling reveals resolved comments and persists the choice.
    await fireEvent.click(showBtn)
    expect(screen.getByText('Already done')).toBeTruthy()
    expect(screen.getByText('Resolved')).toBeTruthy()
    expect(
      container.querySelectorAll('li.comments-item.is-resolved'),
    ).toHaveLength(1)
    const hideBtn = screen.getByRole('button', { name: 'Hide resolved (1)' })
    expect(hideBtn.getAttribute('aria-pressed')).toBe('true')
    unmount()

    // Remounting restores the persisted preference (`showResolved = true`).
    render(CommentsBlock, {
      commentsConfig: {},
      comments: [openComment, resolvedComment],
      users: USERS,
      canWrite: false,
    })
    expect(screen.getByText('Already done')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Hide resolved (1)' }),
    ).toBeTruthy()

    // Storage event from another tab syncs immediately.
    cacheJson('commentsShowResolved', false)
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: jsonStorageKey('commentsShowResolved'),
      }),
    )
    await vi.waitFor(() => {
      expect(screen.queryByText('Already done')).toBeNull()
    })
  })

  // FR-COMMENT-003
  it('shows an all-resolved message by default when every entry is resolved', async () => {
    const onlyResolved = makeComment({
      author: ALICE_ID,
      body: 'All wrapped up',
      resolved: true,
    })
    render(CommentsBlock, {
      commentsConfig: {},
      comments: [onlyResolved],
      users: USERS,
      canWrite: false,
    })

    expect(screen.getByText('All comments are resolved.')).toBeTruthy()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Show resolved (1)' }),
    )
    expect(screen.getByText('All wrapped up')).toBeTruthy()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Hide resolved (1)' }),
    )
    expect(screen.getByText('All comments are resolved.')).toBeTruthy()
  })

  // FR-COMMENT-008, FR-COMMENT-009
  it('submits composer via Post button and IME-safe Enter, while allowing Shift+Enter and blocking IME confirmation', async () => {
    const onAddComment = vi.fn()
    render(CommentsBlock, {
      commentsConfig: {},
      comments: [],
      canWrite: true,
      currentUserId: ALICE_ID,
      users: USERS,
      onAddComment,
    })

    const textarea = screen.getByLabelText(
      'Add a comment',
    ) as HTMLTextAreaElement

    // Enter on an empty composer is a quiet no-op (no premature error after `/comments` + Enter).
    await fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onAddComment).not.toHaveBeenCalled()
    expect(textarea.getAttribute('aria-invalid')).toBeNull()

    // Explicit blank Post submission does not call onAddComment and shows inline feedback.
    await fireEvent.click(screen.getByRole('button', { name: 'Post' }))
    expect(onAddComment).not.toHaveBeenCalled()
    expect(textarea.getAttribute('aria-invalid')).toBe('true')

    // Typing clears error; Shift+Enter does not submit.
    await fireEvent.input(textarea, { target: { value: 'Hello world' } })
    expect(textarea.getAttribute('aria-invalid')).toBeNull()
    await fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
    expect(onAddComment).not.toHaveBeenCalled()

    // IME composition Enter (isComposing: true) must NOT submit.
    await fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })
    expect(onAddComment).not.toHaveBeenCalled()

    // Safari IME composition fallback (keyCode: 229) must NOT submit.
    await fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 })
    expect(onAddComment).not.toHaveBeenCalled()

    // Non-composing Enter submits and clears composer.
    await fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onAddComment).toHaveBeenCalledTimes(1)
    expect(onAddComment).toHaveBeenCalledWith('Hello world')
    await vi.waitFor(() => expect(textarea.value).toBe(''))

    // Explicit Post button submits too.
    await fireEvent.input(textarea, { target: { value: '  Second post  ' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Post' }))
    expect(onAddComment).toHaveBeenCalledWith('Second post')

    // Preserves draft when onAddComment returns null (refused write).
    onAddComment.mockResolvedValueOnce(null)
    await fireEvent.input(textarea, { target: { value: 'Keep my draft' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Post' }))
    await vi.waitFor(() => expect(onAddComment).toHaveBeenCalledTimes(3))
    expect(textarea.value).toBe('Keep my draft')
  })

  // FR-COMMENT-010, FR-COMMENT-011, FR-COMMENT-012
  it('provides disambiguated Edit, Resolve/Reopen, and Delete actions for writers', async () => {
    const onEditComment = vi.fn()
    const onToggleResolved = vi.fn()
    const onDeleteComment = vi.fn()
    const comment = makeComment({
      author: ALICE_ID,
      body: 'Original text',
      resolved: undefined,
    })

    render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      onEditComment,
      onToggleResolved,
      onDeleteComment,
    })

    // Resolve button has disambiguated accessible name.
    await fireEvent.click(
      screen.getByRole('button', { name: 'Resolve comment by Alice Chen' }),
    )
    expect(onToggleResolved).toHaveBeenCalledWith(comment.id)

    // Delete button has disambiguated accessible name.
    await fireEvent.click(
      screen.getByRole('button', { name: 'Delete comment by Alice Chen' }),
    )
    expect(onDeleteComment).toHaveBeenCalledWith(comment.id)

    // Inline edit opens labeled textarea, ignores IME Escape, cancels on Escape
    // (stopping propagation and restoring focus), and saves on submit.
    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit comment by Alice Chen' }),
    )
    const editArea = screen.getByLabelText(
      'Edit comment',
    ) as HTMLTextAreaElement
    expect(editArea.value).toBe('Original text')
    await fireEvent.keyDown(editArea, { key: 'Escape', isComposing: true })
    await fireEvent.keyDown(editArea, { key: 'Escape', keyCode: 229 })
    expect(screen.getByLabelText('Edit comment')).toBeTruthy()

    const parentEscape = vi.fn()
    document.addEventListener('keydown', parentEscape)
    await fireEvent.keyDown(editArea, { key: 'Escape' })
    document.removeEventListener('keydown', parentEscape)
    expect(parentEscape).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Edit comment')).toBeNull()
    expect(onEditComment).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Edit comment by Alice Chen' }),
    )

    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit comment by Alice Chen' }),
    )
    const editArea2 = screen.getByLabelText(
      'Edit comment',
    ) as HTMLTextAreaElement
    await fireEvent.input(editArea2, { target: { value: '  Edited text  ' } })
    // Guard IME Enter during edit too.
    await fireEvent.keyDown(editArea2, { key: 'Enter', isComposing: true })
    await fireEvent.keyDown(editArea2, { key: 'Enter', keyCode: 229 })
    expect(onEditComment).not.toHaveBeenCalled()

    // Non-composing Enter saves inline edit and restores focus to Edit button.
    await fireEvent.keyDown(editArea2, { key: 'Enter' })
    expect(onEditComment).toHaveBeenCalledWith(comment.id, 'Edited text')
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Edit comment by Alice Chen' }),
      ),
    )
  })

  // FR-COMMENT-013: losing write access closes open title and comment edit forms
  it('closes open title and comment edit forms when write permission is revoked', async () => {
    const comment = makeComment({ author: ALICE_ID, body: 'Being edited' })
    const { rerender } = render(CommentsBlock, {
      commentsConfig: { title: 'Notes' },
      comments: [comment],
      users: USERS,
      canWrite: true,
      onUpdateConfig: vi.fn(),
      onEditComment: vi.fn(),
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit section title' }),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit comment by Alice Chen' }),
    )
    expect(screen.getByLabelText('Section title')).toBeTruthy()
    expect(screen.getByLabelText('Edit comment')).toBeTruthy()

    await rerender({
      commentsConfig: { title: 'Notes' },
      comments: [comment],
      users: USERS,
      canWrite: false,
      onUpdateConfig: vi.fn(),
      onEditComment: vi.fn(),
    })

    expect(screen.queryByLabelText('Section title')).toBeNull()
    expect(screen.queryByLabelText('Edit comment')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Notes' })).toBeTruthy()
    expect(screen.getByText('Being edited')).toBeTruthy()
  })

  // FR-COMMENT-011
  it('exposes Reopen label when a resolved comment is shown', async () => {
    const onToggleResolved = vi.fn()
    const resolved = makeComment({
      author: ALICE_ID,
      body: 'Done',
      resolved: true,
    })

    render(CommentsBlock, {
      commentsConfig: {},
      comments: [resolved],
      users: USERS,
      canWrite: true,
      onToggleResolved,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Show resolved (1)' }),
    )
    const reopenBtn = screen.getByRole('button', {
      name: 'Reopen comment by Alice Chen',
    })
    await fireEvent.click(reopenBtn)
    expect(onToggleResolved).toHaveBeenCalledWith(resolved.id)
  })

  // FR-COMMENT-016: 1-level thread replies and inline reply composer
  it('renders indented 1-level thread replies, supports inline reply submit/Escape, and hides replies under a resolved parent', async () => {
    const onAddComment = vi.fn()
    const parent = makeComment({
      author: ALICE_ID,
      body: 'Parent discussion',
      createdAt: '2026-12-11T09:00:00.000Z',
    })
    const reply = makeComment({
      author: BOB_ID,
      body: 'Threaded reply',
      createdAt: '2026-12-11T09:05:00.000Z',
      replyTo: parent.id,
    })

    const { container, rerender } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [parent, reply],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      onAddComment,
    })

    const repliesList = container.querySelector('ol.comments-replies')
    expect(repliesList).not.toBeNull()
    expect(repliesList?.querySelectorAll('li.comments-reply-item')).toHaveLength(1)
    expect(screen.getByText('Threaded reply')).toBeTruthy()
    // Replies do not get a nested Reply button (1-level threads only).
    expect(
      screen.queryByRole('button', { name: 'Reply to comment by bob' }),
    ).toBeNull()

    // Clicking Reply opens inline reply form; Escape cancels and restores focus.
    const replyTrigger = screen.getByRole('button', {
      name: 'Reply to comment by Alice Chen',
    })
    await fireEvent.click(replyTrigger)
    const replyArea = screen.getByLabelText(
      'Write a reply',
    ) as HTMLTextAreaElement
    await fireEvent.keyDown(replyArea, { key: 'Escape' })
    expect(screen.queryByLabelText('Write a reply')).toBeNull()
    expect(document.activeElement).toBe(replyTrigger)

    // Re-open and submit a reply -> passes parent.id as replyTo.
    await fireEvent.click(replyTrigger)
    const replyArea2 = screen.getByLabelText(
      'Write a reply',
    ) as HTMLTextAreaElement
    await fireEvent.input(replyArea2, { target: { value: 'Second reply' } })
    await fireEvent.keyDown(replyArea2, { key: 'Enter' })
    expect(onAddComment).toHaveBeenCalledWith('Second reply', parent.id)

    // When parent is resolved and resolved comments are hidden, both parent and replies are hidden.
    await rerender({
      commentsConfig: {},
      comments: [{ ...parent, resolved: true }, reply],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      onAddComment,
    })
    expect(screen.queryByText('Parent discussion')).toBeNull()
    expect(screen.queryByText('Threaded reply')).toBeNull()
  })

  // FR-COMMENT-018, FR-COMMENT-019: thumbs-up/down, emoji reaction pills, quick strip, EmojiPicker, and read-only pills
  it('supports interactive thumbs-up/down and emoji reactions for writers, full EmojiPicker via More…, and accessible static pills for viewers', async () => {
    const onToggleLike = vi.fn()
    const onToggleDislike = vi.fn()
    const onToggleReaction = vi.fn()
    const comment = makeComment({
      author: ALICE_ID,
      body: 'Ship this!',
      likes: [ALICE_ID],
      dislikes: [BOB_ID],
      reactions: [{ emoji: '🚀', users: [ALICE_ID, BOB_ID] }],
    })

    const { container, rerender } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      onToggleLike,
      onToggleDislike,
      onToggleReaction,
    })

    const likeBtn = screen.getByRole('button', {
      name: 'Unlike comment by Alice Chen (1)',
    })
    expect(likeBtn.getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(likeBtn)
    expect(onToggleLike).toHaveBeenCalledWith(comment.id)

    const dislikeBtn = screen.getByRole('button', {
      name: 'Dislike comment by Alice Chen (1)',
    })
    expect(dislikeBtn.getAttribute('aria-pressed')).toBe('false')
    await fireEvent.click(dislikeBtn)
    expect(onToggleDislike).toHaveBeenCalledWith(comment.id)

    const rocketPill = screen.getByRole('button', {
      name: 'Remove 🚀 reaction on comment by Alice Chen (2)',
    })
    expect(rocketPill.getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(rocketPill)
    expect(onToggleReaction).toHaveBeenCalledWith(comment.id, '🚀')

    // 1-click on Add reaction directly opens EmojiPicker anchored near the button (no intermediate strip).
    const addReactBtn = screen.getByRole('button', {
      name: 'Add reaction to comment by Alice Chen',
    })
    expect(addReactBtn.getAttribute('aria-haspopup')).toBeNull()
    expect(addReactBtn.getAttribute('aria-expanded')).toBe('false')
    vi.spyOn(addReactBtn, 'getBoundingClientRect').mockReturnValue({
      left: 120,
      top: 100,
      right: 146,
      bottom: 124,
      width: 26,
      height: 24,
      x: 120,
      y: 100,
      toJSON: () => ({}),
    })

    await fireEvent.click(addReactBtn)
    expect(addReactBtn.getAttribute('aria-expanded')).toBe('true')
    const pickerDialog = await screen.findByRole('dialog', {
      name: 'Choose a reaction emoji',
    })
    expect(pickerDialog).toBeTruthy()
    // Portaled to document.body and anchored near the button's viewport rect.
    expect(pickerDialog.closest('.emoji-picker-portal')?.parentElement).toBe(
      document.body,
    )
    expect(pickerDialog.style.left).toBe('120px')
    expect(pickerDialog.style.top).toBe('130px')

    // Pick an emoji from EmojiPicker (native custom event `emoji-click`).
    const emojiEl = pickerDialog.querySelector('emoji-picker')
    expect(emojiEl).not.toBeNull()
    emojiEl?.dispatchEvent(
      new CustomEvent('emoji-click', { detail: { unicode: '🔥' } }),
    )
    await vi.waitFor(() => {
      expect(onToggleReaction).toHaveBeenCalledWith(comment.id, '🔥')
      expect(
        screen.queryByRole('dialog', { name: 'Choose a reaction emoji' }),
      ).toBeNull()
      expect(addReactBtn.getAttribute('aria-expanded')).toBe('false')
      expect(document.activeElement).toBe(addReactBtn)
    })

    // Re-open Add reaction and verify Escape closes the picker and restores focus.
    await fireEvent.click(addReactBtn)
    const pickerDialog2 = await screen.findByRole('dialog', {
      name: 'Choose a reaction emoji',
    })
    await fireEvent.keyDown(pickerDialog2, { key: 'Escape' })
    await vi.waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: 'Choose a reaction emoji' }),
      ).toBeNull()
      expect(document.activeElement).toBe(addReactBtn)
    })

    // Read-only viewer sees static pills with visually-hidden text (zero roleless aria-label)
    // and zero interactive reaction buttons.
    await rerender({
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: false,
      currentUserId: ALICE_ID,
      onToggleLike,
      onToggleDislike,
      onToggleReaction,
    })
    expect(screen.queryByRole('button', { name: /Like comment/i })).toBeNull()
    expect(
      screen.queryByRole('button', { name: /Dislike comment/i }),
    ).toBeNull()
    expect(
      screen.queryByRole('button', { name: /Add reaction to comment/i }),
    ).toBeNull()
    expect(screen.getByText('Liked by Alice Chen')).toBeTruthy()
    expect(screen.getByText('Disliked by bob')).toBeTruthy()
    expect(screen.getByText('🚀 Alice Chen, bob')).toBeTruthy()
    for (const pill of container.querySelectorAll('.comments-reaction-pill')) {
      expect(pill.getAttribute('aria-label')).toBeNull()
    }
  })

  // FR-COMMENT-015, FR-COMMENT-016: defaultPrevented Escape (e.g. closing @/# picker) preserves edit & reply drafts
  it('does not discard edit or reply drafts when Escape is already defaultPrevented', async () => {
    const comment = makeComment({ author: ALICE_ID, body: 'Draft safety' })
    render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      onAddComment: vi.fn(),
      onEditComment: vi.fn(),
    })

    // Open inline edit and dispatch a pre-prevented Escape event inside the form.
    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit comment by Alice Chen' }),
    )
    const editArea = screen.getByLabelText('Edit comment')
    const preventedEditEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    preventedEditEsc.preventDefault()
    editArea.closest('form')?.dispatchEvent(preventedEditEsc)
    expect(screen.getByLabelText('Edit comment')).toBeTruthy()

    // Cancel edit normally, then test reply form with defaultPrevented Escape.
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await fireEvent.click(
      screen.getByRole('button', { name: 'Reply to comment by Alice Chen' }),
    )
    const replyArea = screen.getByLabelText('Write a reply')
    const preventedReplyEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    preventedReplyEsc.preventDefault()
    replyArea.closest('form')?.dispatchEvent(preventedReplyEsc)
    expect(screen.getByLabelText('Write a reply')).toBeTruthy()
  })

  // FR-COMMENT-013
  it('hides composer, title edit, and per-comment mutation buttons for readers', () => {
    const comment = makeComment({ author: ALICE_ID, body: 'Read-only view' })
    render(CommentsBlock, {
      commentsConfig: { title: 'Discussion' },
      comments: [comment],
      users: USERS,
      canWrite: false,
      onAddComment: vi.fn(),
      onEditComment: vi.fn(),
      onToggleResolved: vi.fn(),
      onDeleteComment: vi.fn(),
      onUpdateConfig: vi.fn(),
    })

    expect(screen.getByText('Read-only view')).toBeTruthy()
    expect(screen.queryByLabelText('Add a comment')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Post' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Edit section title' }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: /Edit comment/i })).toBeNull()
    expect(
      screen.queryByRole('button', { name: /Resolve comment/i }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: /Delete comment/i })).toBeNull()
  })

  // FR-COMMENT-020: prominent 16px reaction icons on both writable buttons and read-only pills
  it('renders 16px reaction icons on writable buttons and read-only pills', async () => {
    const comment = makeComment({
      author: ALICE_ID,
      body: 'Reaction sizing check',
      likes: [ALICE_ID],
      dislikes: [BOB_ID],
      reactions: [{ emoji: '🔥', users: [ALICE_ID] }],
    })
    const { container, rerender } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      onToggleLike: vi.fn(),
      onToggleDislike: vi.fn(),
      onToggleReaction: vi.fn(),
    })

    for (const selector of [
      '.comments-like-btn svg',
      '.comments-dislike-btn svg',
      '.comments-reaction-add-btn svg',
    ]) {
      const svg = container.querySelector(selector)
      expect(svg).toBeTruthy()
      expect(svg?.getAttribute('width')).toBe('16')
      expect(svg?.getAttribute('height')).toBe('16')
    }

    await rerender({
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: false,
      currentUserId: ALICE_ID,
    })

    for (const selector of [
      '.comments-like-pill svg',
      '.comments-dislike-pill svg',
    ]) {
      const svg = container.querySelector(selector)
      expect(svg).toBeTruthy()
      expect(svg?.getAttribute('width')).toBe('16')
      expect(svg?.getAttribute('height')).toBe('16')
    }
    expect(
      container.querySelector('.comments-reaction-pill .comments-reaction-emoji')
        ?.textContent?.trim(),
    ).toBe('🔥')
  })

  // FR-COMMENT-022: liked/disliked icons use strokeless filled variants matching outline geometry
  it('renders strokeless filled thumbs-up/down icons for active votes and read-only pills, and outline icons when inactive', async () => {
    const comment = makeComment({
      author: ALICE_ID,
      body: 'Icon state parity',
      likes: [ALICE_ID],
      dislikes: [BOB_ID],
    })
    const { container, rerender } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      onToggleLike: vi.fn(),
      onToggleDislike: vi.fn(),
    })

    // Alice liked, did not dislike: like is strokeless filled, dislike is outline.
    const activeLikeSvg = container.querySelector('.comments-like-btn svg')
    const inactiveDislikeSvg = container.querySelector(
      '.comments-dislike-btn svg',
    )
    expect(activeLikeSvg?.getAttribute('fill')).toBe('currentColor')
    expect(activeLikeSvg?.getAttribute('stroke')).toBe('none')
    expect(activeLikeSvg?.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(activeLikeSvg?.querySelector('rect')).not.toBeNull()
    expect(activeLikeSvg?.querySelector('path')).not.toBeNull()

    expect(inactiveDislikeSvg?.getAttribute('fill')).toBe('none')
    expect(inactiveDislikeSvg?.getAttribute('stroke')).toBe('currentColor')
    expect(inactiveDislikeSvg?.getAttribute('viewBox')).toBe('0 0 16 16')

    // Switch Alice's vote to dislike: like becomes outline, dislike becomes strokeless filled.
    await rerender({
      commentsConfig: {},
      comments: [{ ...comment, likes: [BOB_ID], dislikes: [ALICE_ID] }],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      onToggleLike: vi.fn(),
      onToggleDislike: vi.fn(),
    })

    const inactiveLikeSvg = container.querySelector('.comments-like-btn svg')
    const activeDislikeSvg = container.querySelector(
      '.comments-dislike-btn svg',
    )
    expect(inactiveLikeSvg?.getAttribute('fill')).toBe('none')
    expect(inactiveLikeSvg?.getAttribute('stroke')).toBe('currentColor')

    expect(activeDislikeSvg?.getAttribute('fill')).toBe('currentColor')
    expect(activeDislikeSvg?.getAttribute('stroke')).toBe('none')
    expect(activeDislikeSvg?.querySelector('rect')).not.toBeNull()
    expect(activeDislikeSvg?.querySelector('path')).not.toBeNull()

    // Read-only viewer pills render strokeless filled icons for both likes and dislikes.
    await rerender({
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: false,
      currentUserId: ALICE_ID,
    })

    for (const selector of [
      '.comments-like-pill svg',
      '.comments-dislike-pill svg',
    ]) {
      const svg = container.querySelector(selector)
      expect(svg?.getAttribute('fill')).toBe('currentColor')
      expect(svg?.getAttribute('stroke')).toBe('none')
      expect(svg?.getAttribute('viewBox')).toBe('0 0 16 16')
      expect(svg?.querySelector('rect')).not.toBeNull()
      expect(svg?.querySelector('path')).not.toBeNull()
    }
  })
})
