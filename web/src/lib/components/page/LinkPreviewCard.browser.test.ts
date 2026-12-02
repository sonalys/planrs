import { render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import { documentId } from '@/lib/models/ids'
import type { LinkBlockConfig } from '@/lib/models/types'
import LinkBlock from './LinkBlock.svelte'

/*
 * Requirements: in the side layout the image is at the start of the line,
 * as tall as the text after it, and goes on top when the card is narrow
 * (FR-LINK-016); in the stacked layout it is on top, across the card
 * (FR-LINK-017); a writer's actions are inside the card, in its top corner
 * at the end of the line, and using one never opens the link (FR-LINK-024).
 * The thumbnail blob is answered through the browser's network layer, so
 * the card loads it as it does in the app.
 */

const BLOB = documentId('0190a000-0000-7000-8000-0000000000f1')
const preview = {
  title: 'Example article',
  description: 'What the page says about itself, at some length.',
  site: 'Example',
  image: { blob: BLOB },
}

type Paused = { requestId: string }
let listener: ((event: Paused) => void) | null = null

/** A PNG of the shape most page previews have (1.91:1), as base64. */
function thumbnail(): string {
  const canvas = document.createElement('canvas')
  canvas.width = 191
  canvas.height = 100
  const context = canvas.getContext('2d')
  if (!context) throw new Error('no canvas')
  context.fillStyle = '#3366cc'
  context.fillRect(0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/png').split(',')[1] ?? ''
}

beforeEach(async () => {
  const session = cdp()
  const body = thumbnail()
  listener = (event) => {
    void session.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
      body,
    })
  }
  session.on('Fetch.requestPaused', listener)
  await session.send('Fetch.enable', {
    patterns: [{ urlPattern: '*/api/blobs/*' }],
  })
})

afterEach(async () => {
  const session = cdp()
  await session.send('Fetch.disable')
  if (listener) session.off('Fetch.requestPaused', listener)
  listener = null
  vi.restoreAllMocks()
})

/** Render a writer's link block in a column `width` pixels wide. */
async function card(
  link: LinkBlockConfig,
  width: number,
): Promise<{ article: HTMLElement; image: HTMLImageElement; title: HTMLElement }> {
  const column = document.createElement('div')
  column.style.inlineSize = `${width}px`
  document.body.append(column)
  render(LinkBlock, {
    target: column,
    props: {
      link,
      canWrite: true,
      onShowAsLink: vi.fn(),
      onLayoutChange: vi.fn(),
    },
  })
  return waitFor(() => {
    const article = column.querySelector<HTMLElement>('article.link-card')
    const image = article?.querySelector('img')
    const title = article?.querySelector<HTMLElement>('.link-card-title')
    if (!article || !image || !title) throw new Error('card missing')
    if (!image.complete || image.naturalWidth === 0) {
      throw new Error('thumbnail not loaded')
    }
    return { article, image, title }
  })
}

