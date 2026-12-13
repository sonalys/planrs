import { render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { accessState } from '@/lib/app/core/access.svelte'
import {
  linkBlockAdded,
  requestLinkBlockPreview,
  setLinkBlockAlign,
  setLinkBlockLayout,
  showLinkBlockAsLink,
} from '@/lib/app/page/linkBlocks'
import { linkPreviewPending } from '@/lib/app/page/linkPreviews'
import {
  type ClipboardContent,
  setClipboardAccess,
} from '@/lib/editor/clipboardCommands'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { documentId, newSectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import PageStructureHarness from '@/test/PageStructureHarness.svelte'
import { LONG_PRESS_MS } from '@/lib/utils/longPress'

/*
 * Requirements: a lone link pasted into an empty paragraph of a page becomes
 * a link block whose preview is asked for and stored (FR-LINK-001,
 * FR-LINK-003, FR-LINK-005); pasted anywhere else it stays a link
 * (FR-LINK-002); Show preview turns a link in the text into a block between
 * the text around it (FR-LINK-021) and Show as link turns a block back into
 * a link (FR-LINK-020); a writer chooses the card layout from the card and
 * from the link editor (FR-LINK-040, FR-LINK-042); each
 * change and the stored preview are one undoable step (FR-LINK-023), like any
 * other block's (FR-LINK-030). The preview
 * endpoint is stubbed at `fetch`; everything above it is the app's own code.
 */

const PAGE = documentId('0190a000-0000-7000-8000-0000000000e1')
const HREF = 'https://example.com/a'

let blocks: PageSectionEntry[] = []
let requests: Array<{ url: URL; body: { query?: string; variables?: { documentId?: string; url?: string } } }> = []
let held: Array<() => void> = []
let holding = false
const fetchFromNetwork = globalThis.fetch

function answer(): Response {
  return new Response(
    JSON.stringify({
      data: {
        previewLink: {
          url: HREF,
          title: 'Example article',
          description: 'What the page says.',
          site: 'Example',
          image: null,
        },
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

/** The page's blocks, as the page document holds them and the app reads them. */
function showBlocks(next: PageSectionEntry[]): void {
  blocks = next
  pageDocumentState.snapshot = { ...pageDocumentState.snapshot, blocks: next }
}

beforeEach(() => {
  routingState.selectedId = PAGE
  accessState.pageCanWrite = true
  requests = []
  held = []
  holding = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href)
      if (url.pathname !== '/api/graphql') {
        return fetchFromNetwork(input, init)
      }
      const parsed = JSON.parse(String(init?.body)) as {
        query?: string
        variables?: { documentId?: string; url?: string }
      }
      if (!parsed.query?.includes('previewLink')) {
        return fetchFromNetwork(input, init)
      }
      requests.push({ url, body: parsed })
      if (holding) await new Promise<void>((resolve) => held.push(resolve))
      return answer()
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  routingState.selectedId = null
  showBlocks([])
})

function setup(sections: PageSectionEntry[]): HTMLElement {
  showBlocks(sections)
  const { container } = render(PageStructureHarness, {
    sections,
    lists: {},
    onBlocks: showBlocks,
    linkPreviewPending,
    onRequestLinkBlockPreview: requestLinkBlockPreview,
    onShowLinkBlockAsLink: showLinkBlockAsLink,
    onSetLinkBlockLayout: setLinkBlockLayout,
    onSetLinkBlockAlign: setLinkBlockAlign,
    onLinkBlockAdded: linkBlockAdded,
  })
  return container
}

function text(value: string): PageSectionEntry {
  return { id: newSectionId(), type: 'text', value }
}

function flowEditor(container: HTMLElement): HTMLElement {
  const flow = container.querySelector<HTMLElement>('[data-flow-editor]')
  if (!flow) throw new Error('page editor missing')
  return flow
}

async function paragraph(
  container: HTMLElement,
  content: string,
): Promise<HTMLElement> {
  return waitFor(() => {
    const found = [
      ...flowEditor(container).querySelectorAll<HTMLElement>('p'),
    ].find((element) => element.textContent === content)
    if (!found) throw new Error(`paragraph ${content} missing`)
    return found
  })
}

function paragraphs(container: HTMLElement): string[] {
  return [...flowEditor(container).querySelectorAll('p')]
    .filter((element) => !element.closest('[data-section-widget-frame]'))
    .map((element) => element.textContent ?? '')
}

function paste(target: HTMLElement, plain: string, html?: string): ClipboardEvent {
  const data = new DataTransfer()
  data.setData('text/plain', plain)
  if (html !== undefined) data.setData('text/html', html)
  const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: data })
  target.dispatchEvent(event)
  return event
}

function types(): string[] {
  return blocks.map((block) => block.type)
}

function linkOf(index: number): PageSectionEntry['link'] {
  return blocks[index]?.link
}

async function caretAtEnd(element: HTMLElement): Promise<void> {
  await userEvent.click(element)
  await userEvent.keyboard('{End}')
}

/**
 * The action sheet of the page's link card, opened with More: this
 * browser is a touch device, where More stands for the card's actions
 * (FR-LINK-026).
 */
async function cardSheet(container: HTMLElement): Promise<HTMLDialogElement> {
  const more = await waitFor(() => {
    const found = container.querySelector<HTMLButtonElement>('.link-card-more')
    if (!found) throw new Error('More missing')
    return found
  })
  await userEvent.click(more)
  return openSheet()
}

function openSheet(): Promise<HTMLDialogElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLDialogElement>('dialog.link-sheet')
    if (!found?.open) throw new Error('sheet not open')
    return found
  })
}

/** The sheet's row labeled `label`; a row's drawing is not its label. */
function sheetRow(sheet: HTMLElement, label: string): HTMLButtonElement {
  const found = [...sheet.querySelectorAll<HTMLButtonElement>('.link-sheet-row')].find(
    (row) => row.querySelector(':scope > span:not([aria-hidden="true"])')?.textContent === label,
  )
  if (!found) throw new Error(`${label} missing`)
  return found
}

/** A finger on `element`: down now, and up (with its click) when released. */
function touch(element: Element) {
  const box = element.getBoundingClientRect()
  const init = {
    pointerType: 'touch',
    pointerId: 7,
    isPrimary: true,
    bubbles: true,
    cancelable: true,
    clientX: box.left + box.width / 2,
    clientY: box.top + box.height / 2,
  }
  element.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }))
  return {
    /** Lift the finger; whether the click it makes was let through. */
    release(): boolean {
      element.dispatchEvent(new PointerEvent('pointerup', init))
      return element.dispatchEvent(new MouseEvent('click', init))
    },
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function undo(container: HTMLElement, at: string): Promise<void> {
  await caretAtEnd(await paragraph(container, at))
  await userEvent.keyboard('{Control>}z{/Control}')
}

describe('pasting a link', () => {
  // FR-LINK-001, FR-LINK-003, FR-LINK-005, FR-LINK-023, FR-LINK-030
  it('makes a block of a lone link pasted into an empty paragraph', async () => {
    const container = setup([text('<p>Before</p>'), text('<p></p>')])
    await paragraph(container, 'Before')
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    holding = true
    expect(paste(flowEditor(container), ` ${HREF} `).defaultPrevented).toBe(true)

    // The empty paragraph's block is replaced by the link block.
    await waitFor(() => expect(types()).toEqual(['text', 'link']))
    expect(linkOf(1)).toEqual({ href: HREF })
    const id = blocks[1]?.id ?? ''
    // The writer who asked sees the block loading.
    const card = await waitFor(() => {
      const found = container.querySelector('.link-section article.link-card')
      if (!found) throw new Error('card missing')
      return found
    })
    await waitFor(() => expect(card.getAttribute('aria-busy')).toBe('true'))
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body.variables).toEqual({ documentId: PAGE, url: HREF })
    // Nothing follows the block: the caret stops right after it.
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-block-end')).toBe(id),
    )

    for (const release of held.splice(0)) release()
    await waitFor(() =>
      expect(linkOf(1)?.preview).toEqual({
        title: 'Example article',
        description: 'What the page says.',
        site: 'Example',
      }),
    )
    const title = await waitFor(() => {
      const found = container.querySelector<HTMLAnchorElement>(
        '.link-card .card-link',
      )
      if (found?.textContent !== 'Example article') throw new Error('no preview')
      return found
    })
    expect(title.getAttribute('href')).toBe(HREF)
    expect(title.getAttribute('rel')).toBe('noopener noreferrer')
    expect(container.querySelector('[aria-busy="true"]')).toBeNull()

    // The stored preview is one step, the block another.
    await undo(container, 'Before')
    await waitFor(() => expect(linkOf(1)).toEqual({ href: HREF }))
    expect(types()).toEqual(['text', 'link'])
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(types()).toEqual(['text', 'text']))
    await waitFor(() =>
      expect(container.querySelector('.link-section')).toBeNull(),
    )
    expect(paragraphs(container)).toEqual(['Before', ''])

    // FR-SECTION-052: redo brings the block back.
    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')
    await waitFor(() => expect(types()).toEqual(['text', 'link']))
    // Nothing more was asked for.
    expect(requests).toHaveLength(1)
  })

  // FR-LINK-001: HTML that is nothing but that link is still a lone link.
  it('makes a block of a lone link that comes with HTML of just that link', async () => {
    const container = setup([text('<p>Before</p>'), text('<p></p>')])
    await paragraph(container, 'Before')
    const empty = flowEditor(container).querySelectorAll('p')[1]
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    paste(flowEditor(container), HREF, `<a href="${HREF}">${HREF}</a>`)
    await waitFor(() => expect(types()).toEqual(['text', 'link']))
  })

  // FR-LINK-002
  it('keeps a link pasted into text, a heading, or beside other content a link', async () => {
    const heading: PageSectionEntry = {
      id: newSectionId(),
      type: 'heading',
      value: 'Title',
      level: 2,
    }
    const container = setup([text('<p>Before</p>'), heading, text('<p></p>')])
    await caretAtEnd(await paragraph(container, 'Before'))
    paste(flowEditor(container), HREF)
    await waitFor(() => {
      const link = flowEditor(container).querySelector(`p a[href="${HREF}"]`)
      expect(link?.textContent).toBe(HREF)
    })

    const title = await waitFor(() => {
      const found = flowEditor(container).querySelector<HTMLElement>('h2')
      if (!found) throw new Error('heading missing')
      return found
    })
    await caretAtEnd(title)
    paste(flowEditor(container), 'https://example.com/b')
    await waitFor(() =>
      expect(title.textContent).toContain('https://example.com/b'),
    )

    // An empty paragraph, but the copy holds more than the link.
    const empty = [...flowEditor(container).querySelectorAll('p')].at(-1)
    if (!(empty instanceof HTMLElement)) throw new Error('empty line missing')
    await userEvent.click(empty)
    paste(
      flowEditor(container),
      'https://example.com/c',
      '<p>See <a href="https://example.com/c">https://example.com/c</a></p>',
    )
    await waitFor(() =>
      expect(
        flowEditor(container).querySelector('a[href="https://example.com/c"]'),
      ).not.toBeNull(),
    )
    expect(types()).toEqual(['text', 'heading', 'text'])
    expect(container.querySelector('.link-section')).toBeNull()
    expect(requests).toHaveLength(0)
  })
})

