import { afterEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'

/*
 * Requirements: the top bar lies over the top of the page's scroller across
 * the page column's full width, scrollbar included. The page scrolls under
 * the translucent, blurred bar, and its scrollbar shows only below the bar,
 * on a wide window and on a narrow one where the sidebar is a drawer
 * (FR-NAV-005). The fixture is the shell `App.svelte` renders, laid out by
 * `app.css`.
 */

function renderShell(): {
  topbar: HTMLElement
  main: HTMLElement
  content: HTMLElement
} {
  const shell = document.createElement('div')
  shell.className = 'app-shell'
  shell.innerHTML = `
    <aside class="sidebar"><p>Pages</p></aside>
    <header class="topbar"><div class="topbar-left">Workspace</div><div class="topbar-actions"><button type="button" class="icon-button">x</button></div></header>
    <main class="main"><div class="page-shell"><article class="page" style="height: 3000px">Page</article></div></main>`
  document.body.append(shell)
  const topbar = shell.querySelector<HTMLElement>('.topbar')
  const main = shell.querySelector<HTMLElement>('.main')
  const content = shell.querySelector<HTMLElement>('.page-shell')
  if (!topbar || !main || !content) throw new Error('shell missing')
  return { topbar, main, content }
}

afterEach(() => {
  document.querySelector('.app-shell')?.remove()
})

describe('app shell', () => {
  for (const [label, width] of [
    ['wide', 1280],
    ['narrow', 390],
  ] as const) {
    // FR-NAV-005
    it(`lays the top bar over the page scroller on a ${label} window`, async () => {
      await page.viewport(width, 800)
      const { topbar, main, content } = renderShell()
      const bar = topbar.getBoundingClientRect()
      const scroller = main.getBoundingClientRect()

      expect(bar.top).toBe(0)
      expect(bar.height).toBe(44)
      // The scroller runs from the top of the window, under the bar.
      expect(scroller.top).toBe(0)
      expect(scroller.bottom).toBeCloseTo(window.innerHeight, 0)
      expect(main.scrollHeight).toBeGreaterThan(main.clientHeight)
      // The bar spans the scroller's full width, its scrollbar included,
      // and lies on top of it there.
      expect(bar.left).toBeCloseTo(scroller.left, 0)
      expect(bar.right).toBeCloseTo(scroller.right, 0)
      const overScrollbar = document.elementFromPoint(scroller.right - 1, 20)
      expect(topbar.contains(overScrollbar)).toBe(true)
      const belowBar = document.elementFromPoint(scroller.right - 1, 300)
      expect(main.contains(belowBar)).toBe(true)
      expect(getComputedStyle(topbar).backdropFilter).toContain('blur')

      // The page starts below the bar and scrolls under it.
      expect(content.getBoundingClientRect().top).toBeCloseTo(bar.bottom, 0)
      main.scrollTop = 600
      expect(content.getBoundingClientRect().top).toBeLessThan(bar.top)
      expect(topbar.getBoundingClientRect().top).toBe(0)
    })
  }

  // FR-NAV-006
  it('lets a page drag through the top bar to the page under it', async () => {
    await page.viewport(1280, 800)
    const { topbar, main } = renderShell()
    const shell = topbar.parentElement
    if (!shell) throw new Error('shell missing')
    const x = main.getBoundingClientRect().left + 200

    expect(topbar.contains(document.elementFromPoint(x, 20))).toBe(true)
    shell.classList.add('page-dragging')
    expect(main.contains(document.elementFromPoint(x, 20))).toBe(true)
    shell.classList.remove('page-dragging')
    expect(topbar.contains(document.elementFromPoint(x, 20))).toBe(true)
  })

  // FR-NAV-005
  it('shows the signed-out screens in one column without the bar', async () => {
    await page.viewport(1280, 800)
    const { topbar, main } = renderShell()
    topbar.parentElement?.classList.add('auth-mode')
    const scroller = main.getBoundingClientRect()

    expect(getComputedStyle(topbar).display).toBe('none')
    expect(scroller.left).toBe(0)
    expect(scroller.top).toBe(0)
    expect(scroller.width).toBeCloseTo(window.innerWidth, 0)
    expect(getComputedStyle(main).paddingTop).toBe('0px')
  })

  // FR-NAV-005
  it('contains position:absolute descendants inside tall scrolled content without growing window scroll', async () => {
    await page.viewport(1280, 800)
    const { main, content } = renderShell()
    const srLive = document.createElement('p')
    srLive.className = 'visually-hidden'
    srLive.textContent = '1 new line'
    const tail = document.createElement('div')
    tail.style.display = 'flex'
    tail.style.flexDirection = 'column'
    tail.append(srLive)
    content.append(tail)

    expect(main.scrollHeight).toBeGreaterThan(main.clientHeight)
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(window.innerHeight)
  })

  // FR-SECTION-150
  it('pushes both topbar and main inward by 260px when TOC opens on desktop, keeping full width on mobile', async () => {
    await page.viewport(1280, 800)
    const { topbar, main } = renderShell()
    const shell = topbar.parentElement
    if (!shell) throw new Error('shell missing')

    const closedTopbarRight = topbar.getBoundingClientRect().right
    const closedMainRight = main.getBoundingClientRect().right
    expect(closedTopbarRight).toBeCloseTo(1280, 0)
    expect(closedMainRight).toBeCloseTo(1280, 0)

    shell.classList.add('toc-open')
    await vi.waitFor(() => {
      expect(topbar.getBoundingClientRect().right).toBeCloseTo(1280 - 260, 0)
      expect(main.getBoundingClientRect().right).toBeCloseTo(1280 - 260, 0)
    })

    await page.viewport(390, 800)
    await vi.waitFor(() => {
      expect(topbar.getBoundingClientRect().right).toBeCloseTo(390, 0)
      expect(main.getBoundingClientRect().right).toBeCloseTo(390, 0)
    })
  })
})
