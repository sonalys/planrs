import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import ConfirmDialog from './ConfirmDialog.svelte'

/*
 * Requirements: the confirmation dialog is a modal that offers the safe action
 * first, reports every dismissal to its owner, and hands focus back to the
 * control that opened it.
 */

function setup(busy = false) {
  const onclose = vi.fn()
  const onconfirm = vi.fn()
  const view = render(ConfirmDialog, {
    dialog: {
      title: 'Move page to trash?',
      message: 'Trashed pages are deleted after 30 days.',
      confirmLabel: 'Move to trash',
      action: () => {},
    },
    busy,
    onclose,
    onconfirm,
  })
  return { onclose, onconfirm, ...view }
}

function outsidePress(type: 'pointerdown' | 'pointerup'): MouseEvent {
  return new MouseEvent(type, { bubbles: true, clientX: 500, clientY: 500 })
}

describe('ConfirmDialog', () => {
  // FR-ASSISTIVE-001, FR-ASSISTIVE-002
  it('opens as a named modal with the safe action first', () => {
    setup()
    const dialog = screen.getByRole('dialog', { name: 'Move page to trash?' })
    expect(dialog).toHaveAttribute('open')
    expect(dialog.querySelector('button')).toHaveTextContent('Cancel')
  })

  it('confirms and cancels through its buttons', async () => {
    const { onclose, onconfirm } = setup()
    await fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }))
    expect(onconfirm).toHaveBeenCalledOnce()
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onclose).toHaveBeenCalledOnce()
  })

  // FR-ASSISTIVE-004
  it('forwards a cancel request to the owner', async () => {
    const { onclose } = setup()
    await fireEvent(
      screen.getByRole('dialog'),
      new Event('cancel', { cancelable: true }),
    )
    expect(onclose).toHaveBeenCalledOnce()
  })

  // FR-ASSISTIVE-005
  it('treats a press and release outside as a cancel request', async () => {
    const { onclose } = setup()
    const dialog = screen.getByRole('dialog')
    await fireEvent(dialog, outsidePress('pointerdown'))
    await fireEvent(dialog, outsidePress('pointerup'))
    expect(onclose).toHaveBeenCalledOnce()
  })

  it('ignores a release outside that started on a control', async () => {
    const { onclose } = setup()
    const dialog = screen.getByRole('dialog')
    await fireEvent(
      screen.getByRole('button', { name: 'Cancel' }),
      outsidePress('pointerdown'),
    )
    await fireEvent(dialog, outsidePress('pointerup'))
    expect(onclose).not.toHaveBeenCalled()
  })

  // FR-ASSISTIVE-006
  it('stays open while busy when the owner keeps it', async () => {
    setup(true)
    const dialog = screen.getByRole('dialog')
    const request = new Event('cancel', { cancelable: true })
    await fireEvent(dialog, request)
    expect(request.defaultPrevented).toBe(true)
    expect(dialog).toHaveAttribute('open')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  // FR-ASSISTIVE-007
  it('returns focus to the opener when it unmounts', () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const { unmount } = setup()
    screen.getByRole('button', { name: 'Cancel' }).focus()

    unmount()
    expect(opener).toHaveFocus()
    opener.remove()
  })
})
