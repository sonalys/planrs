import { render, screen, waitFor, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import PageToc from './PageToc.svelte'

/*
 * Requirements: a Contents tab on the top-right lists the headings of the page
 * text (FR-SECTION-013, FR-SECTION-100). It is docked below the topbar, stays
 * visible while scrolling, and scrolls internally. Opening it pulls the
 * vertical tab left and reveals a full-height panel instead of leaving the tab
 * at the viewport edge. On desktop the panel shrinks the page column; below
 * the sidebar breakpoint it is an overlay with a backdrop and closes after
 * choosing an entry. The open/closed preference is shared across documents.
 * Entries open a `toc:` focus (FR-SECTION-099), and the entry for the place
 * being read is marked (FR-SECTION-101).
 *
 * The fixture is the page editor's DOM: one `[data-flow-editor]` root whose
 * text and heading blocks are `section[data-page-section][data-section-kind]`
 * holding native `h1`–`h3` headings. `PageToc.browser.test.ts` renders the
 * real editor.
 */

const TOC_STORAGE_KEY = 'planrs:offline:tocOpen'

interface BlockSpec {
  id: string
  /** The block's headings and paragraphs, as the page editor renders them. */
  html: string
  kind?: 'text' | 'heading'
}

function buildPage(blocks: BlockSpec[]): HTMLElement {
  const main = document.createElement('div')
  main.className = 'main'
  const page = document.createElement('article')
  page.className = 'page'
  const editor = document.createElement('div')
  editor.className = 'tiptap ProseMirror rich-text-content'
  editor.dataset.flowEditor = ''
  editor.contentEditable = 'true'
  // jsdom does not focus a bare contenteditable element; the browser does.
  editor.tabIndex = 0
  for (const block of blocks) {
    const section = document.createElement('section')
    section.className = 'block page-block flow-section'
    section.dataset.pageSection = block.id
    section.dataset.sectionKind = block.kind ?? 'text'
    section.innerHTML = `<div class="page-block-content"><div class="section-editor"><div class="rich-text-section">${block.html}</div></div></div>`
    editor.append(section)
  }
  page.append(editor)
  main.append(page)
  document.body.append(main)
  return page
}

function pageEditor(): HTMLElement {
  const editor = document.querySelector<HTMLElement>('[data-flow-editor]')
  if (!editor) throw new Error('page editor missing')
  return editor
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
  localStorage.clear()
})

function mockViewport(mobile: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: mobile && query.includes('860px'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  )
}

