// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import ZoomControl from './ZoomControl.svelte'

// FR-CANVAS-233, FR-AUTO-292, FR-MAP-021
describe('ZoomControl', () => {
  it('renders rounded percentage and invokes step and reset handlers', async () => {
    const onzoomstep = vi.fn()
    const onresetzoom = vi.fn()
    render(ZoomControl, {
      props: {
        zoom: 1.246,
        onzoomstep,
        onresetzoom,
        zoomOutTitle: 'Zoom out (-)',
        resetTitle: 'Reset zoom (0)',
        zoomInTitle: 'Zoom in (+)',
      },
    })

    const group = screen.getByRole('group', { name: 'Zoom' })
    expect(group.classList.contains('is-island')).toBe(true)

    const zoomOut = screen.getByRole('button', { name: 'Zoom out' })
    const reset = screen.getByRole('button', { name: 'Reset zoom' })
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' })

    expect(zoomOut.getAttribute('title')).toBe('Zoom out (-)')
    expect(reset.textContent?.trim()).toBe('125%')
    expect(reset.getAttribute('title')).toBe('Reset zoom (0)')
    expect(zoomIn.getAttribute('title')).toBe('Zoom in (+)')

    await fireEvent.click(zoomOut)
    await fireEvent.click(reset)
    await fireEvent.click(zoomIn)

    expect(onzoomstep).toHaveBeenNthCalledWith(1, -1)
    expect(onresetzoom).toHaveBeenCalledTimes(1)
    expect(onzoomstep).toHaveBeenNthCalledWith(2, 1)
  })

  it('supports inline variant without outer island chrome', () => {
    render(ZoomControl, {
      props: {
        zoom: 0.75,
        variant: 'inline',
        onzoomstep: vi.fn(),
        onresetzoom: vi.fn(),
      },
    })

    const group = screen.getByRole('group', { name: 'Zoom' })
    expect(group.classList.contains('is-inline')).toBe(true)
    expect(group.classList.contains('is-island')).toBe(false)
    expect(screen.getByRole('button', { name: 'Reset zoom' }).textContent?.trim()).toBe(
      '75%',
    )
  })

  // FR-MAP-021: custom display readout, reset label, and zoom step bounds.
  it('supports custom displayValue, resetAriaLabel, and disabled min/max bounds', async () => {
    const onzoomstep = vi.fn()
    const onresetzoom = vi.fn()
    const { rerender } = render(ZoomControl, {
      props: {
        zoom: 1,
        displayValue: 'z1',
        canZoomOut: false,
        canZoomIn: true,
        resetAriaLabel: 'Reset map zoom',
        resetTitle: 'Reset zoom (z13)',
        onzoomstep,
        onresetzoom,
      },
    })

    const zoomOut = screen.getByRole('button', { name: 'Zoom out' }) as HTMLButtonElement
    const reset = screen.getByRole('button', { name: 'Reset map zoom' })
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' }) as HTMLButtonElement

    expect(zoomOut.disabled).toBe(true)
    expect(zoomIn.disabled).toBe(false)
    expect(reset.textContent?.trim()).toBe('z1')
    expect(reset.getAttribute('title')).toBe('Reset zoom (z13)')

    await fireEvent.click(zoomOut)
    await fireEvent.click(zoomIn)
    await fireEvent.click(reset)
    expect(onzoomstep).toHaveBeenCalledTimes(1)
    expect(onzoomstep).toHaveBeenCalledWith(1)
    expect(onresetzoom).toHaveBeenCalledTimes(1)

    await rerender({
      zoom: 19,
      displayValue: 'z19',
      canZoomOut: true,
      canZoomIn: false,
      resetAriaLabel: 'Reset map zoom',
      onzoomstep,
      onresetzoom,
    })
    expect(zoomOut.disabled).toBe(false)
    expect(zoomIn.disabled).toBe(true)
    expect(reset.textContent?.trim()).toBe('z19')
  })
})
