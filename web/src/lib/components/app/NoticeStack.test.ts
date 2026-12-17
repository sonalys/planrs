import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearNotices,
  NOTICE_DURATION_MS,
  NOTICE_EXIT_MS,
  noticesState,
  showError,
  showNotice,
  showWarning,
} from '@/lib/app/core/notices.svelte'
import NoticeStackHarness from '@/test/NoticeStackHarness.svelte'

function region(): HTMLElement {
  return screen.getByRole('region', { name: 'Notifications' })
}

function items(): HTMLElement[] {
  return within(region())
    .queryAllByRole('listitem')
    .filter((item) => !item.hasAttribute('data-leaving'))
}

function dismissButtons(): HTMLButtonElement[] {
  return items().map(
    (item) =>
      within(item).getByRole('button', {
        name: 'Dismiss',
      }) as HTMLButtonElement,
  )
}

async function settle(): Promise<void> {
  await tick()
  await tick()
}

beforeEach(() => {
  vi.useFakeTimers()
  clearNotices()
})

afterEach(() => {
  clearNotices()
  vi.useRealTimers()
})

describe('NoticeStack', () => {
  it('lists each notice in one named region with its tone in words', async () => {
    render(NoticeStackHarness, { initialBootError: 'WASM failed to load' })
    showNotice('Duplicated 1 page.')
    showWarning('Some images were not copied.')
    await settle()

    expect(
      items().map((item) => item.textContent?.replace(/\s+/g, ' ').trim()),
    ).toEqual([
      'Error: WASM failed to load',
      'Success: Duplicated 1 page.',
      'Warning: Some images were not copied.',
    ])
    expect(items().map((item) => item.dataset.tone)).toEqual([
      'error',
      'success',
      'warning',
    ])
  })
  it('shows how many times a message was reported', async () => {
    render(NoticeStackHarness)
    showWarning('Could not copy.')
    showWarning('Could not copy.')
    showWarning('Could not copy.')
    await settle()

    expect(items()).toHaveLength(1)
    expect(within(items()[0]).getByText('×3')).toHaveAttribute(
      'aria-hidden',
      'true',
    )
    expect(items()[0]).toHaveTextContent('reported 3 times')
  })
  it('rings the Dismiss button of every notice but the startup error', async () => {
    render(NoticeStackHarness, { initialBootError: 'WASM failed to load' })
    showWarning('Could not copy.')
    await settle()
    const ring = () => items()[1].querySelector('.notice-ring')

    expect(items()[0].querySelector('.notice-ring')).toBeNull()
    const first = ring()
    expect(first).not.toBeNull()
    expect(region().style.getPropertyValue('--notice-duration')).toBe(
      `${NOTICE_DURATION_MS}ms`,
    )

    showWarning('Could not copy.')
    await settle()
    expect(ring()).not.toBeNull()
    expect(ring()).not.toBe(first)
  })
  it('dismisses only the notice whose button was pressed', async () => {
    render(NoticeStackHarness, { initialBootError: 'WASM failed to load' })
    noticesState.editorError = 'Could not save the page.'
    showNotice('Saved.')
    await settle()

    await fireEvent.click(dismissButtons()[1])
    await settle()

    expect(noticesState.editorError).toBe('')
    expect(items().map((item) => item.dataset.tone)).toEqual([
      'error',
      'success',
    ])
    vi.advanceTimersByTime(NOTICE_EXIT_MS)
    await settle()
    expect(within(region()).queryByText('Could not save the page.')).toBeNull()

    await fireEvent.click(dismissButtons()[0])
    await settle()
    expect(screen.getByTestId('boot-error')).toHaveTextContent('')
    expect(within(region()).queryByText('WASM failed to load')).toBeNull()
  })
  it('leaves focus where it was when a notice appears', async () => {
    render(NoticeStackHarness)
    const title = screen.getByLabelText('Page title')
    title.focus()

    showError('Could not upload.')
    await settle()

    expect(items()).toHaveLength(1)
    expect(document.activeElement).toBe(title)
  })
  it('hands focus to the next notice, then back to where it came from', async () => {
    render(NoticeStackHarness)
    noticesState.editorError = 'first'
    noticesState.editorError = 'second'
    await settle()
    const title = screen.getByLabelText('Page title')
    title.focus()
    dismissButtons()[0].focus()

    await fireEvent.click(dismissButtons()[0])
    await settle()
    expect(document.activeElement).toBe(dismissButtons()[0])
    expect(items()[0]).toHaveTextContent('second')

    await fireEvent.click(dismissButtons()[0])
    await settle()
    expect(document.activeElement).toBe(title)
  })
  it('hands focus on when the limit pushes the focused notice out', async () => {
    render(NoticeStackHarness)
    for (const n of [1, 2, 3, 4]) showNotice(`notice ${n}`)
    await settle()
    dismissButtons()[0].focus()

    showNotice('notice 5')
    await settle()

    expect(items()[0]).toHaveTextContent('notice 2')
    expect(document.activeElement).toBe(dismissButtons()[0])
  })
  it('hands focus on when editorError is cleared', async () => {
    render(NoticeStackHarness)
    noticesState.editorError = 'Could not save the page.'
    showNotice('Saved.')
    await settle()
    dismissButtons()[0].focus()

    noticesState.editorError = ''
    await settle()

    expect(items()).toHaveLength(1)
    expect(document.activeElement).toBe(dismissButtons()[0])
    expect(items()[0]).toHaveTextContent('Saved.')
  })
  it('holds the timers while focus is inside the stack', async () => {
    render(NoticeStackHarness)
    const title = screen.getByLabelText('Page title')
    showNotice('Saved.')
    await settle()

    dismissButtons()[0].focus()
    vi.advanceTimersByTime(NOTICE_DURATION_MS * 3)
    await settle()
    expect(items()).toHaveLength(1)
    expect(region()).toHaveAttribute('data-held')

    title.focus()
    await settle()
    expect(region()).not.toHaveAttribute('data-held')
    vi.advanceTimersByTime(NOTICE_DURATION_MS)
    await settle()
    expect(items()).toHaveLength(0)
  })
  it('holds the timers while the pointer is over a notice', async () => {
    render(NoticeStackHarness)
    showNotice('Saved.')
    await settle()

    await fireEvent.pointerOver(items()[0])
    vi.advanceTimersByTime(NOTICE_DURATION_MS * 3)
    await settle()
    expect(items()).toHaveLength(1)

    await fireEvent.pointerOver(screen.getByLabelText('Page title'))
    vi.advanceTimersByTime(NOTICE_DURATION_MS)
    await settle()
    expect(items()).toHaveLength(0)
    showNotice('Saved again.')
    await settle()
    await fireEvent.pointerOver(items()[0])
    expect(region()).toHaveAttribute('data-held')
    await fireEvent.pointerOut(document.documentElement, {
      relatedTarget: null,
    })
    await settle()
    expect(region()).not.toHaveAttribute('data-held')
  })
  it('puts each message in a live region when ariaNotify is missing', async () => {
    render(NoticeStackHarness)
    showNotice('Saved.')
    await settle()
    expect(screen.getByRole('status')).toHaveTextContent('Saved.')

    showError('Could not upload.')
    await settle()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not upload.')
    expect(screen.getByRole('status')).toHaveTextContent('')
  })
  it('shows a standing update notice with Update and Dismiss that survives navigation clears', async () => {
    const onUpdate = vi.fn()
    render(NoticeStackHarness, {
      initialUpdateAvailable: true,
      onUpdate,
    })
    const title = screen.getByLabelText('Page title')
    title.focus()
    await settle()

    expect(items()).toHaveLength(1)
    const updateItem = items()[0]
    expect(updateItem.dataset.tone).toBe('info')
    expect(updateItem).toHaveTextContent(
      'A new version of planrs is available.',
    )
    expect(updateItem.querySelector('.notice-ring')).toBeNull()
    expect(document.activeElement).toBe(title)
    expect(screen.getByRole('status')).toHaveTextContent(
      'A new version of planrs is available.',
    )
    expect(screen.getByRole('status')).not.toHaveTextContent('Update')
    expect(screen.getByRole('status')).not.toHaveTextContent('Dismiss')
    showNotice('Saved.')
    await settle()
    expect(items()).toHaveLength(2)
    vi.advanceTimersByTime(NOTICE_DURATION_MS * 3)
    await settle()
    expect(items()).toHaveLength(1)
    clearNotices()
    await settle()
    expect(items()).toHaveLength(1)

    const updateButton = within(items()[0]).getByRole('button', {
      name: 'Update',
    })
    expect(updateButton).toHaveAttribute('type', 'button')
    await fireEvent.click(updateButton)
    expect(onUpdate).toHaveBeenCalledOnce()
    title.focus()
    dismissButtons()[0].focus()
    await fireEvent.click(dismissButtons()[0])
    await settle()
    expect(items()).toHaveLength(0)
    expect(screen.getByTestId('update-available')).toHaveTextContent('no')
    expect(document.activeElement).toBe(title)
  })
  it('shows a non-blocking notification prompt with Enable and Dismiss without stealing focus', async () => {
    const onEnableNotifications = vi.fn()
    render(NoticeStackHarness, {
      initialNotificationPromptAvailable: true,
      onEnableNotifications,
    })
    const title = screen.getByLabelText('Page title')
    title.focus()
    await settle()

    expect(items()).toHaveLength(1)
    expect(items()[0]).toHaveTextContent(
      'Enable notifications for mentions, replies, and due tasks?',
    )
    expect(document.activeElement).toBe(title)
    expect(screen.getByRole('status')).toHaveTextContent('Actions available.')

    const enableButton = within(items()[0]).getByRole('button', {
      name: 'Enable',
    })
    await fireEvent.click(enableButton)
    expect(onEnableNotifications).toHaveBeenCalledOnce()

    await fireEvent.click(dismissButtons()[0])
    await settle()
    expect(items()).toHaveLength(0)
    expect(screen.getByTestId('notification-prompt')).toHaveTextContent('no')
  })
  it('shows a standing Android APK update banner with live status announcement and action controls', async () => {
    const onAndroidUpdate = vi.fn()
    render(NoticeStackHarness, {
      initialAndroidUpdateAvailable: true,
      androidUpdateMessage: 'Android app update v0.2.0 is available.',
      androidUpdateActionLabel: 'Update',
      onAndroidUpdate,
    })
    await settle()

    expect(items()).toHaveLength(1)
    expect(items()[0]).toHaveTextContent(
      'Android app update v0.2.0 is available.',
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Android app update v0.2.0 is available. Actions available.',
    )

    const updateButton = within(items()[0]).getByRole('button', {
      name: 'Update',
    })
    await fireEvent.click(updateButton)
    expect(onAndroidUpdate).toHaveBeenCalledOnce()

    await fireEvent.click(dismissButtons()[0])
    await settle()
    expect(items()).toHaveLength(0)
    expect(screen.getByTestId('android-update-available')).toHaveTextContent(
      'no',
    )
  })
})
