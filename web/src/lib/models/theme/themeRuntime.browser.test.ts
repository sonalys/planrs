import { afterEach, describe, expect, it } from 'vitest'
import { page } from 'vitest/browser'
import {
  clearThemePreview,
  setThemePreference,
  setThemePreview,
} from '@/lib/app/core/theme.svelte'
import { compileThemeCss } from './compiler'
import type { ThemeManifest } from './schema'

afterEach(() => {
  clearThemePreview()
  setThemePreference('system')
  document.getElementById('planrs-theme-boot')?.remove()
  document.querySelector('.theme-browser-fixture')?.remove()
})

describe('theme runtime cascade in real Chromium (FR-THEME-001, FR-THEME-002, FR-THEME-022)', () => {
  // FR-THEME-001, FR-THEME-002, FR-THEME-022
  it('preserves Default tokens untouched and overrides :root and .canvas-root via @layer theme', () => {
    setThemePreference('light')
    const fixture = document.createElement('div')
    fixture.className = 'theme-browser-fixture'
    fixture.innerHTML = `
      <aside class="sidebar" style="width: 240px; height: 200px">Sidebar</aside>
      <div class="canvas-root" style="width: 200px; height: 200px">Canvas</div>
    `
    document.body.append(fixture)

    const root = document.documentElement
    const sidebar = fixture.querySelector<HTMLElement>('.sidebar')!
    const canvas = fixture.querySelector<HTMLElement>('.canvas-root')!

    // Default Light tokens match built-in values verbatim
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

    // Clearing restores built-in Default tokens
    clearThemePreview()
    expect(getComputedStyle(root).getPropertyValue('--accent').trim()).toBe(
      'light-dark(#1a6fc7, #6ea8ff)',
    )
  })

  // FR-THEME-002, FR-THEME-022: pre-paint boot stylesheet prepended BEFORE app
  // stylesheets still preserves `tokens < theme` cascade order.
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

  // FR-THEME-002: painting --main-backdrop on sibling .main-backdrop keeps
  // position: fixed fullscreen canvas/map overlays anchored to the full viewport.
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
})
