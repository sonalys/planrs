import { render } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { clearThemePreview, setThemePreview } from '@/lib/app/core/theme.svelte'
import MainScrollbarProxy from '@/lib/components/navigation/MainScrollbarProxy.svelte'
import Topbar from '@/lib/components/navigation/Topbar.svelte'
import type { ThemeManifest } from '@/lib/models/theme/schema'
import { bindMainScrollbarProxy } from './mainScrollbarSync'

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
  clearThemePreview()
  document.querySelector('.app-shell')?.remove()
})

describe('app shell', () => {
  for (const [label, width] of [
    ['wide', 1280],
    ['narrow', 390],
  ] as const) {
    it(`lays the top bar over the page scroller on a ${label} window`, async () => {
      await page.viewport(width, 800)
      const { topbar, main, content } = renderShell()
      const bar = topbar.getBoundingClientRect()
      const scroller = main.getBoundingClientRect()

      expect(bar.top).toBe(0)
      expect(bar.height).toBe(44)
      expect(scroller.top).toBe(0)
      expect(scroller.bottom).toBeCloseTo(window.innerHeight, 0)
      expect(main.scrollHeight).toBeGreaterThan(main.clientHeight)
      expect(bar.left).toBeCloseTo(scroller.left, 0)
      expect(bar.right).toBeCloseTo(scroller.right, 0)
      const overScrollbar = document.elementFromPoint(scroller.right - 1, 20)
      expect(topbar.contains(overScrollbar)).toBe(true)
      const belowBar = document.elementFromPoint(scroller.right - 1, 300)
      expect(main.contains(belowBar)).toBe(true)
      expect(getComputedStyle(topbar).backdropFilter).toContain('blur')
      expect(content.getBoundingClientRect().top).toBeCloseTo(bar.bottom, 0)
      main.scrollTop = 600
      expect(content.getBoundingClientRect().top).toBeLessThan(bar.top)
      expect(topbar.getBoundingClientRect().top).toBe(0)
    })
  }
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
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(
      window.innerHeight,
    )
  })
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
  it('renders a synced native scrollbar strictly below the topbar while content scrolls behind it', async () => {
    await page.viewport(1280, 800)
    const shell = document.createElement('div')
    shell.className = 'app-shell'
    shell.innerHTML = `
      <aside class="sidebar"><p>Pages</p></aside>
      <div class="main-backdrop" aria-hidden="true"></div>
      <header class="topbar"><div class="topbar-left">Workspace</div><div class="topbar-actions"><button type="button" class="icon-button">x</button></div></header>
      <main class="main"><div class="page-shell"><article class="page" style="height: 3000px">Page</article></div></main>
      <div class="main-scrollbar-proxy inactive" aria-hidden="true" tabindex="-1"><div class="main-scrollbar-proxy-spacer"></div></div>`
    document.body.append(shell)

    const backdrop = shell.querySelector<HTMLElement>('.main-backdrop')
    const topbar = shell.querySelector<HTMLElement>('.topbar')
    const main = shell.querySelector<HTMLElement>('.main')
    const content = shell.querySelector<HTMLElement>('.page-shell')
    const article = shell.querySelector<HTMLElement>('.page')
    const proxy = shell.querySelector<HTMLElement>('.main-scrollbar-proxy')
    const spacer = shell.querySelector<HTMLElement>(
      '.main-scrollbar-proxy-spacer',
    )
    if (
      !backdrop ||
      !topbar ||
      !main ||
      !content ||
      !article ||
      !proxy ||
      !spacer
    ) {
      throw new Error('shell elements missing')
    }

    const handle = bindMainScrollbarProxy(main, proxy, spacer)
    try {
      const barRect = topbar.getBoundingClientRect()
      const proxyRect = proxy.getBoundingClientRect()
      expect(proxy.classList.contains('inactive')).toBe(false)
      expect(proxyRect.top).toBeCloseTo(barRect.bottom, 0)
      expect(proxyRect.right).toBeCloseTo(barRect.right, 0)
      expect(getComputedStyle(main).scrollbarWidth).toBe('none')
      expect(proxy.getAttribute('aria-hidden')).toBe('true')
      expect(proxy.getAttribute('tabindex')).toBe('-1')
      const mainMax = main.scrollHeight - main.clientHeight
      const proxyMax = proxy.scrollHeight - proxy.clientHeight
      expect(proxyMax).toBeCloseTo(mainMax, 0)

      main.scrollTop = 600
      await vi.waitFor(() => {
        expect(proxy.scrollTop).toBeCloseTo(600, 0)
      })
      expect(content.getBoundingClientRect().top).toBeLessThan(barRect.top)

      proxy.scrollTop = 1400
      await vi.waitFor(() => {
        expect(main.scrollTop).toBeCloseTo(1400, 0)
      })
      shell.classList.add('toc-open')
      await vi.waitFor(() => {
        expect(proxy.getBoundingClientRect().right).toBeCloseTo(1280 - 260, 0)
      })
      shell.classList.remove('toc-open')
      const glass: ThemeManifest = {
        schema: 'planrs:theme@1',
        id: 'planrs-test.proxy-glass',
        name: 'Proxy Glass',
        version: '1.0.0',
        schemes: 'dark',
        variants: {
          dark: {
            tokens: {
              '--shell-padding': '12px',
              '--shell-gap': '12px',
              '--shell-pane-radius': '20px',
              '--topbar-margin': '0px',
              '--topbar-radius': '0px',
              '--scrollbar-thumb': 'rgba(241, 245, 251, 0.48)',
              '--scrollbar-track': 'transparent',
            },
          },
        },
      }
      setThemePreview(glass, {}, 'dark')
      await vi.waitFor(() => {
        const glassBar = topbar.getBoundingClientRect()
        const glassBackdrop = backdrop.getBoundingClientRect()
        const glassProxy = proxy.getBoundingClientRect()
        expect(glassProxy.top).toBeCloseTo(glassBar.bottom, 0)
        expect(glassProxy.right).toBeCloseTo(glassBar.right, 0)
        expect(glassProxy.bottom).toBeCloseTo(glassBackdrop.bottom - 11, 0)
        expect(getComputedStyle(proxy).scrollbarWidth).toBe('thin')
        expect(getComputedStyle(main).scrollbarWidth).toBe('none')
      })
      shell.classList.add('page-dragging')
      expect(getComputedStyle(proxy).pointerEvents).toBe('none')
      shell.classList.remove('page-dragging')
      article.style.height = '200px'
      await vi.waitFor(() => {
        expect(proxy.classList.contains('inactive')).toBe(true)
        expect(getComputedStyle(proxy).visibility).toBe('hidden')
      })
      article.style.height = '3000px'
      shell.classList.add('auth-mode')
      expect(getComputedStyle(proxy).display).toBe('none')
      expect(getComputedStyle(main).scrollbarWidth).not.toBe('none')
      shell.classList.remove('auth-mode')
      const hitProxyRect = proxy.getBoundingClientRect()
      const floatingPopover = document.createElement('div')
      floatingPopover.style.cssText = `position: fixed; right: 8px; top: ${Math.round(hitProxyRect.top + 16)}px; width: 120px; height: 80px; z-index: var(--z-sticky);`
      main.append(floatingPopover)
      const hit = document.elementFromPoint(
        Math.round(hitProxyRect.left + hitProxyRect.width / 2),
        Math.round(hitProxyRect.top + 32),
      )
      expect(hit).toBe(floatingPopover)
      floatingPopover.remove()
      await page.viewport(390, 800)
      await vi.waitFor(() => {
        const mobileBar = topbar.getBoundingClientRect()
        const mobileProxy = proxy.getBoundingClientRect()
        expect(getComputedStyle(proxy).display).not.toBe('none')
        expect(getComputedStyle(proxy).pointerEvents).not.toBe('none')
        expect(getComputedStyle(main).scrollbarWidth).toBe('none')
        expect(proxy.classList.contains('inactive')).toBe(false)
        expect(mobileProxy.top).toBeCloseTo(mobileBar.bottom, 0)
        expect(mobileProxy.right).toBeCloseTo(mobileBar.right, 0)
      })
      main.scrollTop = 500
      await vi.waitFor(() => {
        expect(proxy.scrollTop).toBeCloseTo(500, 0)
      })
    } finally {
      handle.destroy()
    }
  })
  it('supports touch and click scrubbing on the mobile scrollbar below the topbar', async () => {
    await page.viewport(390, 800)
    const shell = document.createElement('div')
    shell.className = 'app-shell'
    shell.innerHTML = `
      <aside class="sidebar"><p>Pages</p></aside>
      <header class="topbar"><div class="topbar-left">Workspace</div><div class="topbar-actions"><button type="button" class="icon-button">x</button></div></header>
      <main class="main"><div class="page-shell"><article class="page" style="height: 3000px">Page</article></div></main>`
    document.body.append(shell)
    const topbar = shell.querySelector<HTMLElement>('.topbar')
    const main = shell.querySelector<HTMLElement>('.main')
    if (!topbar || !main) throw new Error('shell elements missing')

    const mounted = render(MainScrollbarProxy, {
      target: shell,
      props: { target: main },
    })
    try {
      const proxy = shell.querySelector<HTMLElement>('.main-scrollbar-proxy')
      const track = shell.querySelector<HTMLElement>(
        '.main-scrollbar-touch-track',
      )
      const thumb = shell.querySelector<HTMLElement>(
        '.main-scrollbar-touch-thumb',
      )
      if (!proxy || !track || !thumb) throw new Error('scrollbar proxy missing')

      await vi.waitFor(() => {
        expect(proxy.classList.contains('inactive')).toBe(false)
        expect(getComputedStyle(track).display).toBe('block')
        expect(getComputedStyle(proxy).pointerEvents).toBe('auto')
        expect(getComputedStyle(track).touchAction).toBe('none')
        expect(getComputedStyle(main).scrollbarWidth).toBe('none')
        expect(thumb.getBoundingClientRect().height).toBeGreaterThanOrEqual(40)
      })

      const barRect = topbar.getBoundingClientRect()
      const proxyRect = proxy.getBoundingClientRect()
      expect(proxyRect.top).toBeCloseTo(barRect.bottom, 0)
      expect(proxyRect.right).toBeCloseTo(barRect.right, 0)

      const trackRect = track.getBoundingClientRect()
      const thumbRect = thumb.getBoundingClientRect()
      const grabX = trackRect.left + trackRect.width / 2
      const grabY = thumbRect.top + thumbRect.height / 2

      track.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'touch',
          clientX: grabX,
          clientY: grabY,
        }),
      )
      expect(proxy.classList.contains('is-dragging')).toBe(true)
      expect(main.scrollTop).toBeCloseTo(0, 0)

      track.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'touch',
          clientX: grabX,
          clientY: grabY + 220,
        }),
      )
      const afterDragTop = main.scrollTop
      expect(afterDragTop).toBeGreaterThan(400)
      expect(thumb.getBoundingClientRect().top).toBeGreaterThan(
        thumbRect.top + 180,
      )

      track.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'touch',
          clientX: grabX,
          clientY: grabY + 220,
        }),
      )
      expect(proxy.classList.contains('is-dragging')).toBe(false)

      const bottomY = trackRect.bottom - 20
      track.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 2,
          pointerType: 'mouse',
          button: 0,
          clientX: grabX,
          clientY: bottomY,
        }),
      )
      expect(main.scrollTop).toBeGreaterThan(afterDragTop + 400)
      track.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          pointerId: 2,
          pointerType: 'mouse',
          button: 0,
          clientX: grabX,
          clientY: bottomY,
        }),
      )
    } finally {
      mounted.unmount()
    }
  })
  it('renders mobile topbar sidebar and search buttons borderless and aligned with page content', async () => {
    await page.viewport(390, 844)
    const shell = document.createElement('div')
    shell.className = 'app-shell'
    document.body.append(shell)
    const tocSnippet = createRawSnippet(() => ({
      render: () =>
        '<button type="button" class="icon-button borderless toc-toggle" aria-label="Open contents"><svg viewBox="0 0 24 24" width="15" height="15"><path d="M8 6h13M8 12h13M8 18h13"/></svg></button>',
    }))
    const mounted = render(Topbar, {
      target: shell,
      props: {
        mobileSidebarOpen: false,
        breadcrumbItems: [
          { id: 'ws', label: 'Workspace' },
          { id: 'p1', label: 'Welcome to planrs' },
        ],
        onmobiletoggle: () => {},
        onopenbreadcrumbpage: () => {},
        onopensearch: () => {},
        actions: tocSnippet,
      },
    })
    const main = document.createElement('main')
    main.className = 'main'
    main.innerHTML =
      '<div class="page-shell"><article class="page"><h2>Heading</h2></article></div>'
    shell.append(main)
    try {
      const topbar = shell.querySelector<HTMLElement>('.topbar')
      const menu = shell.querySelector<HTMLElement>('.mobile-sidebar-toggle')
      const menuSvg = menu?.querySelector('svg')
      const search = shell.querySelector<HTMLElement>('.topbar-search-trigger')
      const searchLabel = shell.querySelector<HTMLElement>(
        '.topbar-search-label',
      )
      const toc = shell.querySelector<HTMLElement>('.toc-toggle')
      const heading = shell.querySelector<HTMLElement>('article.page h2')
      if (
        !topbar ||
        !menu ||
        !menuSvg ||
        !search ||
        !searchLabel ||
        !toc ||
        !heading
      ) {
        throw new Error('topbar elements missing')
      }

      const menuStyle = getComputedStyle(menu)
      const searchStyle = getComputedStyle(search)
      expect(menuStyle.borderTopWidth).toBe('0px')
      expect(menuStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)')
      expect(menuStyle.getPropertyValue('-webkit-tap-highlight-color')).toBe(
        'rgba(0, 0, 0, 0)',
      )
      expect(searchStyle.borderTopWidth).toBe('0px')
      expect(searchStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)')
      expect(getComputedStyle(searchLabel).display).toBe('none')

      const barRect = topbar.getBoundingClientRect()
      const menuRect = menu.getBoundingClientRect()
      const menuSvgRect = menuSvg.getBoundingClientRect()
      const searchRect = search.getBoundingClientRect()
      const tocRect = toc.getBoundingClientRect()
      const headingRect = heading.getBoundingClientRect()

      expect(menuRect.width).toBeCloseTo(tocRect.width, 0)
      expect(menuRect.height).toBeCloseTo(tocRect.height, 0)
      expect(searchRect.width).toBeCloseTo(tocRect.width, 0)
      expect(searchRect.height).toBeCloseTo(tocRect.height, 0)

      const menuCenterY = (menuRect.top + menuRect.bottom) / 2
      const searchCenterY = (searchRect.top + searchRect.bottom) / 2
      const tocCenterY = (tocRect.top + tocRect.bottom) / 2
      expect(menuCenterY).toBeCloseTo(tocCenterY, 0)
      expect(searchCenterY).toBeCloseTo(tocCenterY, 0)

      expect(menuRect.left - barRect.left).toBeCloseTo(
        barRect.right - tocRect.right,
        0,
      )
      expect(Math.abs(menuSvgRect.left - headingRect.left)).toBeLessThanOrEqual(
        2.5,
      )

      await page.viewport(1280, 800)
      await vi.waitFor(() => {
        expect(getComputedStyle(menu).display).toBe('none')
        expect(getComputedStyle(search).borderTopWidth).toBe('1px')
        expect(getComputedStyle(searchLabel).display).not.toBe('none')
      })
      const withTocRightGap =
        topbar.getBoundingClientRect().right -
        search.getBoundingClientRect().right
      await mounted.rerender({
        mobileSidebarOpen: false,
        breadcrumbItems: [
          { id: 'ws', label: 'Workspace' },
          { id: 'p1', label: 'Welcome to planrs' },
        ],
        onmobiletoggle: () => {},
        onopenbreadcrumbpage: () => {},
        onopensearch: () => {},
        actions: undefined,
      })
      await vi.waitFor(() => {
        expect(shell.querySelector('.toc-toggle')).toBeNull()
      })
      const withoutTocRightGap =
        topbar.getBoundingClientRect().right -
        search.getBoundingClientRect().right
      expect(withoutTocRightGap).toBeLessThan(withTocRightGap - 20)
      expect(withoutTocRightGap).toBeCloseTo(
        Number.parseFloat(getComputedStyle(topbar).paddingRight) +
          Number.parseFloat(getComputedStyle(topbar).borderRightWidth),
        0,
      )
    } finally {
      mounted.unmount()
    }
  })

  it('keeps the workspace loading splash free of vertical scrollbars on mobile', async () => {
    await page.viewport(390, 844)
    const shell = document.createElement('div')
    shell.className = 'app-shell booting-shell'
    const main = document.createElement('main')
    main.className = 'main'
    const splash = document.createElement('div')
    splash.className = 'splash'
    splash.textContent = 'Loading your workspace…'
    main.append(splash)
    shell.append(main)
    document.body.append(shell)
    try {
      expect(getComputedStyle(main).overflowY).toBe('hidden')
      expect(main.scrollHeight).toBeLessThanOrEqual(main.clientHeight)
      expect(splash.getBoundingClientRect().height).toBeLessThanOrEqual(
        main.clientHeight + 1,
      )
    } finally {
      shell.remove()
    }
  })
})
