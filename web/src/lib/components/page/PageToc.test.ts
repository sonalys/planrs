import { render, screen, waitFor, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import PageToc from '@/lib/components/page/PageToc.svelte'

/*
 * Requirements: a Contents tab on the top-right lists the page's heading
 * sections. It is docked below the topbar, stays visible while scrolling, and
 * scrolls internally. Opening it pulls the vertical tab left and reveals a
 * full-height panel instead of leaving the tab at the viewport edge. On
 * desktop the panel shrinks the page column; below the sidebar breakpoint it
 * is an overlay with a backdrop and closes after choosing an entry. The
 * open/closed preference is shared across documents. ToC entries update the
 * URL with a section focus, and arriving from a section or ToC link briefly
 * highlights the targeted block.
 */

const TOC_STORAGE_KEY = 'planrs:offline:tocOpen'

interface HeadingSpec {
  text: string
  level: number
  section: string
}

function buildPage(headings: HeadingSpec[]): void {
  const main = document.createElement('div')
  main.className = 'main'
  const page = document.createElement('div')
  page.className = 'page'
  for (const heading of headings) {
    const block = document.createElement('div')
    block.className = 'page-block heading-block'
    block.dataset.pageSection = heading.section
    const input = document.createElement('input')
    input.className = 'heading-input'
    input.value = heading.text
    input.dataset.headingLevel = String(heading.level)
    block.appendChild(input)
    page.appendChild(block)
  }
  document.body.append(main, page)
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
  it('lists the document headings with their levels and focus keys', async () => {
    buildPage([
      { text: '  Overview  ', level: 1, section: 'section-intro' },
      { text: 'Details', level: 2, section: 'section-details' },
      { text: '   ', level: 2, section: 'section-empty' },
      { text: 'Appendix', level: 3, section: 'section-appendix' },
    ])
    // A heading outside the rendered page must never appear in the ToC.
    const stray = document.createElement('div')
    stray.innerHTML =
      '<div class="heading-input" data-heading-level="1">Stray</div>'
    document.body.appendChild(stray)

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
    expect(within(nav).queryByText('Stray')).not.toBeInTheDocument()
    await waitFor(() =>
      expect(onstatechange).toHaveBeenCalledWith({
        open: true,
        available: true,
      }),
    )

    const headingInput = document.querySelectorAll<HTMLInputElement>(
      '.page .heading-input',
    )[1]
    if (!headingInput) throw new Error('second heading input missing')
    const headingFocus = vi.spyOn(headingInput, 'focus')

    await userEvent.click(items[1])
    expect(onopen).toHaveBeenCalledWith('section-details')
    // Jumping from the contents must not put the heading into edit focus.
    expect(headingFocus).not.toHaveBeenCalled()
  })

  it('lists read-only headings rendered as text', async () => {
    const main = document.createElement('div')
    main.className = 'main'
    const page = document.createElement('div')
    page.className = 'page'
    const block = document.createElement('div')
    block.className = 'page-block heading-block'
    block.dataset.pageSection = 'section-readonly'
    const heading = document.createElement('div')
    heading.className = 'heading-input read-only'
    heading.dataset.headingLevel = '2'
    heading.textContent = 'Read only heading'
    block.appendChild(heading)
    page.appendChild(block)
    document.body.append(main, page)

    const onopen = vi.fn()
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000304',
      onopen,
    })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Open contents' }),
    )
    const item = await screen.findByRole('button', {
      name: 'Read only heading',
    })
    await userEvent.click(item)
    expect(onopen).toHaveBeenCalledWith('section-readonly')
  })

  it('rescans when a heading is renamed', async () => {
    buildPage([{ text: 'Old heading', level: 2, section: 'section-rename' }])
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

    const input = document.querySelector<HTMLInputElement>(
      '.page .heading-input',
    )
    if (!input) throw new Error('heading input missing')
    input.value = 'New heading'
    input.dispatchEvent(new Event('input', { bubbles: true }))

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'New heading' }),
      ).toBeInTheDocument()
    })
    expect(
      screen.queryByRole('button', { name: 'Old heading' }),
    ).not.toBeInTheDocument()
  })

  it('docks to the scrollbar and pulls the tab with the panel', async () => {
    buildPage([{ text: 'Overview', level: 1, section: 'section-overview' }])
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

  it('stays hidden when the document has no headings', async () => {
    buildPage([{ text: '   ', level: 2, section: 'section-empty' }])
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
    buildPage([{ text: 'Overview', level: 1, section: 'section-overview' }])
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
    buildPage([{ text: 'Overview', level: 1, section: 'section-overview' }])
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
    buildPage([{ text: 'Overview', level: 1, section: 'section-overview' }])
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

  it('keeps the panel open when Escape comes from outside the contents', async () => {
    buildPage([{ text: 'Overview', level: 1, section: 'section-overview' }])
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

  it('ignores the stored open preference on mobile', async () => {
    mockViewport(true)
    localStorage.setItem(TOC_STORAGE_KEY, 'true')
    buildPage([{ text: 'Overview', level: 1, section: 'section-overview' }])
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
    buildPage([{ text: 'Overview', level: 1, section: 'section-overview' }])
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
