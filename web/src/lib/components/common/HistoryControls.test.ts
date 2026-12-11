// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import HistoryControls from './HistoryControls.svelte'

// FR-CANVAS-233, FR-AUTO-292
describe('HistoryControls', () => {
  it('reflects undo/redo availability, platform shortcut tooltips, and invokes callbacks', async () => {
    const onundo = vi.fn()
    const onredo = vi.fn()
    const { rerender } = render(HistoryControls, {
      props: {
        canUndo: false,
        canRedo: false,
        isMacPlatform: false,
        onundo,
        onredo,
      },
    })

    const group = screen.getByRole('group', { name: 'History' })
    expect(group.classList.contains('is-island')).toBe(true)

    const undo = screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement
    const redo = screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement
    expect(undo.disabled).toBe(true)
    expect(redo.disabled).toBe(true)
    expect(undo.title).toBe('Undo (Ctrl+Z)')
    expect(redo.title).toBe('Redo (Ctrl+Shift+Z / Ctrl+Y)')

    await rerender({
      canUndo: true,
      canRedo: true,
      isMacPlatform: true,
      onundo,
      onredo,
    })

    expect(undo.disabled).toBe(false)
    expect(redo.disabled).toBe(false)
    expect(undo.title).toBe('Undo (⌘Z)')
    expect(redo.title).toBe('Redo (⌘⇧Z)')

    await fireEvent.click(undo)
    await fireEvent.click(redo)
    expect(onundo).toHaveBeenCalledTimes(1)
    expect(onredo).toHaveBeenCalledTimes(1)
  })
})
