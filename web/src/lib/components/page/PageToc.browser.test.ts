import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page as browserPage, userEvent } from 'vitest/browser'
import PageToc from './PageToc.svelte'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: the contents panel lists the headings the page editor
 * renders, not a fixture of them (FR-SECTION-013). A heading block and the
 * headings inside a text block are listed in page order, an entry names its
 * heading by its block and place in it (FR-SECTION-099), and the entry before
 * the caret is marked (FR-SECTION-101). While collapsed, no floating edge tab
 * is rendered (FR-SECTION-147, FR-SECTION-148), and on desktop the open panel
 * clears overlay scrollbars and layers below menus.
 */

function sectionId(value: string): PageSectionEntry['id'] {
  return trySectionId(value) as PageSectionEntry['id']
}

const headingBlock: PageSectionEntry = {
  id: sectionId('0190a000-0000-7000-8000-000000000401'),
  type: 'heading',
  level: 1,
  value: 'Plan',
}
const textBlock: PageSectionEntry = {
  id: sectionId('0190a000-0000-7000-8000-000000000402'),
  type: 'text',
  value: '<h2>Goals</h2><p>Goals body</p><h3>Risks</h3><p>Risks body</p>',
}
const plainBlock: PageSectionEntry = {
  id: sectionId('0190a000-0000-7000-8000-000000000403'),
  type: 'text',
  value: '<p>No headings here</p>',
}

/** The page column as the app lays it out: `.main` scrolls `.page`. */
async function renderPage(): Promise<HTMLElement> {
  const main = document.createElement('div')
  main.className = 'main'
  // `app.css` makes `.main` the scroller; give it a height to scroll in.
  main.style.cssText = 'height: 480px'
  const page = document.createElement('article')
  page.className = 'page'
  main.append(page)
  document.body.append(main)
  render(
    PageSectionsHarness,
    {
      sections: [headingBlock, textBlock, plainBlock],
      newSectionAfterKey: null,
    },
    { baseElement: page },
  )
  await waitFor(() =>
    expect(page.querySelector('[data-flow-editor] h3')).toHaveTextContent(
      'Risks',
    ),
  )
  return page
}

function mountTopbarToggle(): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('aria-controls', 'page-toc-panel')
  button.setAttribute('aria-label', 'Open contents')
  document.body.append(button)
  return button
}

async function openContents(): Promise<HTMLElement> {
  await waitFor(async () => {
    await userEvent.keyboard('{Control>}]{/Control}')
    expect(
      screen.getByRole('navigation', { name: 'Page headings' }),
    ).toBeInTheDocument()
  })
  return screen.getByRole('navigation', { name: 'Page headings' })
}

function entries(nav: HTMLElement): HTMLButtonElement[] {
  return [...nav.querySelectorAll<HTMLButtonElement>('button')]
}

// A desktop width: the panel sits beside the page text instead of over it.
beforeEach(async () => {
  await browserPage.viewport(1280, 800)
})

afterEach(() => {
  document.querySelector('.main')?.remove()
  for (const node of document.querySelectorAll(
    'button[aria-controls="page-toc-panel"], .context-menu',
  )) {
    node.remove()
  }
  localStorage.clear()
})

