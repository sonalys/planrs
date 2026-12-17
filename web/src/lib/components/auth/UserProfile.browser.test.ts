import { render, screen, within } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import UserProfile from './UserProfile.svelte'
import { documentId, userId } from '@/lib/models/ids'
import type {
  DocumentSummary,
  Page,
  UserActivityEntry,
  UserCommentEntry,
  UserMentionEntry,
} from '@/lib/models/types'

const alice = userId('0190a000-0000-7000-8000-00000000a001')

function summary(suffix: string, title: string): DocumentSummary {
  return {
    id: documentId(`0190a000-0000-7000-8000-0000000000${suffix}`),
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
    deleted_at: null,
    properties: { title },
  }
}

describe('UserProfile layout and keyboard focus in a real browser', () => {
  it('places the profile document in the left column, stacks activity panels in the right column, and shows a focus-visible ring', async () => {
    await page.viewport(1280, 900)
    const activityItems: UserActivityEntry[] = Array.from(
      { length: 4 },
      (_, index) => ({
        document: summary(
          String(index + 10).padStart(2, '0'),
          `Edited page ${index + 1}`,
        ),
        last_activity_at: '2026-12-12T09:00:00Z',
        activity_count: index + 1,
      }),
    )
    const commentDoc = summary('91', 'Architecture thread')
    const commentsPage: Page<UserCommentEntry> = {
      items: [{ document: commentDoc, commented_at: '2026-12-12T09:05:00Z' }],
      next_cursor: null,
    }
    const documentContent = createRawSnippet(() => ({
      render: () =>
        '<section aria-label="Profile document" style="min-height: 240px;"><p>My profile notes</p></section>',
    }))

    render(UserProfile, {
      userId: alice,
      username: 'alice',
      displayName: 'Alice Lovelace',
      isSelf: true,
      documentContent,
      onOpenDocument: vi.fn(),
      workspace: {
        userActivity: vi.fn(async () => ({
          items: activityItems,
          next_cursor: null,
        })),
        userDocuments: vi.fn(async () => ({
          items: [] as DocumentSummary[],
          next_cursor: null,
        })),
        userMentions: vi.fn(async () => ({
          items: [] as UserMentionEntry[],
          next_cursor: null,
        })),
        userComments: vi.fn(async () => commentsPage),
      },
    })

    const docSection = screen.getByRole('region', { name: 'Profile document' })
    const activity = screen.getByRole('region', { name: 'Recent activity' })
    const created = screen.getByRole('region', { name: 'Created' })
    const tagged = screen.getByRole('region', { name: 'Tagged in' })
    const commented = screen.getByRole('region', { name: 'Commented on' })
    const entry = await within(commented).findByRole('button', {
      name: /Architecture thread/,
    })
    await screen.findByRole('button', { name: /Edited page 4/ })

    const docRect = docSection.getBoundingClientRect()
    const activityRect = activity.getBoundingClientRect()
    const createdRect = created.getBoundingClientRect()
    const taggedRect = tagged.getBoundingClientRect()
    const commentedRect = commented.getBoundingClientRect()
    expect(activityRect.left).toBeGreaterThan(docRect.right - 1)
    expect(createdRect.top - activityRect.bottom).toBeGreaterThanOrEqual(20)
    expect(createdRect.top - activityRect.bottom).toBeLessThanOrEqual(30)
    expect(taggedRect.top - createdRect.bottom).toBeGreaterThanOrEqual(20)
    expect(taggedRect.top - createdRect.bottom).toBeLessThanOrEqual(30)
    expect(commentedRect.top - taggedRect.bottom).toBeGreaterThanOrEqual(20)
    expect(commentedRect.top - taggedRect.bottom).toBeLessThanOrEqual(30)
    await userEvent.tab()
    let guard = 0
    while (document.activeElement !== entry && guard < 25) {
      await userEvent.tab()
      guard += 1
    }
    expect(document.activeElement).toBe(entry)
    const style = getComputedStyle(entry)
    expect(style.outlineStyle).not.toBe('none')
    expect(Number.parseFloat(style.outlineWidth)).toBeGreaterThanOrEqual(2)
  })
})