/** Open the link editor of the first link in the page's text. */
async function openLinkEditor(container: HTMLElement): Promise<void> {
  const anchor = await waitFor(() => {
    const found = flowEditor(container).querySelector('a')
    if (!found?.firstChild) throw new Error('link missing')
    return found
  })
  await userEvent.click(anchor)
  const range = document.createRange()
  range.selectNodeContents(anchor)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
  const linkButton = await waitFor(() => {
    const found = document.body.querySelector<HTMLButtonElement>(
      ':scope > .rich-text-toolbar button[aria-label="Link"]',
    )
    if (!found) throw new Error('toolbar missing')
    return found
  })
  await userEvent.click(linkButton)
}

/** A choice of FR-LINK-042 in the open link editor. */
function linkEditorChoice(label: string): Promise<HTMLButtonElement> {
  return waitFor(() => {
    const found = document.body.querySelector<HTMLButtonElement>(
      `.rich-text-link-panel [role="group"] button[aria-label="${label}"]`,
    )
    if (!found) throw new Error(`${label} missing`)
    return found
  })
}

describe('switching between a link and a block', () => {
  // FR-LINK-021, FR-LINK-023, FR-LINK-042
  it('turns a link in the text into a block between the text around it', async () => {
    const container = setup([
      text(`<p>See <a href="${HREF}">${HREF}</a> for more</p>`),
    ])
    await openLinkEditor(container)
    const show = await linkEditorChoice('Image beside text')
    // FR-LINK-042: the link editor reports link as the choice in use.
    expect(
      document.body
        .querySelector('.rich-text-link-panel button[aria-label="Show as link"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true')
    await userEvent.click(show)

    await waitFor(() => expect(types()).toEqual(['text', 'link', 'text']))
    expect(linkOf(1)?.href).toBe(HREF)
    expect(linkOf(1)?.layout).toBeUndefined()
    await waitFor(() => expect(paragraphs(container)).toEqual(['See', 'for more']))
    await waitFor(() => expect(linkOf(1)?.preview?.title).toBe('Example article'))
    expect(requests).toHaveLength(1)

    await undo(container, 'See')
    await waitFor(() => expect(linkOf(1)).toEqual({ href: HREF }))
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(types()).toEqual(['text']))
    await waitFor(() =>
      expect(paragraphs(container)).toEqual([`See ${HREF} for more`]),
    )
    expect(
      flowEditor(container).querySelector(`a[href="${HREF}"]`)?.textContent,
    ).toBe(HREF)
  })

  // FR-LINK-021, FR-LINK-041, FR-LINK-042: from the text, straight to the
  // stacked layout, which the stored preview keeps.
  it('turns a link in the text into a stacked block', async () => {
    const container = setup([
      text(`<p>See <a href="${HREF}">${HREF}</a> for more</p>`),
    ])
    await openLinkEditor(container)
    await userEvent.click(await linkEditorChoice('Image on top'))

    await waitFor(() => expect(types()).toEqual(['text', 'link', 'text']))
    await waitFor(() => expect(linkOf(1)?.preview?.title).toBe('Example article'))
    expect(linkOf(1)).toEqual({
      href: HREF,
      layout: 'stacked',
      preview: expect.objectContaining({ title: 'Example article' }),
    })
    await waitFor(() =>
      expect(
        container.querySelector<HTMLElement>('article.link-card')?.dataset.layout,
      ).toBe('stacked'),
    )
    expect(requests).toHaveLength(1)
  })

  // FR-LINK-046, FR-LINK-042: a mouse over a link shows the choices beside
  // its end; one makes a block in that layout.
  it('offers the choices in a popup beside a link the mouse is over', async () => {
    const container = setup([
      text(`<p>See <a href="${HREF}">${HREF}</a> for more</p>`),
    ])
    const anchor = await waitFor(() => {
      const found = flowEditor(container).querySelector('a')
      if (!found?.firstChild) throw new Error('link missing')
      return found
    })
    const focused = document.activeElement
    await userEvent.hover(anchor)
    const popup = await waitFor(() => {
      const found = document.body.querySelector<HTMLElement>(
        ':scope > .rich-text-link-popup',
      )
      if (!found) throw new Error('popup missing')
      return found
    })
    // Under the link, its end at the link's end, without taking the focus.
    const link = anchor.getBoundingClientRect()
    const box = popup.getBoundingClientRect()
    expect(box.top).toBeGreaterThanOrEqual(link.bottom)
    expect(box.right).toBeCloseTo(link.right, 0)
    expect(document.activeElement).toBe(focused)
    // FR-LINK-047, FR-EDITOR-063: URL preview above an actions bar with Copy
    // link, Edit link, and Remove link set apart from the layout choices.
    expect(popup.querySelector('.rich-text-link-url')?.textContent?.trim()).toBe(
      HREF,
    )
    const actionsRow = popup.querySelector<HTMLElement>(
      '.rich-text-link-popup-actions',
    )
    if (!actionsRow) throw new Error('popup actions row missing')
    const parts = [...actionsRow.children].map(
      (part) => part.getAttribute('aria-label') ?? part.className,
    )
    expect(parts).toEqual([
      'Copy link',
      'link-copy-status',
      'Edit link',
      'Remove link',
      'link-actions-divider',
      'Show link as',
    ])
    expect(
      popup
        .querySelector('button[aria-label="Show as link"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true')
    // Escape puts it away; the mouse brings it back.
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.body.querySelector('.rich-text-link-popup')).toBeNull(),
    )
    await userEvent.unhover(anchor)
    await userEvent.hover(anchor)
    const stacked = await waitFor(() => {
      const found = document.body.querySelector<HTMLButtonElement>(
        '.rich-text-link-popup button[aria-label="Image on top"]',
      )
      if (!found) throw new Error('popup missing')
      return found
    })
    // The mouse moves from the link onto the popup, which stays.
    await userEvent.hover(stacked)
    await userEvent.click(stacked)

    await waitFor(() => expect(types()).toEqual(['text', 'link', 'text']))
    expect(linkOf(1)?.layout).toBe('stacked')
    await waitFor(() => expect(linkOf(1)?.preview?.title).toBe('Example article'))
    expect(document.body.querySelector('.rich-text-link-popup')).toBeNull()
    expect(requests).toHaveLength(1)
  })

  // FR-LINK-047: the popup copies the link's address as text and as a link.
  it('copies the link from the popup', async () => {
    const copied: ClipboardContent[] = []
    setClipboardAccess({
      canWrite: () => true,
      write: async (content) => {
        copied.push(content)
      },
    })
    try {
      const container = setup([
        text(`<p>See <a href="${HREF}">${HREF}</a> for more</p>`),
      ])
      const anchor = await waitFor(() => {
        const found = flowEditor(container).querySelector('a')
        if (!found?.firstChild) throw new Error('link missing')
        return found
      })
      await userEvent.hover(anchor)
      const copy = await waitFor(() => {
        const found = document.body.querySelector<HTMLButtonElement>(
          '.rich-text-link-popup button[aria-label="Copy link"]',
        )
        if (!found) throw new Error('popup missing')
        return found
      })
      await userEvent.hover(copy)
      await userEvent.click(copy)
      await waitFor(() => expect(copied).toHaveLength(1))
      const { plain, html } = copied[0]?.wire() ?? { plain: '', html: '' }
      expect(plain).toBe(HREF)
      expect(html).toContain(`href="${HREF}"`)
      await waitFor(() =>
        expect(
          document.body.querySelector('.rich-text-link-popup [role="status"]')
            ?.textContent,
        ).toBe('Copied'),
      )
    } finally {
      setClipboardAccess(null)
    }
  })

  // FR-LINK-048: nothing shows while a selection is being made.
  it('shows no popup while a mouse button or Shift is held', async () => {
    const container = setup([
      text(`<p>See <a href="${HREF}">${HREF}</a> for more</p>`),
    ])
    const anchor = await waitFor(() => {
      const found = flowEditor(container).querySelector('a')
      if (!found?.firstChild) throw new Error('link missing')
      return found
    })
    for (const held of [{ buttons: 1 }, { shiftKey: true }]) {
      anchor.dispatchEvent(
        new PointerEvent('pointerover', {
          pointerType: 'mouse',
          bubbles: true,
          ...held,
        }),
      )
      await new Promise((resolve) => requestAnimationFrame(resolve))
      expect(document.body.querySelector('.rich-text-link-popup')).toBeNull()
    }
    // With nothing held, it shows.
    anchor.dispatchEvent(
      new PointerEvent('pointerover', { pointerType: 'mouse', bubbles: true }),
    )
    await waitFor(() =>
      expect(document.body.querySelector('.rich-text-link-popup')).not.toBeNull(),
    )
    // Pressing a button puts it away.
    anchor.dispatchEvent(
      new PointerEvent('pointerdown', { pointerType: 'mouse', bubbles: true, buttons: 1 }),
    )
    await waitFor(() =>
      expect(document.body.querySelector('.rich-text-link-popup')).toBeNull(),
    )
  })

  // FR-LINK-051, FR-LINK-052, FR-LINK-053: holding a link of the text opens
  // its action sheet, without opening the link; a card choice makes a block.
  it('opens the action sheet of a held link and makes a block from it', async () => {
    const container = setup([
      text(`<p>See <a href="${HREF}">${HREF}</a> for more</p>`),
    ])
    const anchor = await waitFor(() => {
      const found = flowEditor(container).querySelector('a')
      if (!found?.firstChild) throw new Error('link missing')
      return found
    })
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      const finger = touch(anchor)
      await pause(LONG_PRESS_MS + 100)
      const sheet = await openSheet()
      expect(finger.release()).toBe(false)
      expect(open).not.toHaveBeenCalled()
      // Named by the link's host: a link in the text has no preview.
      expect(sheet.querySelector('h1')?.textContent).toBe('example.com')
      expect(sheetRow(sheet, 'Link').getAttribute('aria-pressed')).toBe('true')
      await userEvent.click(sheetRow(sheet, 'Image on top'))

      await waitFor(() => expect(types()).toEqual(['text', 'link', 'text']))
      expect(linkOf(1)?.layout).toBe('stacked')
      await waitFor(() => expect(document.querySelector('dialog.link-sheet')).toBeNull())
    } finally {
      open.mockRestore()
    }
  })

  // FR-LINK-055: a quick tap on a link of the text still opens it.
  it('opens a tapped link', async () => {
    const container = setup([
      text(`<p>See <a href="${HREF}">${HREF}</a> for more</p>`),
    ])
    const anchor = await waitFor(() => {
      const found = flowEditor(container).querySelector('a')
      if (!found?.firstChild) throw new Error('link missing')
      return found
    })
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      const finger = touch(anchor)
      await pause(100)
      finger.release()
      expect(open).toHaveBeenCalledOnce()
      expect(open.mock.calls[0]?.[0]).toBe(HREF)
      expect(document.querySelector('dialog.link-sheet')).toBeNull()
    } finally {
      open.mockRestore()
    }
  })

  // FR-LINK-020, FR-LINK-023, FR-LINK-030
  it('turns a block into a link in the text, and back with undo', async () => {
    const preview = { title: 'Example article', site: 'Example' }
    const block: PageSectionEntry = {
      id: newSectionId(),
      type: 'link',
      link: { href: HREF, preview },
    }
    const warn = vi.spyOn(console, 'warn')
    const container = setup([text('<p>Before</p>'), block, text('<p>After</p>')])
    const sheet = await cardSheet(container)
    expect(sheet.querySelector('h1')?.textContent).toBe('Example article')
    // A block with a preview is not asked for one again.
    expect(() => sheetRow(sheet, 'Load preview')).toThrow()
    await userEvent.click(sheetRow(sheet, 'Link'))

    await waitFor(() => expect(types()).toEqual(['text', 'text', 'text']))
    await waitFor(() =>
      expect(paragraphs(container)).toEqual(['Before', HREF, 'After']),
    )
    // The card goes without Svelte reading what it left behind.
    expect(warn.mock.calls.flat().join(' ')).not.toMatch(/derived_inert/)
    warn.mockRestore()
    expect(
      flowEditor(container).querySelector(`p a[href="${HREF}"]`)?.textContent,
    ).toBe(HREF)
    expect(container.querySelector('.link-section')).toBeNull()

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(types()).toEqual(['text', 'link', 'text']))
    expect(blocks[1]).toEqual(block)
    await waitFor(() =>
      expect(container.querySelector('.link-card .card-link')?.textContent).toBe(
        'Example article',
      ),
    )
    expect(requests).toHaveLength(0)
  })
})

