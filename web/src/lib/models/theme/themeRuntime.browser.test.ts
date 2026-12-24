import { afterEach, describe, expect, it } from 'vitest'
import { page } from 'vitest/browser'
import {
  clearThemePreview,
  setThemeChromeSurface,
  setThemePreference,
  setThemePreview,
} from '@/lib/app/core/theme.svelte'
import { defaultThemeManifest } from './builtins'
import { accentTokensForHue, compileThemeCss } from './compiler'
import type { ThemeManifest } from './schema'

afterEach(() => {
  clearThemePreview()
  setThemeChromeSurface('workspace')
  setThemePreference('system')
  document.getElementById('planrs-theme-boot')?.remove()
  document.querySelector('.theme-browser-fixture')?.remove()
})

describe('theme runtime cascade in real Chromium (FR-THEME-001, FR-THEME-002, FR-THEME-022)', () => {
  it('preserves Default tokens untouched and overrides :root and .canvas-root via @layer theme', async () => {
    await page.viewport(1280, 800)
    setThemePreference('light')
    const fixture = document.createElement('div')
    fixture.className = 'theme-browser-fixture'
    fixture.innerHTML = `
      <aside class="sidebar" style="width: 240px; height: 200px">Sidebar</aside>
      <div class="canvas-root" style="width: 200px; height: 200px">Canvas</div>
      <div class="access-graph-viewport" style="width: 200px; height: 200px">Graph</div>
    `
    document.body.append(fixture)

    const root = document.documentElement
    const sidebar = fixture.querySelector<HTMLElement>('.sidebar')!
    const canvas = fixture.querySelector<HTMLElement>('.canvas-root')!
    const accessGraph = fixture.querySelector<HTMLElement>(
      '.access-graph-viewport',
    )!
    expect(getComputedStyle(document.body).backgroundColor).toBe(
      'rgb(245, 245, 242)',
    )
    expect(getComputedStyle(root).getPropertyValue('--accent').trim()).toBe(
      'light-dark(#1a6fc7, #6ea8ff)',
    )

    const glass: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.glass',
      name: 'Glass',
      version: '1.0.0',
      schemes: 'both',
      variants: {
        light: {
          tokens: {
            '--accent': '#007aff',
            '--sidebar-backdrop': 'blur(24px) saturate(180%)',
            '--shell-pane-radius': '18px',
            '--canvas-paper': '#f4f8ff',
            '--canvas-grid-line': 'rgba(20, 32, 54, 0.07)',
          },
        },
        dark: {
          tokens: {
            '--accent': '#4da3ff',
          },
        },
      },
    }

    setThemePreview(glass, {}, 'light')
    expect(getComputedStyle(root).getPropertyValue('--accent').trim()).toBe(
      '#007aff',
    )
    expect(getComputedStyle(sidebar).backdropFilter).toContain('blur(24px)')
    expect(
      getComputedStyle(canvas).getPropertyValue('--canvas-paper').trim(),
    ).toBe('#f4f8ff')
    expect(
      getComputedStyle(accessGraph).getPropertyValue('--canvas-paper').trim(),
    ).toBe('#f4f8ff')
    expect(
      getComputedStyle(accessGraph)
        .getPropertyValue('--canvas-grid-line')
        .trim(),
    ).toBe('rgba(20, 32, 54, 0.07)')
    clearThemePreview()
    expect(getComputedStyle(root).getPropertyValue('--accent').trim()).toBe(
      'light-dark(#1a6fc7, #6ea8ff)',
    )
  })
  it('wins over @layer tokens even when injected before app stylesheets as #planrs-theme-boot', () => {
    setThemePreference('light')
    const manifest: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.boot',
      name: 'Boot Test',
      version: '1.0.0',
      schemes: 'light',
      variants: {
        light: { tokens: { '--accent': '#ff2d55' } },
      },
    }
    const compiled = compileThemeCss(manifest, 'light')
    const bootStyle = document.createElement('style')
    bootStyle.id = 'planrs-theme-boot'
    bootStyle.textContent = compiled.css
    document.head.prepend(bootStyle)

    expect(
      getComputedStyle(document.documentElement)
        .getPropertyValue('--accent')
        .trim(),
    ).toBe('#ff2d55')
  })
  it('does not trap position:fixed fullscreen overlays inside .main under glass backdrop-filter', async () => {
    await page.viewport(1280, 800)
    const shell = document.createElement('div')
    shell.className = 'app-shell theme-browser-fixture'
    shell.innerHTML = `
      <aside class="sidebar"><p>Nav</p></aside>
      <div class="main-backdrop" aria-hidden="true"></div>
      <header class="topbar">Topbar</header>
      <main class="main">
        <div class="canvas-root expanded" style="position: fixed; inset: 0; z-index: var(--z-fullscreen)">Fullscreen Canvas</div>
      </main>
    `
    document.body.append(shell)

    const glass: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.glass-backdrop',
      name: 'Glass Backdrop',
      version: '1.0.0',
      schemes: 'light',
      variants: {
        light: {
          tokens: {
            '--shell-padding': '12px',
            '--shell-gap': '12px',
            '--shell-pane-radius': '18px',
            '--main-backdrop': 'blur(24px) saturate(180%)',
          },
        },
      },
    }
    setThemePreview(glass, {}, 'light')

    const backdrop = shell.querySelector<HTMLElement>('.main-backdrop')!
    const main = shell.querySelector<HTMLElement>('.main')!
    const expanded = shell.querySelector<HTMLElement>('.canvas-root.expanded')!
    expect(getComputedStyle(backdrop).backdropFilter).toContain('blur(24px)')
    expect(getComputedStyle(main).backdropFilter).toBe('none')

    const rect = expanded.getBoundingClientRect()
    expect(rect.left).toBeCloseTo(0, 0)
    expect(rect.top).toBeCloseTo(0, 0)
    expect(rect.width).toBeCloseTo(window.innerWidth, 0)
    expect(rect.height).toBeCloseTo(window.innerHeight, 0)
  })
  it('tucks an integrated floating-pane topbar flush inside .main-backdrop over the scrollbar', async () => {
    await page.viewport(1280, 800)
    const shell = document.createElement('div')
    shell.className = 'app-shell theme-browser-fixture'
    shell.innerHTML = `
      <aside class="sidebar"><p>Nav</p></aside>
      <div class="main-backdrop" aria-hidden="true"></div>
      <header class="topbar"><div class="topbar-left">Workspace</div></header>
      <main class="main"><div class="page-shell"><article class="page" style="height: 3000px">Page</article></div></main>
    `
    document.body.append(shell)

    const glass: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.glass-integrated-topbar',
      name: 'Glass Integrated Topbar',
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
            '--topbar-shadow': 'none',
            '--topbar-bg': 'rgba(18, 20, 28, 0.48)',
            '--topbar-backdrop': 'blur(24px) saturate(170%)',
            '--scrollbar-thumb': 'rgba(241, 245, 251, 0.48)',
            '--scrollbar-track': 'transparent',
          },
        },
      },
    }
    setThemePreview(glass, {}, 'dark')

    const backdrop = shell.querySelector<HTMLElement>('.main-backdrop')
    const topbar = shell.querySelector<HTMLElement>('.topbar')
    const main = shell.querySelector<HTMLElement>('.main')
    const content = shell.querySelector<HTMLElement>('.page-shell')
    if (!backdrop || !topbar || !main || !content) {
      throw new Error('floating shell elements missing')
    }

    const backdropRect = backdrop.getBoundingClientRect()
    const barRect = topbar.getBoundingClientRect()
    const contentRect = content.getBoundingClientRect()
    const barStyle = getComputedStyle(topbar)
    const mainStyle = getComputedStyle(main)

    expect(barRect.top).toBeCloseTo(backdropRect.top + 1, 0)
    expect(barRect.left).toBeCloseTo(backdropRect.left + 1, 0)
    expect(barRect.right).toBeCloseTo(backdropRect.right - 1, 0)
    expect(barStyle.borderTopLeftRadius).toBe('19px')
    expect(barStyle.borderTopRightRadius).toBe('19px')
    expect(barStyle.borderBottomLeftRadius).toBe('0px')
    expect(barStyle.borderBottomRightRadius).toBe('0px')
    expect(mainStyle.borderRightWidth).toBe('1px')
    expect(mainStyle.borderRightColor).toBe('rgba(0, 0, 0, 0)')
    expect(mainStyle.scrollbarWidth).toBe('thin')
    expect(contentRect.top).toBeCloseTo(barRect.bottom, 0)

    const overScrollbar = document.elementFromPoint(
      barRect.right - 2,
      barRect.top + 20,
    )
    expect(topbar.contains(overScrollbar)).toBe(true)
    const belowBar = document.elementFromPoint(
      barRect.right - 2,
      barRect.bottom + 80,
    )
    expect(main.contains(belowBar)).toBe(true)
    await page.viewport(390, 800)
    const mobileBarStyle = getComputedStyle(topbar)
    const mobileBackdropStyle = getComputedStyle(backdrop)
    expect(mobileBarStyle.borderTopLeftRadius).toBe('0px')
    expect(mobileBarStyle.borderTopRightRadius).toBe('0px')
    expect(mobileBackdropStyle.borderTopLeftRadius).toBe('0px')
    expect(mobileBackdropStyle.backdropFilter).toBe('none')
    await page.viewport(1280, 800)
    setThemePreview(
      {
        ...glass,
        variants: {
          dark: {
            tokens: {
              ...glass.variants.dark?.tokens,
              '--topbar-margin': '8px',
              '--topbar-radius': '4px',
            },
          },
        },
      },
      {},
      'dark',
    )
    const detachedStyle = getComputedStyle(topbar)
    expect(detachedStyle.borderTopLeftRadius).toBe('4px')
    expect(detachedStyle.borderBottomLeftRadius).toBe('4px')
    clearThemePreview()
    setThemePreference('light')
    const defaultBarRect = topbar.getBoundingClientRect()
    const defaultBarStyle = getComputedStyle(topbar)
    const defaultMainStyle = getComputedStyle(main)
    expect(defaultBarRect.top).toBe(0)
    expect(defaultBarStyle.borderTopLeftRadius).toBe('0px')
    expect(defaultMainStyle.borderRightWidth).toBe('0px')
    expect(defaultMainStyle.scrollbarWidth).toBe('auto')
  })
  it('applies customized Default hue, oklab tint, and floating layout in Chromium and restores FR-THEME-001 on reset', () => {
    setThemePreference('light')
    const root = document.documentElement

    setThemePreview(
      defaultThemeManifest(),
      {
        accent: 'hue:310',
        surface_tint: 'subtle',
        corners: 'rounded',
        layout: 'floating',
      },
      'light',
    )

    const expectedAccent = accentTokensForHue(310, 'light')['--accent']
    expect(getComputedStyle(root).getPropertyValue('--accent').trim()).toBe(
      expectedAccent,
    )
    expect(
      getComputedStyle(root).getPropertyValue('--shell-padding').trim(),
    ).toBe('10px')
    expect(
      getComputedStyle(root).getPropertyValue('--radius-card').trim(),
    ).toBe('16px')
    clearThemePreview()
    expect(getComputedStyle(root).getPropertyValue('--accent').trim()).toBe(
      'light-dark(#1a6fc7, #6ea8ff)',
    )
  })
  it('matches root html/body background and meta theme-color to the active mobile surface', async () => {
    await page.viewport(390, 844)
    const shell = document.createElement('div')
    shell.className = 'app-shell theme-browser-fixture'
    shell.innerHTML = `
      <aside class="sidebar"><p>Nav</p></aside>
      <div class="main-backdrop" aria-hidden="true"></div>
      <header class="topbar"><div class="topbar-left">Workspace</div></header>
      <main class="main"><article class="page">Hello</article></main>
    `
    document.body.append(shell)

    setThemePreference('light')
    expect(getComputedStyle(document.documentElement).backgroundColor).toBe(
      'rgb(255, 255, 255)',
    )
    expect(getComputedStyle(document.body).backgroundColor).toBe(
      'rgb(255, 255, 255)',
    )
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#ffffff')

    setThemePreference('dark')
    expect(getComputedStyle(document.documentElement).backgroundColor).toBe(
      'rgb(37, 37, 37)',
    )
    expect(getComputedStyle(document.body).backgroundColor).toBe(
      'rgb(37, 37, 37)',
    )
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#252525')

    setThemePreview(defaultThemeManifest(), { surface_tint: 'warm' }, 'dark')
    expect(getComputedStyle(document.documentElement).backgroundColor).toBe(
      'rgb(40, 36, 31)',
    )
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#28241f')

    shell.classList.add('auth-mode')
    setThemeChromeSurface('shell')
    expect(getComputedStyle(document.documentElement).backgroundColor).toBe(
      'rgb(26, 23, 20)',
    )
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#1a1714')

    shell.classList.remove('auth-mode')
    setThemeChromeSurface('workspace')
    const manifestLink = document.createElement('link')
    manifestLink.rel = 'manifest'
    manifestLink.href = '/manifest.webmanifest'
    manifestLink.className = 'theme-browser-fixture'
    document.head.append(manifestLink)

    const beforeSubtleMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    setThemePreview(defaultThemeManifest(), { accent: 'rose' }, 'dark')
    const neutralRoseColor =
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content ?? ''
    expect(neutralRoseColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(neutralRoseColor).not.toBe('#252525')
    const topbar = shell.querySelector<HTMLElement>('.topbar')
    if (!topbar) throw new Error('topbar missing')
    expect(getComputedStyle(document.documentElement).backgroundColor).toBe(
      getComputedStyle(topbar).backgroundColor,
    )
    expect(
      document
        .querySelector<HTMLLinkElement>('link[rel="manifest"]')
        ?.getAttribute('href'),
    ).toBe(
      `/manifest.webmanifest?theme_color=${encodeURIComponent(neutralRoseColor)}&background_color=${encodeURIComponent(neutralRoseColor)}`,
    )

    setThemePreview(
      defaultThemeManifest(),
      { accent: 'hue:210', surface_tint: 'subtle' },
      'dark',
    )
    const subtleMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    expect(subtleMeta).not.toBe(beforeSubtleMeta)
    const subtleDarkColor = subtleMeta?.content ?? ''
    expect(subtleDarkColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(subtleDarkColor).not.toBe('#252525')
    expect(getComputedStyle(topbar).backgroundColor).not.toBe('rgb(37, 37, 37)')
    expect(getComputedStyle(document.documentElement).backgroundColor).toBe(
      getComputedStyle(topbar).backgroundColor,
    )
    expect(
      document
        .querySelector<HTMLLinkElement>('link[rel="manifest"]')
        ?.getAttribute('href'),
    ).toBe(
      `/manifest.webmanifest?theme_color=${encodeURIComponent(subtleDarkColor)}&background_color=${encodeURIComponent(subtleDarkColor)}`,
    )

    document
      .querySelector('link[rel="manifest"].theme-browser-fixture')
      ?.remove()
    await page.viewport(1280, 800)
  })
})