describe('PageToc', () => {
  // FR-SECTION-013, FR-SECTION-099, FR-SECTION-100
  it('lists the headings of the page text with their levels and focus keys', async () => {
    const page = buildPage([
      { id: 'section-intro', kind: 'heading', html: '<h1>  Overview  </h1>' },
      {
        id: 'section-details',
        html: '<h2>Details</h2><p>Body</p><h3>Appendix</h3>',
      },
      { id: 'section-empty', html: '<h2>   </h2><p>No heading here</p>' },
    ])
    // Headings outside the page text never appear: the properties panel
    // above it, a view of another page's block inside it, and anything
    // outside the page.
    page.insertAdjacentHTML('afterbegin', '<h2>Properties</h2>')
    pageEditor().insertAdjacentHTML(
      'beforeend',
      '<section class="block page-block page-section-widget" data-page-section="section-view"><h2>Viewed heading</h2></section>',
    )
    document.body.insertAdjacentHTML('beforeend', '<h1>Stray</h1>')

    const onopen = vi.fn()
    const onstatechange = vi.fn()
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000301',
      onopen,
      onstatechange,
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const nav = await screen.findByRole('navigation', {
      name: 'Page headings',
    })
    const items = Array.from(nav.querySelectorAll('button'))
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      'Overview',
      'Details',
      'Appendix',
    ])
    expect(items.map((item) => item.style.paddingLeft)).toEqual([
      '8px',
      '20px',
      '32px',
    ])
    expect(items[0]).toHaveClass('level-1')
    expect(items[1]).toHaveClass('level-2')
    expect(items[2]).toHaveClass('level-3')
    for (const outside of ['Properties', 'Viewed heading', 'Stray']) {
      expect(within(nav).queryByText(outside)).not.toBeInTheDocument()
    }
    await waitFor(() =>
      expect(onstatechange).toHaveBeenCalledWith({
        open: true,
        available: true,
      }),
    )

    const editorFocus = vi.spyOn(pageEditor(), 'focus')
    await userEvent.click(items[0])
    expect(onopen).toHaveBeenLastCalledWith('toc:section-intro:0')
    // The second heading of a block is named by its place in that block.
    await userEvent.click(items[2])
    expect(onopen).toHaveBeenLastCalledWith('toc:section-details:1')
    // Jumping from the contents must not put the caret in the page text.
    expect(editorFocus).not.toHaveBeenCalled()
  })

  // FR-SECTION-103
  it('ranks entries from the highest heading level on the page', async () => {
    buildPage([
      { id: 'section-goals', html: '<h2>Goals</h2><h3>Scope</h3>' },
      { id: 'section-risks', html: '<h2>Risks</h2>' },
    ])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000313',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const nav = await screen.findByRole('navigation', {
      name: 'Page headings',
    })
    const items = Array.from(nav.querySelectorAll('button'))
    expect(items.map((item) => item.style.paddingLeft)).toEqual([
      '8px',
      '20px',
      '8px',
    ])
    expect(items[0]).toHaveClass('level-1')
    expect(items[1]).toHaveClass('level-2')
    expect(items[2]).toHaveClass('level-1')
  })

  it('rescans when a heading is renamed', async () => {
    buildPage([{ id: 'section-rename', html: '<h2>Old heading</h2>' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000302',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    expect(
      await screen.findByRole('button', { name: 'Old heading' }),
    ).toBeInTheDocument()

    const text = document.querySelector('.page h2')?.firstChild
    if (!(text instanceof Text)) throw new Error('heading text missing')
    text.data = 'New heading'

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'New heading' }),
      ).toBeInTheDocument()
    })
    expect(
      screen.queryByRole('button', { name: 'Old heading' }),
    ).not.toBeInTheDocument()
  })

  // FR-SECTION-101
  it('marks the entry for the heading before the caret', async () => {
    buildPage([
      { id: 'section-first', html: '<h2>First</h2><p>First body</p>' },
      { id: 'section-second', html: '<h2>Second</h2><p>Second body</p>' },
    ])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000312',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const first = await screen.findByRole('button', { name: 'First' })
    const second = screen.getByRole('button', { name: 'Second' })
    // Without layout every heading is at the reading line, so scrolling marks
    // the last one; the caret then moves the mark.
    await waitFor(() => expect(second).toHaveAttribute('aria-current', 'location'))

    const body = document.querySelector(
      '[data-page-section="section-first"] p',
    )?.firstChild
    if (!(body instanceof Text)) throw new Error('first body missing')
    document.getSelection()?.collapse(body, 3)
    document.dispatchEvent(new Event('selectionchange'))

    await waitFor(() => expect(first).toHaveAttribute('aria-current', 'location'))
    expect(first).toHaveClass('active')
    expect(second).not.toHaveAttribute('aria-current')
  })

  // FR-SECTION-101
  it('keeps a chosen entry marked while the page scrolls to it', async () => {
    buildPage([
      { id: 'section-first', html: '<h2>First</h2><p>First body</p>' },
      { id: 'section-second', html: '<h2>Second</h2><p>Second body</p>' },
    ])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000314',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const first = await screen.findByRole('button', { name: 'First' })
    const second = screen.getByRole('button', { name: 'Second' })
    // Without layout the reading line marks the last heading, as at the
    // bottom of a page that cannot scroll a chosen heading up to it.
    await waitFor(() => expect(second).toHaveAttribute('aria-current', 'location'))
    const main = document.querySelector<HTMLElement>('.main')
    if (!main) throw new Error('main missing')

    await userEvent.click(first)
    main.dispatchEvent(new Event('scroll'))
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(first).toHaveAttribute('aria-current', 'location')

    // Once that scroll has ended, scrolling follows the reading line again.
    main.dispatchEvent(new Event('scrollend'))
    main.dispatchEvent(new Event('scroll'))
    await waitFor(() => expect(second).toHaveAttribute('aria-current', 'location'))

    // A wheel turn while the chosen entry's scroll runs is the member
    // scrolling: the mark follows the reading line at once.
    await userEvent.click(first)
    main.dispatchEvent(new Event('scroll'))
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(first).toHaveAttribute('aria-current', 'location')
    main.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }))
    main.dispatchEvent(new Event('scroll'))
    await waitFor(() => expect(second).toHaveAttribute('aria-current', 'location'))
  })

  it('docks to the scrollbar and pulls the tab with the panel', async () => {
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    const main = document.querySelector<HTMLElement>('.main')
    if (!main) throw new Error('main missing')
    Object.defineProperty(main, 'offsetWidth', {
      configurable: true,
      value: 1000,
    })
    Object.defineProperty(main, 'clientWidth', {
      configurable: true,
      value: 985,
    })

    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000305',
      onopen: vi.fn(),
    })

    const tab = await screen.findByRole('button', { name: 'Open contents' })
    await waitFor(() => {
      expect(
        document.querySelector<HTMLElement>('.page-toc')?.style.getPropertyValue(
          '--toc-scrollbar',
        ),
      ).toBe('15px')
    })

    await userEvent.click(tab)
    const panel = document.querySelector('.page-toc-panel')
    const collapse = screen.getByRole('button', { name: 'Collapse contents' })
    if (!panel) throw new Error('panel missing')
    // The tab is the left handle: expanding moves it left, with the panel
    // revealed to its right instead of leaving the tab at the viewport edge.
    expect(collapse.nextElementSibling).toBe(panel)
    expect(panel.previousElementSibling).toBe(collapse)
  })

  // FR-SECTION-100
  it('stays hidden when the page text has no headings', async () => {
    const page = buildPage([
      { id: 'section-empty', html: '<h2>   </h2><p>Only text</p>' },
    ])
    page.insertAdjacentHTML('afterbegin', '<h2>Properties</h2>')
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000303',
    })

    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(
      screen.queryByRole('button', { name: 'Open contents' }),
    ).not.toBeInTheDocument()
  })

  it('shows the page name and closes when clicking outside on mobile', async () => {
    mockViewport(true)
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000306',
      pageName: 'Feature tour',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    expect(await screen.findByText('Feature tour')).toBeInTheDocument()

    await userEvent.click(document.body)

    await waitFor(() =>
      expect(
        screen.queryByRole('navigation', { name: 'Page headings' }),
      ).not.toBeInTheDocument(),
    )
  })

  it('keeps the panel open when clicking outside on desktop', async () => {
    mockViewport(false)
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000307',
      pageName: 'Feature tour',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const nav = await screen.findByRole('navigation', {
      name: 'Page headings',
    })

    await userEvent.click(document.body)

    expect(nav).toBeInTheDocument()
  })

  it('closes on Escape while the contents has focus', async () => {
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000308',
      pageName: 'Feature tour',
      onopen: vi.fn(),
    })

    const tab = await screen.findByRole('button', { name: 'Open contents' })
    await userEvent.click(tab)
    expect(
      await screen.findByRole('navigation', { name: 'Page headings' }),
    ).toBeInTheDocument()
    expect(document.activeElement).toBe(tab)

    await userEvent.keyboard('{Escape}')

    await waitFor(() =>
      expect(
        screen.queryByRole('navigation', { name: 'Page headings' }),
      ).not.toBeInTheDocument(),
    )
  })

  // FR-SECTION-106
  it('opens on the current section with Ctrl+] and goes back with it', async () => {
    mockViewport(false)
    buildPage([
      { id: 'section-first', html: '<h2>First</h2><p>First body</p>' },
      { id: 'section-second', html: '<h2>Second</h2><p>Second body</p>' },
      { id: 'section-third', html: '<h2>Third</h2><p>Third body</p>' },
    ])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000317',
      onopen: vi.fn(),
    })
    const tab = await screen.findByRole('button', { name: 'Open contents' })
    expect(tab).toHaveAttribute('aria-keyshortcuts', 'Control+]')
    const body = document.querySelector(
      '[data-page-section="section-second"] p',
    )?.firstChild
    if (!(body instanceof Text)) throw new Error('second body missing')
    pageEditor().focus()
    document.getSelection()?.collapse(body, 4)
    document.dispatchEvent(new Event('selectionchange'))

    await userEvent.keyboard('{Control>}]{/Control}')
    const second = await screen.findByRole('button', { name: 'Second' })
    await waitFor(() => expect(document.activeElement).toBe(second))
    expect(second).toHaveAttribute('aria-current', 'location')
    expect(localStorage.getItem(TOC_STORAGE_KEY)).toBe('true')

    await userEvent.keyboard('{Control>}]{/Control}')
    await waitFor(() =>
      expect(
        screen.queryByRole('navigation', { name: 'Page headings' }),
      ).not.toBeInTheDocument(),
    )
    expect(document.activeElement).toBe(pageEditor())
    expect(document.getSelection()?.focusNode).toBe(body)
    expect(document.getSelection()?.focusOffset).toBe(4)
    expect(localStorage.getItem(TOC_STORAGE_KEY)).toBe('false')

    // Escape goes back the same way.
    await userEvent.keyboard('{Control>}]{/Control}')
    await waitFor(() => expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Second' }),
    ))
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(document.activeElement).toBe(pageEditor()))

    // A plain ] is text, not the shortcut.
    await userEvent.keyboard(']')
    expect(
      screen.queryByRole('navigation', { name: 'Page headings' }),
    ).not.toBeInTheDocument()
  })

  // FR-SECTION-106, FR-SECTION-107: jumping to another heading clears the
  // pre-open return target so Escape or Ctrl+] does not yank focus back.
  it('does not teleport focus back to the previous heading when closing after jumping via Enter', async () => {
    mockViewport(false)
    buildPage([
      { id: 'section-first', html: '<h2>First</h2><p>First body</p>' },
      { id: 'section-second', html: '<h2>Second</h2><p>Second body</p>' },
      { id: 'section-third', html: '<h2>Third</h2><p>Third body</p>' },
    ])
    const onopen = vi.fn()
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000319',
      onopen,
    })
    const tab = await screen.findByRole('button', { name: 'Open contents' })
    const body = document.querySelector(
      '[data-page-section="section-third"] p',
    )?.firstChild
    if (!(body instanceof Text)) throw new Error('third body missing')
    pageEditor().focus()
    document.getSelection()?.collapse(body, 2)
    document.dispatchEvent(new Event('selectionchange'))

    await userEvent.keyboard('{Control>}]{/Control}')
    const third = await screen.findByRole('button', { name: 'Third' })
    await waitFor(() => expect(document.activeElement).toBe(third))

    await userEvent.keyboard('{ArrowUp}{Enter}')
    expect(onopen).toHaveBeenLastCalledWith('toc:section-second:0')

    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(
        screen.queryByRole('navigation', { name: 'Page headings' }),
      ).not.toBeInTheDocument(),
    )
    expect(document.activeElement).toBe(tab)
    expect(document.activeElement).not.toBe(pageEditor())
  })

  // FR-SECTION-107
  it('moves between entries with the arrow keys, Home, and End', async () => {
    mockViewport(false)
    buildPage([
      { id: 'section-a', html: '<h2>Alpha</h2>' },
      { id: 'section-b', html: '<h2>Beta</h2>' },
      { id: 'section-c', html: '<h2>Gamma</h2>' },
    ])
    const onopen = vi.fn()
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000318',
      onopen,
    })
    await screen.findByRole('button', { name: 'Open contents' })

    await userEvent.keyboard('{Control>}]{/Control}')
    const alpha = await screen.findByRole('button', { name: 'Alpha' })
    const beta = screen.getByRole('button', { name: 'Beta' })
    const gamma = screen.getByRole('button', { name: 'Gamma' })
    // Without layout or a caret the reading line marks the last heading.
    await waitFor(() => expect(document.activeElement).toBe(gamma))

    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(gamma)
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(beta)
    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(alpha)
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(alpha)
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(gamma)
    await userEvent.keyboard('{ArrowUp}{Enter}')
    expect(onopen).toHaveBeenLastCalledWith('toc:section-b:0')
  })

  it('keeps the panel open when Escape comes from outside the contents', async () => {
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000309',
      pageName: 'Feature tour',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const nav = await screen.findByRole('navigation', {
      name: 'Page headings',
    })
    const outside = document.createElement('input')
    document.body.appendChild(outside)
    outside.focus()

    await userEvent.keyboard('{Escape}')

    expect(nav).toBeInTheDocument()
  })

  // FR-SECTION-104
  it('closes on mobile when the sidebar drawer opens', async () => {
    mockViewport(true)
    localStorage.setItem(TOC_STORAGE_KEY, 'true')
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    const onstatechange = vi.fn()
    const view = render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000315',
      sidebarOpen: false,
      onopen: vi.fn(),
      onstatechange,
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    expect(
      await screen.findByRole('navigation', { name: 'Page headings' }),
    ).toBeInTheDocument()

    await view.rerender({ sidebarOpen: true })

    await waitFor(() =>
      expect(
        screen.queryByRole('navigation', { name: 'Page headings' }),
      ).not.toBeInTheDocument(),
    )
    expect(onstatechange).toHaveBeenLastCalledWith({
      open: false,
      available: true,
    })
    // Closing for the sidebar leaves the desktop preference alone.
    expect(localStorage.getItem(TOC_STORAGE_KEY)).toBe('true')
  })

  it('stays open on desktop while the sidebar is shown', async () => {
    mockViewport(false)
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    const view = render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000316',
      sidebarOpen: false,
      onopen: vi.fn(),
    })
    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const nav = await screen.findByRole('navigation', {
      name: 'Page headings',
    })

    await view.rerender({ sidebarOpen: true })

    expect(nav).toBeInTheDocument()
  })

  it('ignores the stored open preference on mobile', async () => {
    mockViewport(true)
    localStorage.setItem(TOC_STORAGE_KEY, 'true')
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000310',
      pageName: 'Feature tour',
      onopen: vi.fn(),
    })

    const tab = await screen.findByRole('button', { name: 'Open contents' })
    expect(
      screen.queryByRole('navigation', { name: 'Page headings' }),
    ).not.toBeInTheDocument()

    await userEvent.click(tab)
    expect(
      await screen.findByRole('navigation', { name: 'Page headings' }),
    ).toBeInTheDocument()
    // Opening on mobile must leave the desktop preference untouched.
    expect(localStorage.getItem(TOC_STORAGE_KEY)).toBe('true')
  })

  it('persists the open preference on desktop', async () => {
    mockViewport(false)
    buildPage([{ id: 'section-overview', html: '<h1>Overview</h1>' }])
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000311',
      pageName: 'Feature tour',
      onopen: vi.fn(),
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    expect(localStorage.getItem(TOC_STORAGE_KEY)).toBe('true')
  })
})
