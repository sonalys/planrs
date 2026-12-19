import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import EmbedBlock from './EmbedBlock.svelte'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'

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

  it('clips the embed iframe frame below the sticky topbar during scroll (AW-F3)', async () => {
    await page.viewport(1024, 800)
    const shell = document.createElement('div')
    shell.className = 'app-shell'
    shell.innerHTML = `
      <aside class="sidebar"><p>Pages</p></aside>
      <header class="topbar"><div class="topbar-left">Breadcrumb</div></header>
      <main class="main">
        <div class="page-shell">
          <article class="page">
            <div style="height: 120px"></div>
            <div class="embed-test-slot"></div>
            <div style="height: 1800px"></div>
          </article>
        </div>
      </main>`
    document.body.append(shell)
    const topbar = shell.querySelector<HTMLElement>('.topbar')
    const main = shell.querySelector<HTMLElement>('.main')
    const host = shell.querySelector<HTMLElement>('.embed-test-slot')
    if (!topbar || !main || !host) throw new Error('shell elements missing')

    const rendered = render(EmbedBlock, {
      target: host,
      props: {
        embed: {
          url: 'https://example.com/embed',
          embedUrl: 'https://example.com/embed',
          provider: 'generic',
          title: 'Scroll clip test',
          aspectRatio: '16:9',
        },
        canWrite: false,
        networkOnline: true,
      },
    })
    try {
      const frame = await waitFor(() => {
        const el = host.querySelector<HTMLElement>('.embed-frame')
        if (!el) throw new Error('embed frame missing')
        return el
      })
      const topbarRect = topbar.getBoundingClientRect()
      expect(frame.style.clipPath).toBe('')

      main.scrollTop = 260
      main.dispatchEvent(new Event('scroll'))

      await waitFor(() => {
        const frameRect = frame.getBoundingClientRect()
        const expectedClip = Math.max(
          0,
          Math.ceil(topbarRect.bottom - frameRect.top),
        )
        expect(expectedClip).toBeGreaterThan(0)
        expect(frame.style.clipPath).toBe(`inset(${expectedClip}px 0px 0px)`)
      })

      const hit = document.elementFromPoint(
        topbarRect.left + topbarRect.width / 2,
        topbarRect.top + topbarRect.height / 2,
      )
      expect(topbar.contains(hit)).toBe(true)
    } finally {
      rendered.unmount()
      shell.remove()
    }
  })
})
