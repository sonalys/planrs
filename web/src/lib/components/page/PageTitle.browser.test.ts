import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import PageTitle from './PageTitle.svelte'

/*
 * Requirements: FR-SECTION-155 — PageTitle renders one editable full-title
 * input with a geometry-synced transparent emoji button over a leading emoji
 * when editable. Clicking the leading emoji opens the emoji drawer; clicking
 * text to its right focuses the input directly; scrolling a long title hides
 * the emoji overlay once scrolled off-screen; plain titles and read-only pages
 * omit the emoji overlay.
 */

describe('PageTitle browser geometry and hit-testing', () => {
  // FR-SECTION-155
  it('aligns the clickable emoji overlay over the leading emoji and leaves adjacent title text clickable', async () => {
    const oniconclick = vi.fn()
    const { container } = render(PageTitle, {
      value: '🚀 Launch checklist',
      editable: true,
      onchange: vi.fn(),
      oncommit: vi.fn(),
      onfocus: vi.fn(),
      oniconclick,
    })

    const input = screen.getByRole('textbox', {
      name: 'Page title',
    }) as HTMLInputElement
    const trigger = screen.getByRole('button', { name: 'Change page emoji' })
    const mirror = container.querySelector<HTMLElement>(
      '.page-title-emoji-mirror',
    )
    expect(mirror).not.toBeNull()

    const mirrorRect = (mirror as HTMLElement).getBoundingClientRect()
    const triggerRect = trigger.getBoundingClientRect()
    const inputRect = input.getBoundingClientRect()

    // Overlay meets >= 24x24px pointer target and tracks the mirror glyph box.
    expect(triggerRect.width).toBeGreaterThanOrEqual(24)
    expect(triggerRect.height).toBeGreaterThanOrEqual(24)
    expect(Math.abs(triggerRect.left - mirrorRect.left)).toBeLessThanOrEqual(4)
    expect(
      Math.abs(triggerRect.right - mirrorRect.right),
    ).toBeLessThanOrEqual(6)

    // Real pointer hit test over the leading emoji lands on the trigger button.
    const emojiHit = document.elementFromPoint(
      triggerRect.left + triggerRect.width / 2,
      triggerRect.top + triggerRect.height / 2,
    )
    expect(emojiHit).toBe(trigger)

    await userEvent.click(trigger)
    expect(oniconclick).toHaveBeenCalledOnce()

    // Real pointer hit test on the title text to the right lands on the input.
    const textHit = document.elementFromPoint(
      inputRect.right - 20,
      inputRect.top + inputRect.height / 2,
    )
    expect(textHit).toBe(input)
  })

  // FR-SECTION-155
  it('hides the overlay once the leading emoji scrolls out of view in a narrow overflowing title', async () => {
    const host = document.createElement('div')
    host.style.width = '220px'
    document.body.append(host)
    try {
      render(PageTitle, {
        target: host,
        props: {
          value:
            '🚀 Extremely long document title that overflows the available page width',
          editable: true,
          onchange: vi.fn(),
          oncommit: vi.fn(),
          onfocus: vi.fn(),
          oniconclick: vi.fn(),
        },
      })

      const input = screen.getByRole('textbox', {
        name: 'Page title',
      }) as HTMLInputElement
      expect(
        screen.getByRole('button', { name: 'Change page emoji' }),
      ).toBeVisible()

      input.scrollLeft = 200
      input.dispatchEvent(new Event('scroll'))
      await vi.waitFor(() => {
        expect(
          screen.queryByRole('button', { name: 'Change page emoji' }),
        ).toBeNull()
      })
    } finally {
      host.remove()
    }
  })

  // FR-SECTION-155
  it('keeps an emoji-only editable title focusable by clicking to the right of the emoji', async () => {
    const oniconclick = vi.fn()
    render(PageTitle, {
      value: '🚀',
      editable: true,
      onchange: vi.fn(),
      oncommit: vi.fn(),
      onfocus: vi.fn(),
      oniconclick,
    })

    const input = screen.getByRole('textbox', {
      name: 'Page title',
    }) as HTMLInputElement
    const trigger = screen.getByRole('button', { name: 'Change page emoji' })
    const inputRect = input.getBoundingClientRect()
    const triggerRect = trigger.getBoundingClientRect()

    // Emoji-only input extends well past the emoji trigger so writers can click it.
    expect(inputRect.right - triggerRect.right).toBeGreaterThanOrEqual(24)
    const tailX = triggerRect.right + (inputRect.right - triggerRect.right) / 2
    const tailY = inputRect.top + inputRect.height / 2
    expect(document.elementFromPoint(tailX, tailY)).toBe(input)
    expect(oniconclick).not.toHaveBeenCalled()
  })
})