describe('choosing the card layout', () => {
  // FR-LINK-040, FR-LINK-043, FR-LINK-023: the layout is stored in the block, as one
  // step of the page editor's history.
  it('stores the chosen layout in the block, and undo takes it back', async () => {
    const preview = {
      title: 'Example article',
      site: 'Example',
      image: { blob: documentId('0190a000-0000-7000-8000-0000000000e2') },
    }
    const block: PageSectionEntry = {
      id: newSectionId(),
      type: 'link',
      link: { href: HREF, preview },
    }
    const container = setup([text('<p>Before</p>'), block])
    let sheet = await cardSheet(container)
    expect(sheetRow(sheet, 'Image on top').getAttribute('aria-pressed')).toBe('false')
    await userEvent.click(sheetRow(sheet, 'Image on top'))

    await waitFor(() =>
      expect(linkOf(1)).toEqual({ href: HREF, preview, layout: 'stacked' }),
    )
    await waitFor(() =>
      expect(
        container.querySelector<HTMLElement>('article.link-card')?.dataset.layout,
      ).toBe('stacked'),
    )
    await waitFor(() => expect(document.querySelector('dialog.link-sheet')).toBeNull())
    sheet = await cardSheet(container)
    expect(sheetRow(sheet, 'Image on top').getAttribute('aria-pressed')).toBe('true')
    await userEvent.click(
      [...sheet.querySelectorAll('button')].find((b) => b.ariaLabel === 'Close') ??
        sheet,
    )
    await waitFor(() => expect(document.querySelector('dialog.link-sheet')).toBeNull())

    await undo(container, 'Before')
    await waitFor(() => expect(linkOf(1)).toEqual({ href: HREF, preview }))
    await waitFor(() =>
      expect(
        container.querySelector<HTMLElement>('article.link-card')?.dataset.layout,
      ).toBe('side'),
    )
    expect(requests).toHaveLength(0)
  })

  // FR-LINK-040: Enter on the layout in use, or at the caret after the
  // block, leaves the layout as it is.
  it('leaves the layout alone when Enter is pressed', async () => {
    const block: PageSectionEntry = {
      id: newSectionId(),
      type: 'link',
      link: { href: HREF, preview: { title: 'Example article' }, layout: 'stacked' },
    }
    const container = setup([text('<p>Before</p>'), block])
    const sheet = await cardSheet(container)
    sheetRow(sheet, 'Image on top').focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(document.querySelector('dialog.link-sheet')).toBeNull())
    const end = container.querySelector<HTMLElement>(
      `[data-block-end="${block.id}"]`,
    )
    if (!end) throw new Error('caret after the block missing')
    end.focus()
    await userEvent.keyboard('{Enter}')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(linkOf(1)).toEqual(block.link)
    expect(
      container.querySelector<HTMLElement>('article.link-card')?.dataset.layout,
    ).toBe('stacked')
  })
})

