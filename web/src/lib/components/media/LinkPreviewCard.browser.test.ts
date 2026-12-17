import { render, waitFor } from '@testing-library/svelte'
import type { ComponentProps } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import { setClipboardAccess } from '@/lib/editor/clipboardCommands'
import { documentId } from '@/lib/models/ids'
import type { LinkBlockConfig } from '@/lib/models/types'
import LinkBlock from './LinkBlock.svelte'
import { LONG_PRESS_MS } from '@/lib/utils/longPress'

const BLOB = documentId('0190a000-0000-7000-8000-0000000000f1')
const preview = {
  title: 'Example article',
  description: 'What the page says about itself, at some length.',
  site: 'Example',
  image: { blob: BLOB },
}

type Paused = { requestId: string }
let listener: ((event: Paused) => void) | null = null

function devtools(): {
  send: (method: string, params?: object) => Promise<unknown>
  on: (event: string, listener: (event: Paused) => void) => void
  off: (event: string, listener: (event: Paused) => void) => void
} {
  return cdp() as unknown as ReturnType<typeof devtools>
}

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
  const session = devtools()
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
  const session = devtools()
  await session.send('Fetch.disable')
  if (listener) session.off('Fetch.requestPaused', listener)
  listener = null
  vi.restoreAllMocks()
})

function expectTouchDevice(): void {
  expect(matchMedia('(hover: none)').matches).toBe(true)
}

function pointAt(element: Element): Element | null {
  const box = element.getBoundingClientRect()
  return document.elementFromPoint(
    box.left + box.width / 2,
    box.top + box.height / 2,
  )
}

async function card(
  link: LinkBlockConfig,
  width: number,
  props: Partial<ComponentProps<typeof LinkBlock>> = {},
): Promise<{
  article: HTMLElement
  image: HTMLImageElement
  title: HTMLElement
}> {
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
      ...props,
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
  it('puts the image before the text, as tall as the card, when wide', async () => {
    const { article, image, title } = await card(
      { href: 'https://example.com/a', preview },
      400,
    )
    const box = article.getBoundingClientRect()
    const picture = image.getBoundingClientRect()
    const text = title.getBoundingClientRect()
    expect(article.dataset.layout).toBe('side')
    expect(picture.left).toBeCloseTo(box.left + 1, 0)
    expect(picture.top).toBeCloseTo(box.top + 1, 0)
    expect(picture.bottom).toBeCloseTo(box.bottom - 1, 0)
    expect(picture.right).toBeLessThanOrEqual(text.left)
    expect(picture.width).toBeLessThan(box.width / 2)
    expect(text.top).toBeLessThan(picture.top + 20)
  })
  it('puts the image on top when the card is narrow', async () => {
    const { article, image, title } = await card(
      { href: 'https://example.com/a', preview },
      260,
    )
    const box = article.getBoundingClientRect()
    const picture = image.getBoundingClientRect()
    expect(picture.bottom).toBeLessThanOrEqual(
      title.getBoundingClientRect().top,
    )
    expect(picture.width).toBeCloseTo(box.width - 2, 0)
  })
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
    expect(picture.bottom).toBeLessThanOrEqual(
      title.getBoundingClientRect().top,
    )
  })
  it('shows a card without an image the same in both layouts', async () => {
    const { image: _, ...textOnly } = preview
    const shapes: string[] = []
    for (const layout of ['side', 'stacked'] as const) {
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
  it('shows only More after the text where nothing can hover', async () => {
    expectTouchDevice()
    for (const layout of ['side', 'stacked'] as const) {
      const { article, image } = await card(
        {
          href: 'https://example.com/a',
          preview,
          ...(layout === 'stacked' ? { layout } : {}),
        },
        400,
        { onAlignChange: vi.fn() },
      )
      expect(article.querySelector('.link-align-toggle')).not.toBeNull()
      const actions = article.querySelector<HTMLElement>('.link-card-actions')
      const more = actions?.querySelector<HTMLButtonElement>('.link-card-more')
      if (!actions || !more) throw new Error('More missing')
      const shown = [...actions.children].filter(
        (part) => getComputedStyle(part).display !== 'none',
      )
      expect(shown).toEqual([more])
      const box = article.getBoundingClientRect()
      const button = more.getBoundingClientRect()
      expect(button.width).toBeGreaterThanOrEqual(44)
      expect(button.height).toBeGreaterThanOrEqual(44)
      for (const part of article.querySelectorAll('p')) {
        expect(button.top).toBeGreaterThanOrEqual(
          part.getBoundingClientRect().bottom - 8,
        )
        expect(overlaps(button, part.getBoundingClientRect())).toBe(false)
      }
      expect(button.right).toBeGreaterThan(box.right - 16)
      expect(button.bottom).toBeLessThanOrEqual(box.bottom)
      expect(more.contains(pointAt(more))).toBe(true)
      if (layout === 'side') {
        expect(image.getBoundingClientRect().bottom).toBeCloseTo(
          box.bottom - 1,
          0,
        )
      }
      article.closest('.link-section')?.parentElement?.remove()
    }
  })
  it('does not open the link when More is used', async () => {
    const opened = vi.fn()
    const follow = (event: MouseEvent): void => {
      if (!(event.target instanceof Element) || !event.target.closest('a'))
        return
      event.preventDefault()
      opened()
    }
    document.addEventListener('click', follow)
    try {
      expectTouchDevice()
      const { article } = await card(
        { href: 'https://example.com/a', preview },
        400,
      )
      const more = article.querySelector<HTMLButtonElement>('.link-card-more')
      if (!more) throw new Error('More missing')
      await userEvent.click(more)
      const sheet = await openSheet()
      expect(opened).not.toHaveBeenCalled()
      await userEvent.click(within(sheet, 'Close'))
      await waitFor(() =>
        expect(document.querySelector('dialog.link-sheet')).toBeNull(),
      )
    } finally {
      document.removeEventListener('click', follow)
    }
  })
})

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return (
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  )
}

