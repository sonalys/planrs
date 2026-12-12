import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'

/*
 * Requirement: FR-EMBED-014.
 * Real Chromium verification of neutral open-link icon color inside
 * `.rich-text-content` for EmbedBlock (matching edit button color, not blue
 * `--accent`, zero hover underline) in light and dark themes.
 */

function setColorSchemeMeta(content: 'light' | 'dark' | null): void {
  const existing = document.head.querySelector('meta[name="color-scheme"]')
  if (content === null) {
    existing?.remove()
    return
  }
  if (existing) {
    existing.setAttribute('content', content)
  } else {
    const meta = document.createElement('meta')
    meta.name = 'color-scheme'
    meta.content = content
    document.head.append(meta)
  }
}

describe('EmbedBlock browser behavior (FR-EMBED-014)', () => {
  beforeEach(() => {
    setColorSchemeMeta(null)
  })

  afterEach(() => {
    cleanup()
    setColorSchemeMeta(null)
  })

  // FR-EMBED-014: neutral open-link icon color inside `.rich-text-content` in light & dark themes (not blue `--accent`, no hover underline).
  it('renders EmbedBlock open-link icon in neutral muted/text colors inside .rich-text-content without blue accent override or hover underline', async () => {
    const textId = '0190a000-0000-7000-8000-00000000b101' as SectionId
    const embedId = '0190a000-0000-7000-8000-00000000b103' as SectionId

    const sections: PageSectionEntry[] = [
      {
        id: textId,
        type: 'text',
        value: '<p>Prose <a href="https://example.com/prose">link</a></p>',
      },
      {
        id: embedId,
        type: 'embed',
        embed: {
          url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
          provider: 'youtube',
          title: 'Demo Video',
        },
      },
    ]

    const { container } = render(PageSectionsHarness, {
      props: {
        sections,
        newSectionAfterKey: null,
        pageCanWrite: true,
        networkOnline: false,
      },
    })

    const proseLink = await waitFor(() => {
      const el = container.querySelector<HTMLAnchorElement>(
        '.rich-text-content p a',
      )
      if (!el) throw new Error('prose link missing')
      return el
    })
    const embedEditBtn = container.querySelector<HTMLButtonElement>(
      '.embed-card button.embed-icon-btn',
    )
    const embedOpenLink = container.querySelector<HTMLAnchorElement>(
      '.embed-card a.embed-open-link',
    )
    if (!embedEditBtn || !embedOpenLink) {
      throw new Error('card action controls missing')
    }

    expect(embedOpenLink.closest('.rich-text-content')).not.toBeNull()

    for (const scheme of ['light', 'dark'] as const) {
      setColorSchemeMeta(scheme)
      const accentColor = getComputedStyle(proseLink).color
      const embedEditColor = getComputedStyle(embedEditBtn).color
      const embedOpenStyle = getComputedStyle(embedOpenLink)

      expect(embedOpenStyle.color, `embed ${scheme}`).toBe(embedEditColor)
      expect(embedOpenStyle.color, `embed ${scheme} not accent`).not.toBe(
        accentColor,
      )
      expect(embedOpenStyle.textDecorationLine, `embed ${scheme}`).toBe('none')

      await userEvent.hover(embedOpenLink)
      expect(
        getComputedStyle(embedOpenLink).textDecorationLine,
        `embed hover ${scheme}`,
      ).toBe('none')
    }
  })
})
