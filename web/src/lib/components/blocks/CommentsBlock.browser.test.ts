import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { initWasm } from '@/lib/api/wasm'
import { documentId, newSectionId, userId } from '@/lib/models/ids'
import type { CommentEntryState } from '@/lib/models/page/comments'
import type { PageSectionEntry, UserDirectoryEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import CommentsBlock from './CommentsBlock.svelte'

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

describe('CommentsBlock browser UX and $references', () => {
  it('renders non-self @mentions without a background pill, highlights self mentions, and renders prominent reaction icons and emojis', async () => {
    const comment = makeComment({
      body: `<p><span data-user-id="${BOB_ID}" data-user-label="bob" class="user-mention">@bob</span> and <span data-user-id="${ALICE_ID}" data-user-label="alice" class="user-mention">@alice</span> checking <span data-doc-ref="${DOC_SHARED_ID}" data-doc-property="title" class="document-reference">Shared resources</span></p>`,
    })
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

    const [otherMention, selfMention] = await waitFor(
      () => {
        const els = [
          ...container.querySelectorAll<HTMLElement>(
            '.comments-body-rich .user-mention',
          ),
        ]
        if (els.length < 2) throw new Error('mentions missing')
        return els
      },
      { timeout: 5000 },
    )
    expect(otherMention.classList.contains('user-mention-self')).toBe(false)
    expect(getComputedStyle(otherMention).backgroundColor).toBe(
      'rgba(0, 0, 0, 0)',
    )
    expect(selfMention.classList.contains('user-mention-self')).toBe(true)
    expect(getComputedStyle(selfMention).backgroundColor).not.toBe(
      'rgba(0, 0, 0, 0)',
    )

    const likeBtn = container.querySelector<HTMLElement>('.comments-like-btn')
    const likeSvg = likeBtn?.querySelector('svg')
    const emojiSpan = container.querySelector<HTMLElement>(
      '.comments-reaction-emoji',
    )
    if (!likeBtn || !emojiSpan) throw new Error('reaction controls missing')
    expect(likeBtn.getBoundingClientRect().height).toBeGreaterThanOrEqual(28)
    expect(likeSvg?.getBoundingClientRect().width).toBeGreaterThanOrEqual(15.5)
    expect(likeSvg?.getBoundingClientRect().height).toBeGreaterThanOrEqual(15.5)
    expect(
      parseFloat(getComputedStyle(emojiSpan).fontSize),
    ).toBeGreaterThanOrEqual(16)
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
    expect(staticLikeSvg?.getBoundingClientRect().width).toBeGreaterThanOrEqual(
      15.5,
    )
    expect(
      parseFloat(getComputedStyle(staticEmoji).fontSize),
    ).toBeGreaterThanOrEqual(16)
  })
  it('renders strokeless filled thumb icons with cuff separation and zero size shift on toggle', async () => {
    const comment = makeComment({ likes: [ALICE_ID], dislikes: [BOB_ID] })
    const { container, rerender } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
      onToggleLike: vi.fn(),
      onToggleDislike: vi.fn(),
    })

    const likeBtn = container.querySelector<HTMLElement>('.comments-like-btn')
    const dislikeBtn = container.querySelector<HTMLElement>(
      '.comments-dislike-btn',
    )
    const likeSvg = likeBtn?.querySelector('svg')
    const dislikeSvg = dislikeBtn?.querySelector('svg')
    if (!likeBtn || !dislikeBtn || !likeSvg || !dislikeSvg) {
      throw new Error('like/dislike buttons missing')
    }
    const likePath = likeSvg.querySelector('path')
    const likeCuff = likeSvg.querySelector('rect')
    const dislikePaths = [...dislikeSvg.querySelectorAll('path')]
    if (!likePath || !likeCuff || dislikePaths.length !== 2) {
      throw new Error('expected filled cuff+hand and two outline paths')
    }
    const activeColor = getComputedStyle(likeBtn).color
    const inactiveColor = getComputedStyle(dislikeBtn).color
    expect(getComputedStyle(likePath).fill).toBe(activeColor)
    expect(getComputedStyle(likePath).stroke).toBe('none')
    expect(getComputedStyle(likeCuff).fill).toBe(activeColor)
    expect(getComputedStyle(likeCuff).stroke).toBe('none')
    for (const outlinePath of dislikePaths) {
      expect(getComputedStyle(outlinePath).fill).toBe('none')
      expect(getComputedStyle(outlinePath).stroke).toBe(inactiveColor)
    }
    const likeCuffRect = likeCuff.getBoundingClientRect()
    const likeHandRect = likePath.getBoundingClientRect()
    expect(likeCuffRect.right).toBeLessThan(likeHandRect.left)

    const beforeLikeBox = likeSvg.getBoundingClientRect()
    const beforeDislikeBox = dislikeSvg.getBoundingClientRect()
    await rerender({
      commentsConfig: {},
      comments: [{ ...comment, likes: [BOB_ID], dislikes: [ALICE_ID] }],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
      onToggleLike: vi.fn(),
      onToggleDislike: vi.fn(),
    })

    const toggledLikeBtn =
      container.querySelector<HTMLElement>('.comments-like-btn')
    const toggledDislikeBtn = container.querySelector<HTMLElement>(
      '.comments-dislike-btn',
    )
    const toggledLikeSvg = toggledLikeBtn?.querySelector('svg')
    const toggledDislikeSvg = toggledDislikeBtn?.querySelector('svg')
    const toggledLikePaths = [
      ...(toggledLikeSvg?.querySelectorAll('path') ?? []),
    ]
    const toggledDislikePath = toggledDislikeSvg?.querySelector('path')
    const toggledDislikeCuff = toggledDislikeSvg?.querySelector('rect')
    if (
      !toggledLikeBtn ||
      !toggledDislikeBtn ||
      !toggledLikeSvg ||
      !toggledDislikeSvg ||
      toggledLikePaths.length !== 2 ||
      !toggledDislikePath ||
      !toggledDislikeCuff
    ) {
      throw new Error('toggled icons missing')
    }
    const toggledLikeBtnColor = getComputedStyle(toggledLikeBtn).color
    for (const outlinePath of toggledLikePaths) {
      expect(getComputedStyle(outlinePath).fill).toBe('none')
      expect(getComputedStyle(outlinePath).stroke).toBe(toggledLikeBtnColor)
    }
    expect(getComputedStyle(toggledDislikePath).fill).toBe(
      getComputedStyle(toggledDislikeBtn).color,
    )
    expect(getComputedStyle(toggledDislikePath).stroke).toBe('none')
    expect(getComputedStyle(toggledDislikeCuff).fill).toBe(
      getComputedStyle(toggledDislikeBtn).color,
    )
    expect(getComputedStyle(toggledDislikeCuff).stroke).toBe('none')
    await waitFor(() => {
      for (const outlinePath of toggledLikePaths) {
        expect(getComputedStyle(outlinePath).stroke).toBe(inactiveColor)
      }
      expect(getComputedStyle(toggledDislikePath).fill).toBe(activeColor)
      expect(getComputedStyle(toggledDislikeCuff).fill).toBe(activeColor)
    })
    expect(toggledDislikeCuff.getBoundingClientRect().right).toBeLessThan(
      toggledDislikePath.getBoundingClientRect().left,
    )
    const afterLikeBox = toggledLikeSvg.getBoundingClientRect()
    const afterDislikeBox = toggledDislikeSvg.getBoundingClientRect()
    expect(Math.abs(afterLikeBox.width - beforeLikeBox.width)).toBeLessThan(0.5)
    expect(Math.abs(afterLikeBox.height - beforeLikeBox.height)).toBeLessThan(
      0.5,
    )
    expect(
      Math.abs(afterDislikeBox.width - beforeDislikeBox.width),
    ).toBeLessThan(0.5)
    expect(
      Math.abs(afterDislikeBox.height - beforeDislikeBox.height),
    ).toBeLessThan(0.5)
    await rerender({
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: false,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
    })

    for (const selector of ['.comments-like-pill', '.comments-dislike-pill']) {
      const pill = container.querySelector<HTMLElement>(selector)
      const pillSvg = pill?.querySelector('svg')
      const pillPath = pillSvg?.querySelector('path')
      const pillCuff = pillSvg?.querySelector('rect')
      const pillCount = pill?.querySelector<HTMLElement>(
        '.comments-reaction-count',
      )
      if (!pill || !pillSvg || !pillPath || !pillCuff || !pillCount) {
        throw new Error(`read-only pill missing: ${selector}`)
      }
      expect(pillSvg.parentElement).toBe(pill)
      const pillColor = getComputedStyle(pill).color
      expect(getComputedStyle(pillPath).fill).toBe(pillColor)
      expect(getComputedStyle(pillPath).stroke).toBe('none')
      expect(getComputedStyle(pillCuff).fill).toBe(pillColor)
      expect(getComputedStyle(pillCuff).stroke).toBe('none')
      expect(pillCuff.getBoundingClientRect().right).toBeLessThan(
        pillPath.getBoundingClientRect().left,
      )
      const svgBox = pillSvg.getBoundingClientRect()
      const countBox = pillCount.getBoundingClientRect()
      const svgMidY = svgBox.top + svgBox.height / 2
      const countMidY = countBox.top + countBox.height / 2
      expect(Math.abs(svgMidY - countMidY)).toBeLessThan(1.5)
    }
  })
  it('supports search-input keyboard selection of $references inside the comment composer without premature form submission', async () => {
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
    const resolveReferencePropertyValue = vi.fn(async (id: string) =>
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
    await userEvent.keyboard('$')

    const search = await waitFor(() => {
      const el = document.querySelector<HTMLInputElement>(
        '.reference-picker-search',
      )
      if (!el) throw new Error('reference picker search missing')
      return el
    })
    await userEvent.click(search)
    expect(document.activeElement).toBe(search)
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
    await userEvent.keyboard('{Enter}')
    await waitFor(() =>
      expect(
        composer.querySelector(
          `[data-doc-ref="${DOC_SHARED_ID}"][data-doc-section="${HEADING_BLOCK_ID}"]`,
        ),
      ).not.toBeNull(),
    )
    expect(onAddComment).not.toHaveBeenCalled()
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
    await userEvent.keyboard(' $')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).not.toBeNull(),
    )

    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )
    expect(container.querySelector('form.comments-edit-form')).not.toBeNull()

    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(container.querySelector('form.comments-edit-form')).toBeNull()
      expect(document.activeElement).toBe(
        container.querySelector('button[title="Edit comment"]'),
      )
    })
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
    await userEvent.keyboard('$')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).not.toBeNull(),
    )

    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )
    expect(container.querySelector('form.comments-reply-form')).not.toBeNull()

    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(container.querySelector('form.comments-reply-form')).toBeNull()
      expect(document.activeElement).toBe(
        container.querySelector('button.comments-reply-trigger'),
      )
    })
  })
  it('opens a visibly :popover-open portaled EmojiPicker anchored to Add reaction, toggles closed on 2nd click, and records picked emoji', async () => {
    const comment = makeComment()
    const onToggleReaction = vi.fn()
    const { container } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [comment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
      onAddComment: vi.fn(),
      onToggleReaction,
    })

    const addReactionBtn = container.querySelector<HTMLButtonElement>(
      'button.comments-reaction-add-btn',
    )
    if (!addReactionBtn) throw new Error('missing Add reaction button')
    const btnRect = addReactionBtn.getBoundingClientRect()

    await userEvent.click(addReactionBtn)
    const popover = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>('.emoji-picker-popover')
        if (!el?.matches(':popover-open')) {
          throw new Error('emoji picker not visibly open')
        }
        return el
      },
      { timeout: 5000 },
    )
    expect(popover.closest('.emoji-picker-portal')?.parentElement).toBe(
      document.body,
    )
    const popRect = popover.getBoundingClientRect()
    expect(popRect.width).toBeGreaterThan(200)
    expect(popRect.height).toBeGreaterThan(200)
    expect(Math.abs(popRect.left - btnRect.left)).toBeLessThan(260)
    await userEvent.click(addReactionBtn)
    await waitFor(() => {
      expect(document.querySelector('.emoji-picker-popover')).toBeNull()
    })
    await userEvent.click(addReactionBtn)
    const pickerEl = await waitFor(
      () => {
        const el = document.querySelector<HTMLElement>(
          '.emoji-picker-popover emoji-picker',
        )
        if (!el) throw new Error('emoji-picker element missing')
        return el
      },
      { timeout: 5000 },
    )
    pickerEl.dispatchEvent(
      new CustomEvent('emoji-click', { detail: { unicode: '🚀' } }),
    )
    await waitFor(() => {
      expect(onToggleReaction).toHaveBeenCalledExactlyOnceWith(comment.id, '🚀')
      expect(document.querySelector('.emoji-picker-popover')).toBeNull()
    })
  })

  it('navigates between comments and replies with ArrowDown/ArrowUp even inside a contenteditable flow editor widget frame', async () => {
    const root1 = makeComment({
      id: newSectionId(),
      body: '<p>First thread root</p>',
    })
    const reply1 = makeComment({
      id: newSectionId(),
      replyTo: root1.id,
      author: BOB_ID,
      body: '<p>Reply inside first thread</p>',
    })
    const root2 = makeComment({
      id: newSectionId(),
      body: '<p>Second thread root</p>',
    })
    const flowEditor = document.createElement('div')
    flowEditor.setAttribute('contenteditable', 'true')
    flowEditor.setAttribute('data-flow-editor', '')
    const widgetFrame = document.createElement('div')
    widgetFrame.setAttribute('contenteditable', 'false')
    widgetFrame.setAttribute('data-section-widget-frame', '')
    flowEditor.append(widgetFrame)
    document.body.append(flowEditor)
    const onNavigate = vi.fn()
    try {
      const { container } = render(CommentsBlock, {
        target: widgetFrame,
        props: {
          commentsConfig: {},
          comments: [root1, reply1, root2],
          users: USERS,
          canWrite: true,
          currentUserId: ALICE_ID,
          currentUser: { id: ALICE_ID, username: 'alice' },
          onNavigate,
        },
      })

      const [item0, item1, item2] = [
        ...container.querySelectorAll<HTMLElement>('[data-comment-id]'),
      ]
      expect(item0?.dataset.commentId).toBe(root1.id)
      expect(item1?.dataset.commentId).toBe(reply1.id)
      expect(item2?.dataset.commentId).toBe(root2.id)

      const firstEditor = await waitFor(
        () => {
          const el = item0?.querySelector<HTMLElement>(
            '.comments-body-rich .ProseMirror',
          )
          if (!el) throw new Error('comment editor missing')
          return el
        },
        { timeout: 5000 },
      )
      firstEditor.focus()
      await userEvent.keyboard('{ArrowDown}')
      expect(document.activeElement).toBe(item1)

      await userEvent.keyboard('{ArrowDown}')
      expect(document.activeElement).toBe(item2)

      await userEvent.keyboard('{ArrowDown}')
      expect(onNavigate).toHaveBeenCalledWith(1, 'line')

      item2.focus()
      await userEvent.keyboard('{ArrowUp}')
      expect(document.activeElement).toBe(item1)
      await userEvent.keyboard('{ArrowUp}')
      expect(document.activeElement).toBe(item0)
      await userEvent.keyboard('{ArrowUp}')
      expect(onNavigate).toHaveBeenCalledWith(-1, 'line')
    } finally {
      flowEditor.remove()
    }
  })

  it('applies Bold from the floating toolbar after blurring and re-selecting the whole comment draft inside PageSections', async () => {
    await initWasm()
    const prevPaddingTop = document.body.style.paddingTop
    document.body.style.paddingTop = '120px'

    const framePoint = (x: number, y: number): { x: number; y: number } => {
      const frame = window.frameElement?.getBoundingClientRect()
      const scale =
        frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
      return {
        x: Math.round((frame?.left ?? 0) + x * scale),
        y: Math.round((frame?.top ?? 0) + y * scale),
      }
    }
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const cdpClickAt = async (x: number, y: number) => {
      const pt = framePoint(x, y)
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...pt,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        ...pt,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        ...pt,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })
    }
    const drag = async (
      from: { x: number; y: number },
      to: { x: number; y: number },
      steps: number,
    ) => {
      const p1 = framePoint(from.x, from.y)
      const p2 = framePoint(to.x, to.y)
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...p1,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        ...p1,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      })
      for (let i = 1; i <= steps; i += 1) {
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: Math.round(p1.x + ((p2.x - p1.x) * i) / steps),
          y: Math.round(p1.y + ((p2.y - p1.y) * i) / steps),
          button: 'left',
          buttons: 1,
        })
      }
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        ...p2,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })
    }

    const visibleToolbars = () =>
      [
        ...document.body.querySelectorAll<HTMLElement>(
          ':scope > .rich-text-toolbar',
        ),
      ].filter((el) => getComputedStyle(el).visibility !== 'hidden')

    const clickVisibleBold = async (label: string) => {
      const boldBtn = await waitFor(
        () => {
          const toolbars = visibleToolbars()
          if (toolbars.length !== 1) {
            throw new Error(
              `[${label}] expected 1 visible toolbar, got ${toolbars.length}`,
            )
          }
          const btn = toolbars[0]?.querySelector<HTMLButtonElement>(
            'button[aria-label="Bold"]',
          )
          if (!btn) throw new Error(`[${label}] Bold button missing`)
          return btn
        },
        { timeout: 2000 },
      )
      const rect = boldBtn.getBoundingClientRect()
      await cdpClickAt(rect.left + rect.width / 2, rect.top + rect.height / 2)
    }

    const sections: PageSectionEntry[] = [
      { id: newSectionId(), type: 'text', value: '<p>Page intro</p>' },
      { id: newSectionId(), type: 'comments', comments: {} },
      { id: newSectionId(), type: 'text', value: '<p>Page outro</p>' },
    ]
    const view = render(PageSectionsHarness, {
      props: {
        sections,
        newSectionAfterKey: null,
        pageCanWrite: true,
        commentsFor: () => [],
        onAddComment: vi.fn(),
        networkOnline: true,
      },
    })

    const outsideBtn = document.createElement('button')
    outsideBtn.type = 'button'
    outsideBtn.textContent = 'Outside'
    document.body.appendChild(outsideBtn)

    try {
      const composer = await waitFor(
        () => {
          const el = view.container.querySelector<HTMLElement>(
            '.comments-composer .ProseMirror',
          )
          if (!el) throw new Error('composer missing')
          return el
        },
        { timeout: 5000 },
      )

      const blurComposer = async () => {
        await userEvent.click(outsideBtn)
        window.getSelection()?.removeAllRanges()
        await waitFor(() => expect(visibleToolbars()).toHaveLength(0))
      }

      await userEvent.click(composer)
      await userEvent.keyboard('Hello bold world')
      await waitFor(() =>
        expect(composer.innerHTML).toBe('<p>Hello bold world</p>'),
      )

      await blurComposer()

      await userEvent.click(composer)
      await userEvent.keyboard('{Control>}a{/Control}')
      await clickVisibleBold('ctrl-a')
      await waitFor(() =>
        expect(composer.querySelector('strong')?.textContent).toBe(
          'Hello bold world',
        ),
      )

      await blurComposer()

      const paragraph = composer.querySelector('p')
      const inputBox = composer.closest<HTMLElement>('.comments-rich-input')
      if (!paragraph || !inputBox) throw new Error('comment draft box missing')
      const textRange = document.createRange()
      textRange.selectNodeContents(paragraph)
      const textRect = textRange.getBoundingClientRect()
      const boxRect = inputBox.getBoundingClientRect()

      await drag(
        { x: textRect.right + 10, y: textRect.top + textRect.height / 2 },
        { x: boxRect.left - 10, y: textRect.top + textRect.height / 2 },
        6,
      )
      await clickVisibleBold('rtl-pad')
      await waitFor(() => expect(composer.querySelector('strong')).toBeNull())

      await blurComposer()

      const pRect = paragraph.getBoundingClientRect()
      await drag(
        { x: textRect.left + 2, y: textRect.top + textRect.height / 2 },
        { x: pRect.right + 40, y: pRect.bottom + 80 },
        1,
      )
      await clickVisibleBold('fast-ltr')
      await waitFor(() =>
        expect(composer.querySelector('strong')?.textContent).toBe(
          'Hello bold world',
        ),
      )
    } finally {
      outsideBtn.remove()
      view.unmount()
      document.body.style.paddingTop = prevPaddingTop
    }
  })

  it('clips and curves the focused left accent border cleanly along large rounded card corners', async () => {
    const prevBg = document.body.style.background
    const prevPad = document.body.style.padding
    document.body.style.background = 'rgb(20, 24, 32)'
    document.body.style.padding = '24px'

    const host = document.createElement('div')
    host.style.setProperty('--radius-lg', '16px')
    host.style.setProperty('--accent', 'rgb(0, 230, 118)')
    host.style.setProperty('--border', 'rgb(52, 60, 74)')
    host.style.setProperty('--surface', 'rgb(28, 33, 44)')
    host.style.setProperty('--sidebar', 'rgb(24, 28, 38)')
    host.style.setProperty('--page', 'rgb(20, 24, 32)')
    host.style.setProperty('--text', 'rgb(235, 240, 248)')
    host.style.width = '520px'
    document.body.appendChild(host)

    const view = render(CommentsBlock, {
      target: host,
      props: {
        commentsConfig: {},
        comments: [makeComment()],
        users: USERS,
        sectionFocused: true,
        canWrite: true,
        currentUserId: ALICE_ID,
        currentUser: { id: ALICE_ID, username: 'alice' },
        onAddComment: vi.fn(),
      },
    })

    try {
      const card = view.container.querySelector<HTMLElement>('.comments-card')
      if (!card) throw new Error('comments card missing')
      const rect = card.getBoundingClientRect()
      const pad = 4
      const clipX = Math.max(0, Math.floor(rect.left) - pad)
      const clipY = Math.max(0, Math.floor(rect.top) - pad)
      const clipWidth = Math.ceil(rect.width) + pad * 2
      const clipHeight = Math.ceil(rect.height) + pad * 2

      const session = cdp() as unknown as {
        send: (
          method: string,
          params: object,
        ) => Promise<{ data: string }>
      }
      const { data } = await session.send('Page.captureScreenshot', {
        format: 'png',
        clip: {
          x: clipX,
          y: clipY,
          width: clipWidth,
          height: clipHeight,
          scale: 1,
        },
      })
      const img = new Image()
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('screenshot decode failed'))
        img.src = `data:image/png;base64,${data}`
      })
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('2d context missing')
      ctx.drawImage(img, 0, 0)

      const pixelAt = (pageX: number, pageY: number) => {
        const px = Math.round(pageX - clipX)
        const py = Math.round(pageY - clipY)
        const [r, g, b] = ctx.getImageData(px, py, 1, 1).data
        return { r, g, b }
      }
      const isAccentGreen = (p: { r: number; g: number; b: number }) =>
        p.g > 150 && p.g - p.r > 80

      const topOutside = pixelAt(rect.left + 2, rect.top + 2)
      const bottomOutside = pixelAt(rect.left + 2, rect.bottom - 2)
      const midLeft = pixelAt(rect.left + 2, rect.top + rect.height / 2)
      const topCurve = pixelAt(rect.left + 6, rect.top + 6)
      const bottomCurve = pixelAt(rect.left + 6, rect.bottom - 6)

      expect(
        isAccentGreen(topOutside),
        `top-left outside corner leaked green: ${JSON.stringify(topOutside)}`,
      ).toBe(false)
      expect(
        isAccentGreen(bottomOutside),
        `bottom-left outside corner leaked green: ${JSON.stringify(bottomOutside)}`,
      ).toBe(false)
      expect(
        isAccentGreen(midLeft),
        `left focus accent missing on straight edge: ${JSON.stringify(midLeft)}`,
      ).toBe(true)
      expect(
        isAccentGreen(topCurve),
        `left focus accent missing along top-left curve: ${JSON.stringify(topCurve)}`,
      ).toBe(true)
      expect(
        isAccentGreen(bottomCurve),
        `left focus accent missing along bottom-left curve: ${JSON.stringify(bottomCurve)}`,
      ).toBe(true)
    } finally {
      view.unmount()
      host.remove()
      document.body.style.background = prevBg
      document.body.style.padding = prevPad
    }
  })

  it('keeps comment header actions inline and reaction pills visually compact with expanded touch hit areas on coarse pointers', async () => {
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const host = document.createElement('div')
    host.style.width = '358px'
    document.body.appendChild(host)
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })
    await session.send('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 5,
    })
    const view = render(CommentsBlock, {
      target: host,
      props: {
        commentsConfig: {},
        comments: [
          makeComment({
            likes: [],
            dislikes: [],
            reactions: [],
            body: '<p>Compact touch layout</p>',
          }),
        ],
        users: USERS,
        canWrite: true,
        currentUserId: ALICE_ID,
        currentUser: { id: ALICE_ID, username: 'alice' },
        onAddComment: vi.fn(),
        onToggleResolved: vi.fn(),
        onEditComment: vi.fn(),
        onDeleteComment: vi.fn(),
        onToggleLike: vi.fn(),
        onToggleDislike: vi.fn(),
        onToggleReaction: vi.fn(),
      },
    })
    try {
      await waitFor(() => {
        expect(matchMedia('(pointer: coarse)').matches).toBe(true)
      })
      const authorMeta = view.container.querySelector<HTMLElement>(
        '.comments-author-meta',
      )
      const itemActions = view.container.querySelector<HTMLElement>(
        '.comments-item-actions',
      )
      const likeBtn =
        view.container.querySelector<HTMLElement>('.comments-like-btn')
      const addReactionBtn = view.container.querySelector<HTMLElement>(
        '.comments-reaction-add-btn',
      )
      const postBtn = view.container.querySelector<HTMLElement>(
        'form.comments-composer button[type="submit"]',
      )
      if (
        !authorMeta ||
        !itemActions ||
        !likeBtn ||
        !addReactionBtn ||
        !postBtn
      ) {
        throw new Error('comment controls missing')
      }

      const authorRect = authorMeta.getBoundingClientRect()
      const actionsRect = itemActions.getBoundingClientRect()
      expect(Math.abs(authorRect.top - actionsRect.top)).toBeLessThan(12)

      const likeRect = likeBtn.getBoundingClientRect()
      const addRect = addReactionBtn.getBoundingClientRect()
      expect(likeRect.height).toBeGreaterThanOrEqual(28)
      expect(likeRect.height).toBeLessThanOrEqual(32)
      expect(addRect.height).toBeGreaterThanOrEqual(28)
      expect(addRect.height).toBeLessThanOrEqual(32)

      const likeAfter = getComputedStyle(likeBtn, '::after')
      expect(likeAfter.content).toBe('""')
      expect(parseFloat(likeAfter.top)).toBeLessThanOrEqual(-6)

      const postRect = postBtn.getBoundingClientRect()
      const footerRect = postBtn
        .closest('.comments-form-footer')
        ?.getBoundingClientRect()
      expect(postRect.height).toBeGreaterThanOrEqual(30)
      expect(postRect.height).toBeLessThanOrEqual(36)
      expect(postRect.width).toBeGreaterThanOrEqual(52)
      if (footerRect) {
        expect(Math.abs(footerRect.right - postRect.right)).toBeLessThan(2)
      }
    } finally {
      view.unmount()
      host.remove()
      await session.send('Emulation.setTouchEmulationEnabled', {
        enabled: true,
      })
      await session.send('Emulation.clearDeviceMetricsOverride', {})
      await page.viewport(413, 896)
      await page.viewport(414, 896)
    }
  })

  it('uses softened green tones for the resolved badge and active resolve button', async () => {
    const resolvedComment = makeComment({ resolved: true })
    const { container } = render(CommentsBlock, {
      commentsConfig: {},
      comments: [resolvedComment],
      users: USERS,
      canWrite: true,
      currentUserId: ALICE_ID,
      currentUser: { id: ALICE_ID, username: 'alice' },
      onToggleResolved: vi.fn(),
    })

    const showResolvedBtn = container.querySelector<HTMLButtonElement>(
      '.comments-filter-toggle',
    )
    if (!showResolvedBtn) throw new Error('show resolved button missing')
    await userEvent.click(showResolvedBtn)

    const badge = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        '.comments-resolved-badge',
      )
      if (!el) throw new Error('resolved badge missing')
      return el
    })
    const resolveBtn = container.querySelector<HTMLButtonElement>(
      '.comments-icon-btn.is-active',
    )
    if (!resolveBtn) throw new Error('active resolve button missing')

    const rootStyles = getComputedStyle(document.documentElement)
    const probe = document.createElement('div')
    probe.style.color = rootStyles.getPropertyValue('--good').trim()
    probe.style.backgroundColor = rootStyles
      .getPropertyValue('--good-bg')
      .trim()
    document.body.append(probe)
    const rawGood = getComputedStyle(probe).color
    const rawGoodBg = getComputedStyle(probe).backgroundColor
    probe.remove()

    const badgeStyles = getComputedStyle(badge)
    expect(badgeStyles.color).not.toBe(rawGood)
    expect(badgeStyles.backgroundColor).not.toBe(rawGoodBg)
    expect(badgeStyles.borderTopColor).not.toBe(rawGood)

    const resolveBtnStyles = getComputedStyle(resolveBtn)
    expect(resolveBtnStyles.color).not.toBe(rawGood)
    expect(resolveBtnStyles.backgroundColor).not.toBe(rawGoodBg)
    expect(resolveBtnStyles.borderTopColor).not.toBe(rawGood)
  })
})