function openSheet(): Promise<HTMLDialogElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLDialogElement>('dialog.link-sheet')
    if (!found?.open) throw new Error('sheet not open')
    return found
  })
}

function rowLabel(row: Element): string | undefined {
  return row
    .querySelector(':scope > span:not([aria-hidden="true"])')
    ?.textContent?.trim()
}

function within(sheet: HTMLElement, name: string): HTMLButtonElement {
  const found = [...sheet.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.ariaLabel === name || rowLabel(button) === name,
  )
  if (!found) throw new Error(`${name} missing`)
  return found
}

function touch(element: Element, at = { dx: 0, dy: 0 }) {
  const box = element.getBoundingClientRect()
  const point = {
    clientX: box.left + box.width / 2 + at.dx,
    clientY: box.top + box.height / 2 + at.dy,
  }
  const init = {
    pointerType: 'touch',
    pointerId: 7,
    isPrimary: true,
    bubbles: true,
    cancelable: true,
    ...point,
  }
  element.dispatchEvent(
    new PointerEvent('pointerdown', { ...init, buttons: 1 }),
  )
  return {
    move(dx: number, dy: number): void {
      element.dispatchEvent(
        new PointerEvent('pointermove', {
          ...init,
          buttons: 1,
          clientX: point.clientX + dx,
          clientY: point.clientY + dy,
        }),
      )
    },

    release(): boolean {
      element.dispatchEvent(new PointerEvent('pointerup', init))
      return element.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, ...point }),
      )
    },
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('holding a link card', () => {
  afterEach(() => {
    document.querySelector<HTMLDialogElement>('dialog.link-sheet')?.close()
  })
  it('opens the action sheet without following the link', async () => {
    const onLayoutChange = vi.fn()
    const { title } = await card(
      { href: 'https://example.com/a', preview },
      400,
      { onLayoutChange },
    )
    const link = title.querySelector('a')
    if (!link) throw new Error('link missing')
    const finger = touch(link)
    const menu = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    })
    await pause(LONG_PRESS_MS + 100)
    const sheet = await openSheet()
    expect(link.dispatchEvent(menu)).toBe(false)
    expect(finger.release()).toBe(false)
    expect(sheet.querySelector('h1')?.textContent).toBe('Example article')
    const rows = [
      ...sheet.querySelectorAll<HTMLButtonElement>('.link-sheet-row'),
    ]
    expect(rows.map((row) => row.querySelector('span')?.textContent)).toEqual([
      'Open link',
      'Copy link',
      'Link',
      'Image beside text',
      'Image on top',
    ])
    for (const row of rows) {
      expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    }
    expect(
      within(sheet, 'Image beside text').getAttribute('aria-pressed'),
    ).toBe('true')
    await waitFor(() =>
      expect(sheet.getBoundingClientRect().bottom).toBeCloseTo(
        window.innerHeight,
        0,
      ),
    )

    await userEvent.click(within(sheet, 'Image on top'))
    expect(onLayoutChange).toHaveBeenCalledExactlyOnceWith('stacked')
    await waitFor(() =>
      expect(document.querySelector('dialog.link-sheet')).toBeNull(),
    )
  })
  it('offers a writer the alignments with the one in force marked', async () => {
    const onAlignChange = vi.fn()
    const { article } = await card(
      { href: 'https://example.com/a', preview, align: 'center' },
      400,
      { onAlignChange },
    )
    let finger = touch(article)
    await pause(LONG_PRESS_MS + 100)
    let sheet = await openSheet()
    finger.release()
    const rows = [
      ...sheet.querySelectorAll<HTMLButtonElement>('.link-sheet-row'),
    ]
    expect(rows.map(rowLabel)).toEqual([
      'Open link',
      'Copy link',
      'Link',
      'Image beside text',
      'Image on top',
      'Align left',
      'Align centre',
      'Align right',
    ])
    for (const row of rows) {
      expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    }
    const align = sheet.querySelector<HTMLElement>(
      '[role="group"]:has(.align-glyph)',
    )
    expect(align?.querySelector('h2')?.textContent).toBe('Align')
    expect(
      ['Align left', 'Align centre', 'Align right'].map((name) =>
        within(sheet, name).getAttribute('aria-pressed'),
      ),
    ).toEqual(['false', 'true', 'false'])
    expect(
      within(sheet, 'Align centre').querySelector('.link-sheet-current'),
    ).not.toBeNull()

    await userEvent.click(within(sheet, 'Align centre'))
    await waitFor(() =>
      expect(document.querySelector('dialog.link-sheet')).toBeNull(),
    )
    expect(onAlignChange).not.toHaveBeenCalled()

    finger = touch(article)
    await pause(LONG_PRESS_MS + 100)
    sheet = await openSheet()
    finger.release()
    await userEvent.click(within(sheet, 'Align right'))
    expect(onAlignChange).toHaveBeenCalledExactlyOnceWith('right')
    await waitFor(() =>
      expect(document.querySelector('dialog.link-sheet')).toBeNull(),
    )
  })
  it('opens nothing for a tap or a moving finger', async () => {
    const { title } = await card(
      { href: 'https://example.com/a', preview },
      400,
    )
    const link = title.querySelector('a')
    if (!link) throw new Error('link missing')
    let reached = 0
    const leave = (event: Event): void => {
      reached += 1
      event.preventDefault()
    }
    link.addEventListener('click', leave)
    try {
      const tap = touch(link)
      await pause(100)
      tap.release()
      expect(reached).toBe(1)
      const slide = touch(link)
      slide.move(0, 30)
      await pause(LONG_PRESS_MS + 100)
      slide.release()
      expect(reached).toBe(2)
      expect(document.querySelector('dialog.link-sheet')).toBeNull()
    } finally {
      link.removeEventListener('click', leave)
    }
  })
  it('offers a reader Open link and Copy link', async () => {
    const copied: string[] = []
    setClipboardAccess({
      canWrite: () => true,
      write: async (content) => {
        copied.push(content.getData('text/plain'))
      },
    })
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      const { article } = await card(
        { href: 'https://example.com/a', preview },
        400,
        { canWrite: false, onAlignChange: vi.fn() },
      )
      const finger = touch(article)
      await pause(LONG_PRESS_MS + 100)
      let sheet = await openSheet()
      finger.release()
      const rows = [...sheet.querySelectorAll('.link-sheet-row')]
      expect(rows.map(rowLabel)).toEqual(['Open link', 'Copy link'])
      await userEvent.click(within(sheet, 'Copy link'))
      await waitFor(() =>
        expect(sheet.querySelector('[role="status"]')?.textContent).toBe(
          'Copied',
        ),
      )
      expect(copied).toEqual(['https://example.com/a'])
      await waitFor(() =>
        expect(document.querySelector('dialog.link-sheet')).toBeNull(),
      )

      touch(article)
      await pause(LONG_PRESS_MS + 100)
      sheet = await openSheet()
      await userEvent.click(within(sheet, 'Open link'))
      expect(open).toHaveBeenCalledWith(
        'https://example.com/a',
        '_blank',
        'noopener,noreferrer',
      )
      await waitFor(() =>
        expect(document.querySelector('dialog.link-sheet')).toBeNull(),
      )
    } finally {
      setClipboardAccess(null)
    }
  })
  it('keeps the long-press link action sheet open after lifting the finger on the backdrop and still closes on a backdrop tap', async () => {
    const copied: string[] = []
    setClipboardAccess({
      canWrite: () => true,
      write: async (content) => {
        copied.push(content.getData('text/plain'))
      },
    })
    const session = devtools()
    const toFrame = (cx: number, cy: number) => {
      const frame = window.frameElement?.getBoundingClientRect()
      const scale =
        frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
      return {
        x: Math.round((frame?.left ?? 0) + cx * scale),
        y: Math.round((frame?.top ?? 0) + cy * scale),
      }
    }
    try {
      const { article } = await card(
        { href: 'https://example.com/a', preview },
        400,
        { canWrite: false, onAlignChange: vi.fn() },
      )
      const box = article.getBoundingClientRect()
      const holdPt = toFrame(box.left + box.width / 2, box.top + box.height / 2)

      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...holdPt, id: 1 }],
      })
      await pause(LONG_PRESS_MS + 100)
      const sheet = await openSheet()
      expect(sheet.getAttribute('closedby')).toBe('closerequest')

      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await pause(120)

      expect(sheet.open).toBe(true)
      expect(sheet.getAttribute('closedby')).toBe('any')

      const copyRow = within(sheet, 'Copy link')
      const rowBox = copyRow.getBoundingClientRect()
      const rowPt = toFrame(
        rowBox.left + rowBox.width / 2,
        rowBox.top + rowBox.height / 2,
      )
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...rowPt, id: 2 }],
      })
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await waitFor(() =>
        expect(copied).toEqual(['https://example.com/a']),
      )
      await waitFor(() =>
        expect(document.querySelector('dialog.link-sheet')).toBeNull(),
      )

      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...holdPt, id: 3 }],
      })
      await pause(LONG_PRESS_MS + 100)
      const reopened = await openSheet()
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await pause(120)
      expect(reopened.open).toBe(true)

      const sheetBox = reopened.getBoundingClientRect()
      const backdropY = sheetBox.top > 24 ? Math.round(sheetBox.top / 2) : 8
      const backdropPt = toFrame(24, backdropY)
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...backdropPt, id: 4 }],
      })
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await waitFor(() =>
        expect(document.querySelector('dialog.link-sheet')).toBeNull(),
      )
    } finally {
      await session
        .send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        })
        .catch(() => undefined)
      setClipboardAccess(null)
    }
  })
})