describe('PageToc on the page editor', () => {
  // FR-SECTION-013, FR-SECTION-099
  it('lists the editor headings and finds each again by its focus key', async () => {
    await renderPage()
    const onopen = vi.fn()
    render(PageToc, { pageId: '0190a000-0000-7000-8000-000000000400', onopen })

    const nav = await openContents()
    await waitFor(() =>
      expect(entries(nav).map((entry) => entry.textContent?.trim())).toEqual([
        'Plan',
        'Goals',
        'Risks',
      ]),
    )
    const [plan, goals, risks] = entries(nav)
    if (!plan || !goals || !risks) throw new Error('entries missing')
    expect(plan).toHaveClass('level-1')
    expect(goals).toHaveClass('level-2')
    expect(risks).toHaveClass('level-3')

    await userEvent.click(risks)
    expect(onopen).toHaveBeenCalledTimes(1)
    const [openedBlockId, openedHeading] = onopen.mock.calls[0] ?? []
    expect(openedBlockId).toBe(textBlock.id)
    expect(openedHeading?.tagName).toBe('H3')
    expect(openedHeading).toHaveTextContent('Risks')
  })

  // FR-SECTION-106
  it('opens on the caret section with Ctrl+] and returns focus and caret when closed without jumping', async () => {
    const page = await renderPage()
    const onopen = vi.fn()
    const onstatechange = vi.fn()
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000430',
      onopen,
      onstatechange,
    })
    await waitFor(() =>
      expect(onstatechange).toHaveBeenCalledWith({
        open: false,
        available: true,
      }),
    )
    const risksBody = [
      ...page.querySelectorAll<HTMLElement>('[data-flow-editor] p'),
    ].find((paragraph) => paragraph.textContent === 'Risks body')
    if (!risksBody) throw new Error('risks body missing')
    await userEvent.click(risksBody)
    // A scroll that keeps the caret in view hands the mark to the reading
    // line; the shortcut still opens on the caret's section.
    const main = page.parentElement
    if (!main) throw new Error('main missing')
    page.style.minHeight = '1600px'
    main.scrollTop = 8
    await waitFor(() => expect(main.scrollTop).toBe(8))
    await new Promise((resolve) => requestAnimationFrame(resolve))

    await userEvent.keyboard('{Control>}]{/Control}')
    const risks = await screen.findByRole('button', { name: 'Risks' })
    await waitFor(() => expect(document.activeElement).toBe(risks))

    await userEvent.keyboard('{Control>}]{/Control}')
    await waitFor(() =>
      expect(
        screen.queryByRole('navigation', { name: 'Page headings' }),
      ).not.toBeInTheDocument(),
    )
    const editor = page.querySelector('[data-flow-editor]')
    expect(document.activeElement).toBe(editor)
    expect(risksBody.contains(document.getSelection()?.focusNode ?? null)).toBe(
      true,
    )
  })

  // FR-SECTION-106, FR-SECTION-107, FR-SECTION-148
  it('returns focus to the topbar toggle instead of teleporting after jumping via Enter', async () => {
    const page = await renderPage()
    const toggle = mountTopbarToggle()
    const onopen = vi.fn()
    const onstatechange = vi.fn()
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000431',
      onopen,
      onstatechange,
    })
    await waitFor(() =>
      expect(onstatechange).toHaveBeenCalledWith({
        open: false,
        available: true,
      }),
    )
    const risksBody = [
      ...page.querySelectorAll<HTMLElement>('[data-flow-editor] p'),
    ].find((paragraph) => paragraph.textContent === 'Risks body')
    if (!risksBody) throw new Error('risks body missing')
    await userEvent.click(risksBody)

    await userEvent.keyboard('{Control>}]{/Control}')
    const risks = await screen.findByRole('button', { name: 'Risks' })
    await waitFor(() => expect(document.activeElement).toBe(risks))

    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Goals' }),
    )
    await userEvent.keyboard('{Enter}')
    expect(onopen).toHaveBeenLastCalledWith(
      textBlock.id,
      expect.any(HTMLElement),
    )

    await userEvent.keyboard('{Control>}]{/Control}')
    await waitFor(() =>
      expect(
        screen.queryByRole('navigation', { name: 'Page headings' }),
      ).not.toBeInTheDocument(),
    )
    expect(document.activeElement).toBe(toggle)
    expect(document.activeElement).not.toBe(
      page.querySelector('[data-flow-editor]'),
    )
  })

  // FR-SECTION-105
  it('covers the scrollbar and holds the page still while open on a phone', async () => {
    await browserPage.viewport(390, 700)
    const page = await renderPage()
    const main = page.parentElement
    if (!main) throw new Error('main missing')
    // Tall enough to scroll, so the page has a scrollbar.
    page.style.minHeight = '2000px'
    // The page view renders the contents inside the page's scroller.
    render(
      PageToc,
      { pageId: '0190a000-0000-7000-8000-000000000420', onopen: vi.fn() },
      { baseElement: main },
    )
    await waitFor(() => expect(main.scrollHeight).toBeGreaterThan(main.clientHeight))
    expect(getComputedStyle(main).overflowY).toBe('auto')

    await openContents()
    const drawer = document.querySelector<HTMLElement>('.page-toc')
    if (!drawer) throw new Error('drawer missing')

    await waitFor(() =>
      expect(drawer.getBoundingClientRect().right).toBeCloseTo(
        window.innerWidth,
        0,
      ),
    )
    expect(getComputedStyle(main).overflowY).toBe('hidden')

    screen.getByRole('button', { name: 'Close contents' }).click()
    await waitFor(() => expect(getComputedStyle(main).overflowY).toBe('auto'))
  })

  // FR-SECTION-013, FR-SECTION-101
  it('follows heading edits and the caret in the page editor', async () => {
    const page = await renderPage()
    render(PageToc, {
      pageId: '0190a000-0000-7000-8000-000000000410',
      onopen: vi.fn(),
    })
    const nav = await openContents()

    const goals = page.querySelector<HTMLElement>('[data-flow-editor] h2')
    if (!goals) throw new Error('goals heading missing')
    await userEvent.click(goals)
    await userEvent.keyboard('{End} and scope')

    await waitFor(() =>
      expect(entries(nav).map((entry) => entry.textContent?.trim())).toEqual([
        'Plan',
        'Goals and scope',
        'Risks',
      ]),
    )
    // The caret is in the renamed heading, and typing keeps the mark there.
    expect(entries(nav)[1]).toHaveAttribute('aria-current', 'location')

    const risksBody = [
      ...page.querySelectorAll<HTMLElement>('[data-flow-editor] p'),
    ].find((paragraph) => paragraph.textContent === 'Risks body')
    if (!risksBody) throw new Error('risks body missing')
    await userEvent.click(risksBody)
    await waitFor(() =>
      expect(entries(nav)[2]).toHaveAttribute('aria-current', 'location'),
    )
    expect(entries(nav)[1]).not.toHaveAttribute('aria-current')
  })

  // FR-SECTION-147, FR-SECTION-148
  it('renders no collapsed floating rail, leaves desktop overlay scrollbars unobstructed, and layers below menus', async () => {
    const page = await renderPage()
    const main = page.parentElement
    if (!main) throw new Error('main missing')
    page.style.minHeight = '2000px'
    // Simulate an overlay-scrollbar scroller (`offsetWidth === clientWidth`
    // while vertically overflowing, as on Firefox GTK / macOS).
    Object.defineProperty(main, 'offsetWidth', {
      configurable: true,
      get: () => main.clientWidth,
    })

    const onstatechange = vi.fn()
    render(
      PageToc,
      {
        pageId: '0190a000-0000-7000-8000-000000000440',
        onopen: vi.fn(),
        onstatechange,
      },
      { baseElement: main },
    )
    await waitFor(() =>
      expect(onstatechange).toHaveBeenCalledWith({
        open: false,
        available: true,
      }),
    )

    // While collapsed, no floating tab or edge container exists.
    expect(document.querySelector('.page-toc')).toBeNull()
    expect(document.querySelector('.page-toc-tab')).toBeNull()

    await openContents()
    const toc = document.querySelector<HTMLElement>('.page-toc')
    const panel = document.querySelector<HTMLElement>('.page-toc-panel')
    if (!toc || !panel) throw new Error('page-toc panel missing')

    await waitFor(() => {
      expect(toc.style.getPropertyValue('--toc-scrollbar')).toBe('14px')
      expect(toc).toHaveClass('overlay-scrollbar')
      expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(
        window.innerWidth - 14 + 1,
      )
    })

    // Right-edge overlay scrollbar strip remains uncovered while open.
    const scrollbarX = window.innerWidth - 5
    expect(toc.contains(document.elementFromPoint(scrollbarX, 80))).toBe(false)
    expect(toc.contains(document.elementFromPoint(scrollbarX, 300))).toBe(false)

    // Desktop TOC panel stacks below context menus (--z-toc < --z-menu).
    const menu = document.createElement('div')
    menu.className = 'context-menu'
    document.body.append(menu)
    const tocZ = Number.parseInt(getComputedStyle(toc).zIndex, 10)
    const menuZ = Number.parseInt(getComputedStyle(menu).zIndex, 10)
    expect(tocZ).toBeLessThan(menuZ)
  })

  // FR-SECTION-150: floating-pane glass themes render the desktop TOC as a card matching the sidebar.
  it('renders the desktop TOC as a floating glass card matching the sidebar under floating-pane tokens', async () => {
    await browserPage.viewport(1280, 800)
    const shell = document.createElement('div')
    shell.className = 'app-shell toc-open'
    shell.style.setProperty('--shell-padding', '12px')
    shell.style.setProperty('--shell-gap', '12px')
    shell.style.setProperty('--shell-pane-radius', '20px')
    shell.style.setProperty('--sidebar-radius', '20px')
    shell.style.setProperty('--sidebar-border', 'rgba(255, 255, 255, 0.13)')
    shell.style.setProperty('--sidebar-shadow', '0 14px 36px rgba(0, 0, 0, 0.42)')
    shell.innerHTML = `
      <aside class="sidebar"><p>Pages</p></aside>
      <div class="main-backdrop" aria-hidden="true"></div>
      <header class="topbar"><div class="topbar-left">Workspace</div></header>
      <main class="main"><article class="page"><h1 id="h1">Intro</h1><h2 id="h2">Details</h2></article></main>`
    document.body.append(shell)

    const sidebar = shell.querySelector<HTMLElement>('.sidebar')
    const main = shell.querySelector<HTMLElement>('.main')
    const article = shell.querySelector<HTMLElement>('article.page')
    if (!sidebar || !main || !article) throw new Error('shell elements missing')

    render(
      PageSectionsHarness,
      {
        sections: [headingBlock, textBlock, plainBlock],
        newSectionAfterKey: null,
      },
      { baseElement: article },
    )
    await waitFor(() =>
      expect(article.querySelector('[data-flow-editor] h3')).toHaveTextContent(
        'Risks',
      ),
    )

    const onstatechange = vi.fn()
    const { unmount } = render(
      PageToc,
      {
        pageId: '0190a000-0000-7000-8000-000000000499',
        onopen: vi.fn(),
        onstatechange,
      },
      { baseElement: main },
    )

    try {
      await waitFor(() =>
        expect(onstatechange).toHaveBeenCalledWith({
          open: false,
          available: true,
        }),
      )
      await openContents()

      const toc = shell.querySelector<HTMLElement>('.page-toc')
      const panel = shell.querySelector<HTMLElement>('.page-toc-panel')
      if (!toc || !panel) throw new Error('missing TOC card')

      await waitFor(() => {
        const sidebarRect = sidebar.getBoundingClientRect()
        const mainRect = main.getBoundingClientRect()
        const panelRect = panel.getBoundingClientRect()
        expect(panelRect.top).toBeCloseTo(sidebarRect.top, 0)
        expect(panelRect.bottom).toBeCloseTo(sidebarRect.bottom, 0)
        expect(panelRect.right).toBeCloseTo(window.innerWidth - 12, 0)
        expect(panelRect.left - mainRect.right).toBeCloseTo(12, 0)
        expect(getComputedStyle(panel).borderRadius).toBe('20px')
        expect(getComputedStyle(panel).boxShadow).not.toBe('none')
      })
    } finally {
      unmount()
      shell.remove()
    }
  })
})
