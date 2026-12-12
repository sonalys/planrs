import { render, screen, within } from '@testing-library/svelte'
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

/*
 * Requirements: FR-PROFILE-001, FR-PROFILE-005, FR-PROFILE-007.
 * Verifies desktop two-column spacing keeps right-column panels (`Created`,
 * `Tagged in`, `Commented on`) tightly spaced regardless of `Recent activity`
 * height (`css-layout`), and `.profile-entry:focus-visible` renders a visible
 * keyboard focus ring (`accessibility`).
 */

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
  // FR-PROFILE-001, FR-PROFILE-005, FR-PROFILE-007
  it('keeps right-column panel gaps locked at 28px when Recent activity is tall and shows a focus-visible ring', async () => {
    await page.viewport(1280, 900)
    const activityItems: UserActivityEntry[] = Array.from(
      { length: 12 },
      (_, index) => ({
        document: summary(String(index + 10).padStart(2, '0'), `Edited page ${index + 1}`),
        last_activity_at: '2026-12-12T09:00:00Z',
        activity_count: index + 1,
      }),
    )
    const commentDoc = summary('91', 'Architecture thread')
    const commentsPage: Page<UserCommentEntry> = {
      items: [{ document: commentDoc, commented_at: '2026-12-12T09:05:00Z' }],
      next_cursor: null,
    }

    render(UserProfile, {
      userId: alice,
      username: 'alice',
      displayName: 'Alice Lovelace',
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

    const created = screen.getByRole('region', { name: 'Created' })
    const tagged = screen.getByRole('region', { name: 'Tagged in' })
    const commented = screen.getByRole('region', { name: 'Commented on' })
    const entry = await within(commented).findByRole('button', {
      name: /Architecture thread/,
    })
    await screen.findByRole('button', { name: /Edited page 12/ })

    const createdRect = created.getBoundingClientRect()
    const taggedRect = tagged.getBoundingClientRect()
    const commentedRect = commented.getBoundingClientRect()

    // Right column stays beside Recent activity (two-column desktop layout)
    // and keeps ~28px gaps rather than stretching to match Recent activity's
    // height across grid rows.
    const activityRect = screen
      .getByRole('region', { name: 'Recent activity' })
      .getBoundingClientRect()
    expect(createdRect.left).toBeGreaterThan(activityRect.right - 1)
    expect(taggedRect.top - createdRect.bottom).toBeGreaterThanOrEqual(24)
    expect(taggedRect.top - createdRect.bottom).toBeLessThanOrEqual(34)
    expect(commentedRect.top - taggedRect.bottom).toBeGreaterThanOrEqual(24)
    expect(commentedRect.top - taggedRect.bottom).toBeLessThanOrEqual(34)

    // Keyboard navigation into the Commented on entry triggers :focus-visible
    // with a visible outline ring (accessibility).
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
