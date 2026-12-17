import { render } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles/tokens.css'
import '@/styles/base.css'
import '@/styles/controls.css'
import ViewLayoutHarness from '@/test/ViewLayoutHarness.svelte'

let host: HTMLDivElement | null = null

afterEach(() => {
  host?.remove()
  host = null
})

describe('ViewLayout Chromium geometry (DR-0109)', () => {
  it('suppresses header bottom divider above TabList, adapts via container query, omits BackButton, and keeps a single banner landmark', async () => {
    host = document.createElement('div')
    host.style.width = '390px'
    document.body.appendChild(host)

    const { container, rerender } = render(ViewLayoutHarness, {
      target: host,
      props: {
        width: 'wide',
        showTabs: true,
        back: {
          action: vi.fn(),
          escape: true,
        },
      },
    })
    expect(container.querySelectorAll('header')).toHaveLength(1)
    const header = container.querySelector<HTMLElement>('.view-layout-header')
    expect(header).not.toBeNull()
    expect(getComputedStyle(header as HTMLElement).borderBottomWidth).toBe(
      '0px',
    )
    const layoutEl = container.querySelector<HTMLElement>('.view-layout')
    expect(layoutEl).not.toBeNull()
    expect(getComputedStyle(layoutEl as HTMLElement).paddingInlineStart).toBe(
      '16px',
    )
    expect(getComputedStyle(header as HTMLElement).flexWrap).toBe('wrap')
    expect(container.querySelector('.view-back')).toBeNull()
    await rerender({ showTabs: false })
    expect(getComputedStyle(header as HTMLElement).borderBottomWidth).toBe(
      '1px',
    )
    host.style.width = '900px'
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(getComputedStyle(layoutEl as HTMLElement).paddingInlineStart).toBe(
      '28px',
    )
  })
  it('focuses the view heading on mount without rendering a visible outline on the static heading', async () => {
    host = document.createElement('div')
    host.style.width = '900px'
    document.body.appendChild(host)

    const { container } = render(ViewLayoutHarness, {
      target: host,
      props: {
        width: 'standard',
        focusHeading: true,
        back: {
          action: vi.fn(),
        },
      },
    })

    const heading = container.querySelector<HTMLHeadingElement>(
      'h1.view-layout-title',
    )
    const bodyBtn = container.querySelector<HTMLButtonElement>('.body-action')
    expect(heading).not.toBeNull()
    expect(bodyBtn).not.toBeNull()
    expect(container.querySelector('.view-back')).toBeNull()
    expect(document.activeElement).toBe(heading)
    expect(getComputedStyle(heading as HTMLHeadingElement).outlineStyle).toBe(
      'none',
    )

    await userEvent.keyboard('{Tab}')
    expect(document.activeElement).toBe(bodyBtn)
    expect((bodyBtn as HTMLButtonElement).matches(':focus-visible')).toBe(true)
    expect(getComputedStyle(bodyBtn as HTMLButtonElement).outlineStyle).toBe(
      'solid',
    )
  })
})
