import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('emoji-picker-element/picker', () => {
  class FakePicker extends HTMLElement {
    constructor() {
      super()
      const root = this.attachShadow({ mode: 'open' })
      const input = document.createElement('input')
      input.type = 'search'
      input.setAttribute('aria-label', 'Search')
      root.append(input)
    }
  }
  if (!customElements.get('fake-emoji-picker')) {
    customElements.define('fake-emoji-picker', FakePicker)
  }
  return { default: FakePicker }
})

vi.mock('emoji-picker-element-data/en/emojibase/data.json?url', () => ({
  default: 'data:application/json,{}',
}))

import EmojiPicker from './EmojiPicker.svelte'

describe('EmojiPicker', () => {
  it('focuses the shadow-DOM search input on open', async () => {
    render(EmojiPicker, {
      x: 16,
      y: 24,
      onpick: vi.fn(),
      onclose: vi.fn(),
    })

    const picker = document.querySelector('fake-emoji-picker')
    const search = picker?.shadowRoot?.querySelector('input')
    expect(search).toBeInstanceOf(HTMLInputElement)

    await waitFor(() => {
      expect(picker?.shadowRoot?.activeElement).toBe(search)
    })
  })
  it('focuses the dialog instead of the search input on coarse pointers so mobile keyboards stay closed', async () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia

    try {
      render(EmojiPicker, {
        x: 16,
        y: 24,
        onpick: vi.fn(),
        onclose: vi.fn(),
      })

      const dialog = screen.getByRole('dialog', { name: 'Choose an emoji' })
      const picker = document.querySelector('fake-emoji-picker')
      const search = picker?.shadowRoot?.querySelector('input')
      expect(search).toBeInstanceOf(HTMLInputElement)

      await waitFor(() => {
        expect(document.activeElement).toBe(dialog)
      })
      expect(picker?.shadowRoot?.activeElement).not.toBe(search)
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
  it('offers a Remove emoji action that emits an empty emoji string', async () => {
    const onpick = vi.fn()
    render(EmojiPicker, {
      x: 16,
      y: 24,
      onpick,
      onclose: vi.fn(),
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Remove emoji' }))
    expect(onpick).toHaveBeenCalledExactlyOnceWith('')
  })
  it('closes on Escape without letting Escape bubble past the dialog', async () => {
    const onclose = vi.fn()
    const outsideKeydown = vi.fn()
    document.body.addEventListener('keydown', outsideKeydown)

    render(EmojiPicker, {
      x: 16,
      y: 24,
      onpick: vi.fn(),
      onclose,
    })

    const dialog = screen.getByRole('dialog', { name: 'Choose an emoji' })
    await fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(onclose).toHaveBeenCalledOnce()
    expect(outsideKeydown).not.toHaveBeenCalled()
    document.body.removeEventListener('keydown', outsideKeydown)
  })

  afterEach(() => {
    document.head.querySelector('meta[name="color-scheme"]')?.remove()
  })
  it('portals into document.body and syncs light/dark theme class from color-scheme meta', async () => {
    const meta = document.createElement('meta')
    meta.name = 'color-scheme'
    meta.content = 'light'
    document.head.append(meta)

    const host = document.createElement('div')
    host.style.containerType = 'inline-size'
    document.body.append(host)

    try {
      const { unmount } = render(EmojiPicker, {
        target: host,
        props: {
          x: 42,
          y: 84,
          showRemove: false,
          ariaLabel: 'Choose a reaction emoji',
          onpick: vi.fn(),
          onclose: vi.fn(),
        },
      })

      const dialog = screen.getByRole('dialog', {
        name: 'Choose a reaction emoji',
      })
      expect(host.contains(dialog)).toBe(false)
      expect(dialog.closest('.emoji-picker-portal')?.parentElement).toBe(
        document.body,
      )
      expect(screen.queryByRole('button', { name: 'Remove emoji' })).toBeNull()

      const picker = document.querySelector('fake-emoji-picker')
      expect(picker?.classList.contains('light')).toBe(true)
      expect(picker?.classList.contains('dark')).toBe(false)
      meta.content = 'dark'
      await waitFor(() => {
        expect(picker?.classList.contains('dark')).toBe(true)
        expect(picker?.classList.contains('light')).toBe(false)
      })

      unmount()
      expect(document.querySelector('.emoji-picker-portal')).toBeNull()
    } finally {
      host.remove()
    }
  })
})