describe('link card layouts', () => {
  // FR-LINK-016
  it('puts the image before the text, as tall as the card, when wide', async () => {
    const { article, image, title } = await card(
      { href: 'https://example.com/a', preview },
      400,
    )
    const box = article.getBoundingClientRect()
    const picture = image.getBoundingClientRect()
    const text = title.getBoundingClientRect()
    expect(article.dataset.layout).toBe('side')
    // At the start of the line, reaching the card's edges inside its border.
    expect(picture.left).toBeCloseTo(box.left + 1, 0)
    expect(picture.top).toBeCloseTo(box.top + 1, 0)
    expect(picture.bottom).toBeCloseTo(box.bottom - 1, 0)
    expect(picture.right).toBeLessThanOrEqual(text.left)
    expect(picture.width).toBeLessThan(box.width / 2)
    expect(text.top).toBeLessThan(picture.top + 20)
  })

  // FR-LINK-016: too narrow for both, the image goes above the text.
  it('puts the image on top when the card is narrow', async () => {
    const { article, image, title } = await card(
      { href: 'https://example.com/a', preview },
      260,
    )
    const box = article.getBoundingClientRect()
    const picture = image.getBoundingClientRect()
    expect(picture.bottom).toBeLessThanOrEqual(title.getBoundingClientRect().top)
    expect(picture.width).toBeCloseTo(box.width - 2, 0)
  })

  // FR-LINK-017
  it('puts the image across the top in the stacked layout', async () => {
    const { article, image, title } = await card(
      { href: 'https://example.com/a', preview, layout: 'stacked' },
      400,
    )
    const box = article.getBoundingClientRect()
    const picture = image.getBoundingClientRect()
    expect(article.dataset.layout).toBe('stacked')
    expect(picture.top).toBeCloseTo(box.top + 1, 0)
    expect(picture.left).toBeCloseTo(box.left + 1, 0)
    expect(picture.width).toBeCloseTo(box.width - 2, 0)
    expect(picture.width / picture.height).toBeCloseTo(1.91, 1)
    expect(picture.bottom).toBeLessThanOrEqual(title.getBoundingClientRect().top)
  })

  // FR-LINK-018: without an image, both layouts place the text alike.
  it('shows a card without an image the same in both layouts', async () => {
    const { image: _, ...textOnly } = preview
    const shapes: string[] = []
    for (const layout of ['side', 'stacked'] as const) {
      // Wider than a stacked card with an image may grow.
      const column = document.createElement('div')
      column.style.inlineSize = '600px'
      document.body.append(column)
      render(LinkBlock, {
        target: column,
        props: {
          link: {
            href: 'https://example.com/a',
            preview: textOnly,
            ...(layout === 'stacked' ? { layout } : {}),
          },
        },
      })
      const article = await waitFor(() => {
        const found = column.querySelector<HTMLElement>('article.link-card')
        if (!found) throw new Error('card missing')
        return found
      })
      expect(article.dataset.layout).toBe(layout)
      const box = article.getBoundingClientRect()
      shapes.push(
        JSON.stringify(
          [box.width, box.height].concat(
            ...[...article.querySelectorAll('p')].map((part) => {
              const rect = part.getBoundingClientRect()
              return [rect.left - box.left, rect.top - box.top, rect.width]
            }),
          ),
        ),
      )
      column.remove()
    }
    expect(shapes[1]).toBe(shapes[0])
  })

  // FR-LINK-024
  it('puts the actions in the top corner, above the card link', async () => {
    for (const layout of ['side', 'stacked'] as const) {
      const { article } = await card(
        {
          href: 'https://example.com/a',
          preview,
          ...(layout === 'stacked' ? { layout } : {}),
        },
        400,
      )
      const actions = article.querySelector<HTMLElement>('.link-card-actions')
      if (!actions) throw new Error('actions missing')
      const box = article.getBoundingClientRect()
      const corner = actions.getBoundingClientRect()
      expect(corner.right).toBeGreaterThan(box.right - 12)
      expect(corner.right).toBeLessThanOrEqual(box.right)
      expect(corner.top).toBeGreaterThanOrEqual(box.top)
      expect(corner.top).toBeLessThan(box.top + 12)
      // Nothing can hover here, so the actions always show.
      if (matchMedia('(hover: none)').matches) {
        expect(getComputedStyle(actions).opacity).toBe('1')
      }
      // Each action is what the pointer reaches, not the card's link.
      for (const button of actions.querySelectorAll('button')) {
        const target = button.getBoundingClientRect()
        const reached = document.elementFromPoint(
          target.left + target.width / 2,
          target.top + target.height / 2,
        )
        expect(button.contains(reached), button.getAttribute('aria-label') ?? '').toBe(
          true,
        )
      }
      article.parentElement?.parentElement?.remove()
    }
  })

  // FR-LINK-024: using an action does not follow the card's link.
  it('does not open the link when an action is used', async () => {
    const opened = vi.fn()
    const follow = (event: MouseEvent): void => {
      if (!(event.target instanceof Element) || !event.target.closest('a')) return
      event.preventDefault()
      opened()
    }
    document.addEventListener('click', follow)
    try {
      const { article } = await card({ href: 'https://example.com/a', preview }, 400)
      for (const button of article.querySelectorAll<HTMLButtonElement>(
        '.link-card-actions button',
      )) {
        await userEvent.click(button)
      }
      expect(opened).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('click', follow)
    }
  })
})
