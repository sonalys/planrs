import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'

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
  // FR-ASSISTIVE-017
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

  // FR-ASSISTIVE-017
  it('offers a Remove icon action that emits an empty emoji string', async () => {
    const onpick = vi.fn()
    render(EmojiPicker, {
      x: 16,
      y: 24,
      onpick,
      onclose: vi.fn(),
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Remove icon' }))
    expect(onpick).toHaveBeenCalledExactlyOnceWith('')
  })

  // FR-ASSISTIVE-017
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

    const dialog = screen.getByRole('dialog', { name: 'Choose an icon' })
    await fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(onclose).toHaveBeenCalledOnce()
    expect(outsideKeydown).not.toHaveBeenCalled()
    document.body.removeEventListener('keydown', outsideKeydown)
  })
})
