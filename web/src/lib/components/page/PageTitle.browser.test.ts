import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import PageTitle from './PageTitle.svelte'

describe('PageTitle browser geometry and hit-testing', () => {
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
    expect(triggerRect.width).toBeGreaterThanOrEqual(24)
    expect(triggerRect.height).toBeGreaterThanOrEqual(24)
    expect(Math.abs(triggerRect.left - mirrorRect.left)).toBeLessThanOrEqual(4)
    expect(Math.abs(triggerRect.right - mirrorRect.right)).toBeLessThanOrEqual(
      6,
    )
    const emojiHit = document.elementFromPoint(
      triggerRect.left + triggerRect.width / 2,
      triggerRect.top + triggerRect.height / 2,
    )
    expect(emojiHit).toBe(trigger)

    await userEvent.click(trigger)
    expect(oniconclick).toHaveBeenCalledOnce()
    const textHit = document.elementFromPoint(
      inputRect.right - 20,
      inputRect.top + inputRect.height / 2,
    )
    expect(textHit).toBe(input)
  })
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
    expect(inputRect.right - triggerRect.right).toBeGreaterThanOrEqual(24)
    const tailX = triggerRect.right + (inputRect.right - triggerRect.right) / 2
    const tailY = inputRect.top + inputRect.height / 2
    expect(document.elementFromPoint(tailX, tailY)).toBe(input)
    expect(oniconclick).not.toHaveBeenCalled()
  })
})