describe('aligning the card', () => {
  afterEach(async () => {
    document.querySelector<HTMLDialogElement>('dialog.link-sheet')?.close()
    // The window these tests otherwise run in (vitest.browser.config.ts).
    await page.viewport(414, 896)
  })

  /** The card, its block, and the page column, as laid out now. */
  function boxes(container: HTMLElement): {
    card: DOMRect
    block: DOMRect
    column: DOMRect
    caret: DOMRect
  } {
    const card = container.querySelector<HTMLElement>('article.link-card')
    const block = card?.closest<HTMLElement>('[data-page-section]')
    const column = block?.parentElement
    const caret = block?.querySelector<HTMLElement>('.block-end-caret')
    if (!card || !block || !column || !caret) throw new Error('link block missing')
    return {
      card: card.getBoundingClientRect(),
      block: block.getBoundingClientRect(),
      column: column.getBoundingClientRect(),
      caret: caret.getBoundingClientRect(),
    }
  }

  /** The block is exactly as wide as its card, and the caret after it beside it. */
  function hugs(box: ReturnType<typeof boxes>): void {
    expect(Math.abs(box.block.left - box.card.left)).toBeLessThanOrEqual(1)
    expect(Math.abs(box.block.right - box.card.right)).toBeLessThanOrEqual(1)
    expect(box.caret.left).toBeGreaterThanOrEqual(box.card.right)
    expect(box.caret.left).toBeLessThanOrEqual(box.card.right + 8)
  }

  async function align(container: HTMLElement, label: string): Promise<void> {
    const sheet = await cardSheet(container)
    await userEvent.click(sheetRow(sheet, label))
    await waitFor(() => expect(document.querySelector('dialog.link-sheet')).toBeNull())
  }

  // FR-LINK-056, FR-LINK-058, FR-LINK-060, FR-LINK-023: the card, and the
  // block with it, sits where it is aligned; each choice is stored in the
  // block as one step of the page editor's history.
  it('places the card where it is aligned, and undo takes it back', async () => {
    await page.viewport(1280, 900)
    const preview = { title: 'Example article', site: 'Example' }
    const block: PageSectionEntry = {
      id: newSectionId(),
      type: 'link',
      link: { href: HREF, preview },
    }
    const container = setup([text('<p>Before</p>'), block, text('<p>After</p>')])
    const left = await waitFor(() => boxes(container))
    // The column is wider than the card, so the alignment shows.
    expect(left.column.width).toBeGreaterThan(left.card.width + 40)
    expect(Math.abs(left.card.left - left.column.left)).toBeLessThanOrEqual(1)
    hugs(left)

    await align(container, 'Align centre')
    await waitFor(() => expect(linkOf(1)).toEqual({ href: HREF, preview, align: 'center' }))
    await waitFor(() => {
      const box = boxes(container)
      const before = box.card.left - box.column.left
      const after = box.column.right - box.card.right
      expect(before).toBeGreaterThan(20)
      expect(Math.abs(before - after)).toBeLessThanOrEqual(1)
      hugs(box)
    })
    const sheet = await cardSheet(container)
    expect(sheetRow(sheet, 'Align centre').getAttribute('aria-pressed')).toBe('true')
    await userEvent.click(sheetRow(sheet, 'Align right'))
    await waitFor(() => expect(document.querySelector('dialog.link-sheet')).toBeNull())
    await waitFor(() => expect(linkOf(1)).toEqual({ href: HREF, preview, align: 'right' }))
    await waitFor(() => {
      const box = boxes(container)
      expect(Math.abs(box.card.right - box.column.right)).toBeLessThanOrEqual(1)
      hugs(box)
    })

    await undo(container, 'Before')
    await waitFor(() => expect(linkOf(1)).toEqual({ href: HREF, preview, align: 'center' }))
    await undo(container, 'Before')
    await waitFor(() => expect(linkOf(1)).toEqual({ href: HREF, preview }))
    await waitFor(() => {
      const box = boxes(container)
      expect(Math.abs(box.card.left - box.column.left)).toBeLessThanOrEqual(1)
      hugs(box)
    })
    expect(requests).toHaveLength(0)
  })

  // FR-LINK-056, FR-LINK-014: a reader of the page sees the card where its
  // writer aligned it, and no way to change that.
  it('shows a reader the card where it is aligned', async () => {
    await page.viewport(1280, 900)
    const block: PageSectionEntry = {
      id: newSectionId(),
      type: 'link',
      link: {
        href: HREF,
        preview: { title: 'Example article', site: 'Example' },
        align: 'right',
      },
    }
    const { container } = render(PageSectionsHarness, {
      sections: [text('<p>Before</p>'), block],
      newSectionAfterKey: null,
      pageCanWrite: false,
    })
    const card = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('article.link-card')
      if (!found) throw new Error('card missing')
      return found
    })
    const section = card.closest<HTMLElement>('[data-page-section]')
    const column = section?.parentElement
    if (!section || !column) throw new Error('link block missing')
    expect(section.dataset.align).toBe('right')
    const box = card.getBoundingClientRect()
    const room = column.getBoundingClientRect()
    expect(room.width).toBeGreaterThan(box.width + 40)
    expect(Math.abs(box.right - room.right)).toBeLessThanOrEqual(1)
    expect(container.querySelector('.link-align-toggle')).toBeNull()
  })

  // FR-LINK-056, FR-LINK-019: in a column narrower than the card's widest
  // size, the card fills it whatever its alignment.
  it('fills a narrow column whatever its alignment', async () => {
    const container = setup([
      text('<p>Before</p>'),
      {
        id: newSectionId(),
        type: 'link',
        link: { href: HREF, preview: { title: 'Example article' }, align: 'right' },
      },
    ])
    const box = await waitFor(() => boxes(container))
    expect(box.column.width).toBeLessThan(640)
    expect(Math.abs(box.card.left - box.column.left)).toBeLessThanOrEqual(1)
    expect(Math.abs(box.card.right - box.column.right)).toBeLessThanOrEqual(1)
    hugs(box)
  })
})