describe('link card action strip', () => {
  it('rounds only outer ends of .link-card-actions and keeps middle layout buttons square even while Alignment is open', async () => {
    const { article } = await card(
      { href: 'https://example.com/a', preview, align: 'center' },
      520,
      { onLayoutChange: vi.fn(), onAlignChange: vi.fn() },
    )
    const actions = article.querySelector<HTMLElement>('.link-card-actions')
    const copyBtn =
      actions?.querySelector<HTMLButtonElement>('.link-copy-button')
    const layoutBtns = [
      ...(actions?.querySelectorAll<HTMLButtonElement>(
        '.link-layout-choice button',
      ) ?? []),
    ]
    const alignBtn =
      actions?.querySelector<HTMLButtonElement>('.link-align-toggle')
    if (!copyBtn || layoutBtns.length < 2 || !alignBtn) {
      throw new Error('missing link-card-actions controls')
    }

    const expectActionRadii = () => {
      const copyStyle = getComputedStyle(copyBtn)
      expect(parseFloat(copyStyle.borderTopLeftRadius)).toBeGreaterThan(0)
      expect(parseFloat(copyStyle.borderBottomLeftRadius)).toBeGreaterThan(0)
      expect(parseFloat(copyStyle.borderTopRightRadius)).toBe(0)
      expect(parseFloat(copyStyle.borderBottomRightRadius)).toBe(0)

      for (const btn of layoutBtns) {
        const s = getComputedStyle(btn)
        expect(parseFloat(s.borderTopLeftRadius)).toBe(0)
        expect(parseFloat(s.borderTopRightRadius)).toBe(0)
        expect(parseFloat(s.borderBottomLeftRadius)).toBe(0)
        expect(parseFloat(s.borderBottomRightRadius)).toBe(0)
      }

      const alignStyle = getComputedStyle(alignBtn)
      expect(parseFloat(alignStyle.borderTopLeftRadius)).toBe(0)
      expect(parseFloat(alignStyle.borderBottomLeftRadius)).toBe(0)
      expect(parseFloat(alignStyle.borderTopRightRadius)).toBeGreaterThan(0)
      expect(parseFloat(alignStyle.borderBottomRightRadius)).toBeGreaterThan(0)
    }

    expectActionRadii()
    alignBtn.click()
    await waitFor(() =>
      expect(article.querySelector('.link-align-panel')).not.toBeNull(),
    )
    expectActionRadii()
  })
})
