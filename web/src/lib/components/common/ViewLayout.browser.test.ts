import { render } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@/styles/tokens.css'
import '@/styles/controls.css'
import ViewLayoutHarness from '@/test/ViewLayoutHarness.svelte'

/*
 * Requirements (DR-0109, FR-NAV-022, FR-NAV-024):
 * Real Chromium geometry and accessibility verification for ViewLayout and
 * BackButton:
 * - Single divider above TabList via `:has(+ .view-layout-tabs)`.
 * - Container-query padding and header wrap at narrow pane widths.
 * - BackButton meets WCAG 2.5.8 minimum 24x24 CSS pixel hit target (and
 *   enlarges to >= 36px block size on coarse-pointer viewports).
 * - ViewLayout does not introduce duplicate `banner` landmarks inside `<main>`.
 */

let host: HTMLDivElement | null = null

afterEach(() => {
  host?.remove()
  host = null
})

describe('ViewLayout and BackButton Chromium geometry (DR-0109)', () => {
  // FR-NAV-022, FR-NAV-024
  it('suppresses header bottom divider above TabList, adapts via container query, sizes BackButton for touch, and keeps a single banner landmark', async () => {
    host = document.createElement('div')
    host.style.width = '390px'
    document.body.appendChild(host)

    const { container, rerender } = render(ViewLayoutHarness, {
      target: host,
      props: {
        width: 'wide',
        showTabs: true,
        back: {
          title: 'Back to workspace',
          action: vi.fn(),
          escape: true,
        },
      },
    })

    // Only Topbar carries the implicit `banner` landmark; ViewLayout header is a div.
    expect(container.querySelectorAll('header')).toHaveLength(1)

    // `:has(+ .view-layout-tabs)` removes the header bottom border so TabList's rule is sole divider.
    const header = container.querySelector<HTMLElement>('.view-layout-header')
    expect(header).not.toBeNull()
    expect(getComputedStyle(header as HTMLElement).borderBottomWidth).toBe(
      '0px',
    )

    // Container query at 390px pane width applies 16px inline padding and header wrap.
    const layoutEl = container.querySelector<HTMLElement>('.view-layout')
    expect(layoutEl).not.toBeNull()
    expect(getComputedStyle(layoutEl as HTMLElement).paddingInlineStart).toBe(
      '16px',
    )
    expect(getComputedStyle(header as HTMLElement).flexWrap).toBe('wrap')

    // BackButton meets WCAG 2.5.8 >= 24x24px (and >= 36px tall on coarse-pointer browser config).
    const backBtn = container.querySelector<HTMLButtonElement>('.view-back')
    expect(backBtn).not.toBeNull()
    const rect = (backBtn as HTMLButtonElement).getBoundingClientRect()
    expect(rect.width).toBeGreaterThanOrEqual(24)
    expect(rect.height).toBeGreaterThanOrEqual(
      matchMedia('(pointer: coarse)').matches ? 36 : 24,
    )

    // Removing tabs restores the 1px header bottom divider.
    await rerender({ showTabs: false })
    expect(getComputedStyle(header as HTMLElement).borderBottomWidth).toBe(
      '1px',
    )

    // Widening container past 760px restores desktop 28px inline padding.
    host.style.width = '900px'
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(getComputedStyle(layoutEl as HTMLElement).paddingInlineStart).toBe(
      '28px',
    )
  })
})
