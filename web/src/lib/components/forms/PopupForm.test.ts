import { fireEvent, render, screen } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import PopupForm from './PopupForm.svelte'

function setup(options: { keepFocus?: string[] } = {}) {
  const onclose = vi.fn()
  const destroy = vi.fn()
  const position = vi.fn(() => ({ destroy }))
  const children = createRawSnippet(() => ({
    render: () => '<input aria-label="Field" />',
  }))
  const result = render(PopupForm, {
    ariaLabel: 'Popup form',
    position,
    onclose,
    keepFocus: options.keepFocus,
    children,
  })
  const panel = screen.getByRole('group', { name: 'Popup form' })
  return { ...result, panel, position, destroy, onclose }
}

describe('PopupForm', () => {
  it('positions itself and cleans up on destroy', () => {
    const { position, destroy, unmount } = setup()

    expect(position).toHaveBeenCalledOnce()

    unmount()
    expect(destroy).toHaveBeenCalledOnce()
  })

  it('closes on Escape', async () => {
    const { panel, onclose } = setup()

    await fireEvent.keyDown(panel, { key: 'Escape' })

    expect(onclose).toHaveBeenCalledOnce()
  })

  it('closes when focus leaves the panel', async () => {
    const { panel, onclose } = setup()

    await fireEvent.focusOut(panel, { relatedTarget: document.body })

    expect(onclose).toHaveBeenCalledOnce()
  })

  it('keeps the panel open when the focused control is replaced', async () => {
    const { panel, onclose } = setup()
    const input = screen.getByRole('textbox', { name: 'Field' })

    await fireEvent.focusIn(input)
    input.remove()
    await fireEvent.focusOut(panel, { relatedTarget: null })
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(onclose).not.toHaveBeenCalled()
  })

  it('closes when focus drops to the document', async () => {
    const { panel, onclose } = setup()
    const input = screen.getByRole('textbox', { name: 'Field' })

    await fireEvent.focusIn(input)
    await fireEvent.focusOut(panel, { relatedTarget: null })
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(onclose).toHaveBeenCalledOnce()
  })

  it('keeps the panel open for focus inside it', async () => {
    const { panel, onclose } = setup()
    const input = screen.getByRole('textbox', { name: 'Field' })

    await fireEvent.focusOut(panel, { relatedTarget: input })

    expect(onclose).not.toHaveBeenCalled()
  })

  it('keeps the panel open for configured keep-focus targets', async () => {
    const { panel, onclose } = setup({ keepFocus: ['.picker'] })
    const picker = document.createElement('div')
    picker.className = 'picker'
    const option = document.createElement('button')
    picker.append(option)

    await fireEvent.focusOut(panel, { relatedTarget: picker })
    await fireEvent.focusOut(panel, { relatedTarget: option })

    expect(onclose).not.toHaveBeenCalled()
  })
  it('focuses the panel with preventScroll when focusPanel is enabled', async () => {
    const position = vi.fn(() => ({ destroy: vi.fn() }))
    const children = createRawSnippet(() => ({
      render: () => '<input aria-label="Field" />',
    }))
    render(PopupForm, {
      ariaLabel: 'Focused popup',
      position,
      onclose: vi.fn(),
      focusPanel: true,
      children,
    })
    const panel = screen.getByRole('group', { name: 'Focused popup' })
    const spy = vi.spyOn(panel, 'focus')
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(spy).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('closes once on outside pointerdown even when panel does not hold focus, while ignoring keep-focus targets', async () => {
    const anchor = document.createElement('button')
    anchor.className = 'anchor-trigger'
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    anchor.append(icon)
    const outside = document.createElement('div')
    document.body.append(anchor, outside)
    try {
      const { panel, onclose } = setup({ keepFocus: ['.anchor-trigger'] })
      await Promise.resolve()

      await fireEvent.pointerDown(icon)
      expect(onclose).not.toHaveBeenCalled()

      await fireEvent.pointerDown(outside)
      await fireEvent.focusOut(panel, { relatedTarget: outside })
      expect(onclose).toHaveBeenCalledOnce()
      expect(onclose).toHaveBeenCalledWith('blur')
    } finally {
      anchor.remove()
      outside.remove()
    }
  })

  it('closes when focus moves from a keep-focus anchor to an outside control', async () => {
    const anchor = document.createElement('button')
    anchor.className = 'anchor-trigger'
    const outside = document.createElement('button')
    document.body.append(anchor, outside)
    try {
      const { onclose } = setup({ keepFocus: ['.anchor-trigger'] })
      await Promise.resolve()

      anchor.focus()
      expect(onclose).not.toHaveBeenCalled()

      outside.focus()
      expect(onclose).toHaveBeenCalledOnce()
      expect(onclose).toHaveBeenCalledWith('blur')
    } finally {
      anchor.remove()
      outside.remove()
    }
  })
})
