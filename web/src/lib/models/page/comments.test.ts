import { afterEach, describe, expect, it, vi } from 'vitest'
import { newSectionId, userId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import {
  COMMENT_BLOCK_TYPE,
  commentBodyPlainText,
  commentDislikeFieldKey,
  commentLikeFieldKey,
  commentReactionFieldKey,
  commentsFromBlocks,
  commentThreads,
  extractCommentMentionIds,
  formatCommentFullTime,
  formatCommentTime,
  isCommentBlock,
  MAX_COMMENT_HTML_LENGTH,
  MAX_COMMENT_LENGTH,
  MAX_COMMENTS_TITLE_LENGTH,
  normalizeComment,
  normalizeCommentBody,
  normalizeCommentsConfigForWrite,
  normalizeReactionEmoji,
  parseCommentsConfig,
} from './comments'

const ALICE = userId('0190a000-0000-7000-8000-0000000000a1')
const BOB = userId('0190a000-0000-7000-8000-0000000000b2')
const CAROL = userId('0190a000-0000-7000-8000-0000000000c3')

describe('comments model', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('parseCommentsConfig', () => {
    it('accepts an empty object or a trimmed title and drops invalid shapes', () => {
      expect(parseCommentsConfig({})).toEqual({})
      expect(parseCommentsConfig({ title: '  Design feedback  ' })).toEqual({
        title: 'Design feedback',
      })
      expect(parseCommentsConfig({ title: '   ' })).toEqual({})
      expect(parseCommentsConfig({ title: 42, extra: true })).toEqual({})
      expect(parseCommentsConfig(null)).toBeUndefined()
      expect(parseCommentsConfig(undefined)).toBeUndefined()
      expect(parseCommentsConfig('Comments')).toBeUndefined()
      expect(parseCommentsConfig(['Comments'])).toBeUndefined()
    })

    it('caps overlong stored titles without mutating the input record', () => {
      const raw = { title: 'a'.repeat(MAX_COMMENTS_TITLE_LENGTH + 40) }
      const parsed = parseCommentsConfig(raw)
      expect(parsed?.title).toHaveLength(MAX_COMMENTS_TITLE_LENGTH)
      expect(raw.title).toHaveLength(MAX_COMMENTS_TITLE_LENGTH + 40)
    })
  })
  describe('normalizeCommentsConfigForWrite', () => {
    it('omits blank titles and rejects titles exceeding MAX_COMMENTS_TITLE_LENGTH', () => {
      expect(normalizeCommentsConfigForWrite({})).toEqual({})
      expect(normalizeCommentsConfigForWrite({ title: '   ' })).toEqual({})
      expect(
        normalizeCommentsConfigForWrite({ title: '  Sprint notes  ' }),
      ).toEqual({ title: 'Sprint notes' })
      expect(
        normalizeCommentsConfigForWrite({
          title: 'x'.repeat(MAX_COMMENTS_TITLE_LENGTH),
        }),
      ).toEqual({ title: 'x'.repeat(MAX_COMMENTS_TITLE_LENGTH) })
      expect(
        normalizeCommentsConfigForWrite({
          title: 'x'.repeat(MAX_COMMENTS_TITLE_LENGTH + 1),
        }),
      ).toBeNull()
    })
  })
  describe('normalizeCommentBody', () => {
    it('trims valid bodies and rejects blank or over-limit bodies', () => {
      expect(normalizeCommentBody('  Hello\nworld  ')).toBe('Hello\nworld')
      expect(normalizeCommentBody('')).toBeNull()
      expect(normalizeCommentBody('   \n\t  ')).toBeNull()
      expect(normalizeCommentBody('c'.repeat(MAX_COMMENT_LENGTH))).toHaveLength(
        MAX_COMMENT_LENGTH,
      )
      expect(
        normalizeCommentBody('c'.repeat(MAX_COMMENT_LENGTH + 1)),
      ).toBeNull()
    })
    it('validates rich-text HTML bodies by plain-text length and HTML size bound', () => {
      expect(
        normalizeCommentBody('  <p>Hello <strong>world</strong></p>  '),
      ).toBe('<p>Hello <strong>world</strong></p>')
      expect(normalizeCommentBody('<p></p>')).toBeNull()
      expect(normalizeCommentBody('<p>   <br></p>')).toBeNull()
      expect(
        normalizeCommentBody(`<p>${'x'.repeat(MAX_COMMENT_LENGTH + 1)}</p>`),
      ).toBeNull()
      expect(
        normalizeCommentBody(
          `<p>${'<span>a</span>'.repeat(Math.ceil(MAX_COMMENT_HTML_LENGTH / 10))}</p>`,
        ),
      ).toBeNull()
      expect(commentBodyPlainText('<p>Hello <strong>team</strong></p>')).toBe(
        'Hello team',
      )
    })
    it('strips HTML tags safely without relying on DOMParser', () => {
      vi.stubGlobal('DOMParser', undefined)
      expect(
        commentBodyPlainText('<p>Hello <a title="1>2">team</a></p>'),
      ).toBe('Hello team')
      expect(
        commentBodyPlainText('<scr<script>ipt>alert(1)</script>'),
      ).not.toContain('<script')
      expect(normalizeCommentBody('<p><span></span></p>')).toBeNull()
      expect(normalizeCommentBody('<p>Offline fallback</p>')).toBe(
        '<p>Offline fallback</p>',
      )
      expect(normalizeCommentBody('<p><hr></p>')).toBe('<p><hr></p>')
      expect(normalizeCommentBody('<p><img src="/api/blobs/1"></p>')).toBe(
        '<p><img src="/api/blobs/1"></p>',
      )
      expect(normalizeCommentBody('<p><hrx></hrx></p>')).toBeNull()
    })
    it('decodes HTML entities once and ignores comments, scripts, and styles', () => {
      expect(
        commentBodyPlainText(
          '<p>A &amp; B &lt; C &gt; D &quot;q&quot; &#39;s&#39; &#65; &#x42;</p>',
        ),
      ).toBe('A & B < C > D "q" \'s\' A B')
      expect(
        commentBodyPlainText('<p>&amp;lt;script&amp;gt;1 &lt; 2</p>'),
      ).toBe('&lt;script&gt;1 < 2')
      expect(commentBodyPlainText('<p>1 < 2 and 3 > 2</p>')).toBe(
        '1 < 2 and 3 > 2',
      )
      expect(normalizeCommentBody('<p>&nbsp;</p>')).toBeNull()
      expect(
        commentBodyPlainText(
          '<p>Hi<!-- hidden --> <script>alert(1)</script><style>.a{color:red}</style>there</p>',
        ),
      ).toBe('Hi there')
      expect(
        normalizeCommentBody('<script>alert(1)</script><style>body{}</style>'),
      ).toBeNull()
      expect(
        normalizeCommentBody('<!-- <img src="/x"> --><p></p>'),
      ).toBeNull()
    })
  })
  describe('extractCommentMentionIds', () => {
    it('extracts sorted unique valid user IDs without DOM parsing or script execution', () => {
      const domParserSpy = vi.fn(() => {
        throw new Error('DOMParser must not be invoked')
      })
      vi.stubGlobal('DOMParser', domParserSpy)
      const html =
        `<p>Ping <span data-user-id="${BOB}">@bob</span> and ` +
        `<span DATA-USER-ID='${ALICE}'>@alice</span> and ` +
        `<span data-user-id=${BOB}>@bob</span> ` +
        `<span x-data-user-id="${CAROL}">@ignored</span>` +
        `<span data-user-id="not-a-uuid">@bad</span>` +
        `<!-- <span data-user-id="${CAROL}">@commented</span> -->` +
        `<script>var x = '<span data-user-id="${CAROL}"></span>'</script>` +
        `<img src=x onerror="window.__commentXss=1"></p>`
      expect(extractCommentMentionIds(html)).toEqual([ALICE, BOB])
      expect(extractCommentMentionIds('plain text @alice')).toEqual([])
      expect(domParserSpy).not.toHaveBeenCalled()
      expect(
        (globalThis as { __commentXss?: unknown }).__commentXss,
      ).toBeUndefined()
    })
  })
  describe('normalizeReactionEmoji', () => {
    it('accepts single grapheme emoji clusters and rejects invalid or delimiter strings', () => {
      expect(normalizeReactionEmoji('👍')).toBe('👍')
      expect(normalizeReactionEmoji('  ❤️  ')).toBe('❤️')
      expect(normalizeReactionEmoji('👨‍👩‍👧‍👦')).toBe('👨‍👩‍👧‍👦')
      expect(normalizeReactionEmoji('')).toBeNull()
      expect(normalizeReactionEmoji('   ')).toBeNull()
      expect(normalizeReactionEmoji('👍🔥')).toBeNull()
      expect(normalizeReactionEmoji('a|b')).toBeNull()
      expect(normalizeReactionEmoji('a:b')).toBeNull()
      expect(normalizeReactionEmoji('a b')).toBeNull()
      expect(normalizeReactionEmoji('\u0007')).toBeNull()
      expect(normalizeReactionEmoji('x'.repeat(33))).toBeNull()
    })
  })
  describe('isCommentBlock & normalizeComment', () => {
    it('normalizes valid comment blocks and ignores unknown fields', () => {
      const id = newSectionId()
      const block: CoreBlock = {
        id,
        type: COMMENT_BLOCK_TYPE,
        author: ALICE,
        body: 'Looks good!\nShip it.',
        createdAt: '2026-12-11T10:00:00.000Z',
        editedAt: '2026-12-11T10:05:00.000Z',
        resolved: true,
        unknownField: 'keep untouched',
      }
      expect(isCommentBlock(block)).toBe(true)
      expect(normalizeComment(block)).toEqual({
        id,
        author: ALICE,
        body: 'Looks good!\nShip it.',
        createdAt: '2026-12-11T10:00:00.000Z',
        editedAt: '2026-12-11T10:05:00.000Z',
        resolved: true,
        likes: [],
        dislikes: [],
        reactions: [],
      })
    })
    it('extracts replyTo, sorted likes/dislikes, and stably ordered emoji reactions while ignoring malformed keys', () => {
      const id = newSectionId()
      const parentId = newSectionId()
      const block: CoreBlock = {
        id,
        type: COMMENT_BLOCK_TYPE,
        author: ALICE,
        body: '<p>Agreed!</p>',
        createdAt: '2026-12-11T10:00:00.000Z',
        replyTo: parentId,
        [commentLikeFieldKey(BOB)]: true,
        [commentLikeFieldKey(ALICE)]: true,
        [commentDislikeFieldKey(BOB)]: true,
        'like:not-a-uuid': true,
        'dislike:not-a-uuid': true,
        'like:0190a000-0000-7000-8000-0000000000c3': false,
        [commentReactionFieldKey('🚀', BOB)]: true,
        [commentReactionFieldKey('👍', ALICE)]: true,
        [commentReactionFieldKey('👍', BOB)]: true,
        'react:bad emoji:0190a000-0000-7000-8000-0000000000a1': true,
        'react:👍:not-a-uuid': true,
      }
      expect(normalizeComment(block)).toEqual({
        id,
        author: ALICE,
        body: '<p>Agreed!</p>',
        createdAt: '2026-12-11T10:00:00.000Z',
        replyTo: parentId,
        likes: [ALICE, BOB],
        dislikes: [BOB],
        reactions: [
          { emoji: '👍', users: [ALICE, BOB] },
          { emoji: '🚀', users: [BOB] },
        ],
      })
      expect(
        normalizeComment({
          id,
          type: COMMENT_BLOCK_TYPE,
          author: ALICE,
          body: 'Self',
          createdAt: '2026-12-11T10:00:00.000Z',
          replyTo: id,
        })?.replyTo,
      ).toBeUndefined()
    })

    it('omits malformed editedAt and non-true resolved values tolerantly', () => {
      const id = newSectionId()
      const block: CoreBlock = {
        id,
        type: COMMENT_BLOCK_TYPE,
        author: ALICE,
        body: 'Hello',
        createdAt: '2026-12-11T10:00:00.000Z',
        editedAt: 'not-a-date',
        resolved: 'yes',
      }
      expect(normalizeComment(block)).toEqual({
        id,
        author: ALICE,
        body: 'Hello',
        createdAt: '2026-12-11T10:00:00.000Z',
        likes: [],
        dislikes: [],
        reactions: [],
      })
    })

    it('drops non-comment blocks and malformed comment blocks', () => {
      const id = newSectionId()
      expect(
        isCommentBlock({ id, type: 'entry', label: 'Not a comment' }),
      ).toBe(false)
      expect(
        normalizeComment({ id, type: 'row', author: ALICE, body: 'Hi' }),
      ).toBeNull()
      expect(
        normalizeComment({
          id: 'not-a-uuid',
          type: COMMENT_BLOCK_TYPE,
          author: ALICE,
          body: 'Hi',
          createdAt: '2026-12-11T10:00:00.000Z',
        }),
      ).toBeNull()
      expect(
        normalizeComment({
          id,
          type: COMMENT_BLOCK_TYPE,
          author: 'not-a-uuid',
          body: 'Hi',
          createdAt: '2026-12-11T10:00:00.000Z',
        }),
      ).toBeNull()
      expect(
        normalizeComment({
          id,
          type: COMMENT_BLOCK_TYPE,
          author: ALICE,
          body: '   ',
          createdAt: '2026-12-11T10:00:00.000Z',
        }),
      ).toBeNull()
      expect(
        normalizeComment({
          id,
          type: COMMENT_BLOCK_TYPE,
          author: ALICE,
          body: 'Hi',
          createdAt: 'invalid-date',
        }),
      ).toBeNull()
    })
  })
  describe('commentsFromBlocks', () => {
    it('sorts valid comments chronologically with stable CRDT-order tie-breaker and skips foreign blocks', () => {
      const firstId = newSectionId()
      const tieAId = newSectionId()
      const tieBId = newSectionId()
      const latestId = newSectionId()
      const foreignId = newSectionId()

      const blocks: CoreBlock[] = [
        {
          id: latestId,
          type: COMMENT_BLOCK_TYPE,
          author: BOB,
          body: 'Third',
          createdAt: '2026-12-11T12:00:00.000Z',
        },
        {
          id: foreignId,
          type: 'row',
          author: ALICE,
          body: 'Ignored row',
          createdAt: '2026-12-11T08:00:00.000Z',
        },
        {
          id: tieAId,
          type: COMMENT_BLOCK_TYPE,
          author: ALICE,
          body: 'Tie A',
          createdAt: '2026-12-11T11:00:00.000Z',
        },
        {
          id: tieBId,
          type: COMMENT_BLOCK_TYPE,
          author: BOB,
          body: 'Tie B',
          createdAt: '2026-12-11T11:00:00.000Z',
        },
        {
          id: firstId,
          type: COMMENT_BLOCK_TYPE,
          author: ALICE,
          body: 'First',
          createdAt: '2026-12-11T09:00:00.000Z',
        },
      ]

      expect(commentsFromBlocks(blocks).map((c) => c.id)).toEqual([
        firstId,
        tieAId,
        tieBId,
        latestId,
      ])
    })
  })
  describe('commentThreads', () => {
    it('groups 1-level replies chronologically, flattens chained replies to root, and promotes orphans', () => {
      const rootId = newSectionId()
      const reply1Id = newSectionId()
      const nestedReplyId = newSectionId()
      const orphanId = newSectionId()
      const missingParentId = newSectionId()

      const threads = commentThreads([
        {
          id: rootId,
          author: ALICE,
          body: 'Root',
          createdAt: '2026-12-11T09:00:00.000Z',
          likes: [],
          dislikes: [],
          reactions: [],
        },
        {
          id: reply1Id,
          author: BOB,
          body: 'First reply',
          createdAt: '2026-12-11T09:05:00.000Z',
          replyTo: rootId,
          likes: [],
          dislikes: [],
          reactions: [],
        },
        {
          id: nestedReplyId,
          author: ALICE,
          body: 'Chained reply',
          createdAt: '2026-12-11T09:10:00.000Z',
          replyTo: reply1Id,
          likes: [],
          dislikes: [],
          reactions: [],
        },
        {
          id: orphanId,
          author: BOB,
          body: 'Orphaned reply',
          createdAt: '2026-12-11T09:15:00.000Z',
          replyTo: missingParentId,
          likes: [],
          dislikes: [],
          reactions: [],
        },
      ])

      expect(threads).toHaveLength(2)
      expect(threads[0]?.comment.id).toBe(rootId)
      expect(threads[0]?.replies.map((r) => r.id)).toEqual([
        reply1Id,
        nestedReplyId,
      ])
      expect(threads[1]?.comment.id).toBe(orphanId)
      expect(threads[1]?.replies).toEqual([])
    })
  })
  describe('formatCommentTime & formatCommentFullTime', () => {
    const now = Date.parse('2026-12-11T12:00:00.000Z')

    it('formats recent timestamps as relative time and older timestamps as dates', () => {
      expect(formatCommentTime('2026-12-11T11:59:40.000Z', now)).toBe(
        'Just now',
      )
      expect(formatCommentTime('2026-12-11T12:00:20.000Z', now)).toBe(
        'Just now',
      )

      const fiveMinAgo = formatCommentTime('2026-12-11T11:55:00.000Z', now)
      expect(fiveMinAgo).toMatch(/5/)

      const threeHoursAgo = formatCommentTime('2026-12-11T09:00:00.000Z', now)
      expect(threeHoursAgo).toMatch(/3/)

      const twoDaysAgo = formatCommentTime('2026-12-09T12:00:00.000Z', now)
      expect(twoDaysAgo.length).toBeGreaterThan(0)

      const sameYearOlder = formatCommentTime('2026-10-05T12:00:00.000Z', now)
      expect(sameYearOlder.length).toBeGreaterThan(0)
      expect(sameYearOlder).not.toContain('2026')

      const priorYear = formatCommentTime('2025-10-05T12:00:00.000Z', now)
      expect(priorYear).toContain('2025')
    })

    it('returns an empty string for invalid timestamps', () => {
      expect(formatCommentTime('not-a-timestamp', now)).toBe('')
      expect(formatCommentFullTime('not-a-timestamp')).toBe('')
      expect(
        formatCommentFullTime('2026-12-11T12:00:00.000Z').length,
      ).toBeGreaterThan(0)
    })
  })
})
