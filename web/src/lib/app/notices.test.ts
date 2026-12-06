import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  announceStatus,
  clearNotices,
  clearStatus,
  dismissNotice,
  holdNotices,
  NOTICE_DURATION_MS,
  NOTICE_EXIT_MS,
  noticesState,
  releaseNotices,
  showError,
  showNotice,
  showWarning,
} from './notices.svelte'

/*
 * Requirements: FR-NOTICE in NoticeStack.spec.md. Every report is a notice of
 * its own in one queue, each leaves on a 5-second timer of its own that hover
 * and focus pause, and each new notice is announced.
 */

function shown(): string[] {
  return noticesState.notices
    .filter((notice) => !notice.leaving)
    .map((notice) => notice.message)
}

beforeEach(() => {
  vi.useFakeTimers()
  clearNotices()
})

afterEach(() => {
  releaseNotices()
  clearNotices()
  vi.useRealTimers()
  Reflect.deleteProperty(document, 'ariaNotify')
})

describe('stacking notices', () => {
  // FR-NOTICE-001
  it('keeps every message as a notice of its own, newest last', () => {
    showNotice('Duplicated 1 page.')
    showWarning('Some images were not copied.')
    showError('Could not upload “a.png”.')

    expect(shown()).toEqual([
      'Duplicated 1 page.',
      'Some images were not copied.',
      'Could not upload “a.png”.',
    ])
    expect(noticesState.editorNotice).toBe('Could not upload “a.png”.')
    expect(noticesState.noticeTone).toBe('error')
  })

  // FR-NOTICE-002
  it('shows four notices and lets the oldest go first', () => {
    noticesState.editorError = 'error 1'
    showNotice('notice 1')
    noticesState.editorError = 'error 2'
    showNotice('notice 2')

    showNotice('notice 3')

    expect(shown()).toEqual(['notice 1', 'error 2', 'notice 2', 'notice 3'])
    expect(noticesState.notices[0]).toMatchObject({
      message: 'error 1',
      leaving: true,
    })
  })

  // FR-NOTICE-003
  it('counts a repeated message, moves it last, and restarts its timer', () => {
    showWarning('Could not copy.')
    showNotice('Saved.')
    vi.advanceTimersByTime(3000)

    showWarning('Could not copy.')

    expect(shown()).toEqual(['Saved.', 'Could not copy.'])
    expect(noticesState.notices.at(-1)?.count).toBe(2)
    vi.advanceTimersByTime(NOTICE_DURATION_MS - 1)
    expect(shown()).toEqual(['Could not copy.'])
    vi.advanceTimersByTime(1)
    expect(shown()).toEqual([])
  })

  // FR-NOTICE-003
  it('keeps notices of the same text but another tone apart', () => {
    showWarning('Could not copy.')
    showError('Could not copy.')

    expect(shown()).toEqual(['Could not copy.', 'Could not copy.'])
  })
})

describe('dismissing notices', () => {
  // FR-NOTICE-009
  it('dismisses each notice 5 seconds after it was shown', () => {
    showNotice('first')
    vi.advanceTimersByTime(2000)
    showNotice('second')

    vi.advanceTimersByTime(3000)
    expect(shown()).toEqual(['second'])
    vi.advanceTimersByTime(2000)
    expect(shown()).toEqual([])
    expect(noticesState.editorNotice).toBe('')
  })

  // FR-NOTICE-008, FR-NOTICE-010
  it('plays the exit of a dismissed notice before removing it', () => {
    showNotice('first')
    showNotice('second')
    const [first] = noticesState.notices

    dismissNotice(first.id)

    expect(noticesState.notices[0].leaving).toBe(true)
    expect(shown()).toEqual(['second'])
    vi.advanceTimersByTime(NOTICE_EXIT_MS)
    expect(noticesState.notices.map((notice) => notice.message)).toEqual([
      'second',
    ])
  })

  // FR-NOTICE-009
  it('dismisses an error reported through editorError after 5 seconds too', () => {
    noticesState.editorError = 'Could not save the page.'

    vi.advanceTimersByTime(NOTICE_DURATION_MS - 1)
    expect(noticesState.editorError).toBe('Could not save the page.')
    vi.advanceTimersByTime(1)
    expect(noticesState.editorError).toBe('')
  })

  it('dismisses every editorError notice when it is assigned nothing', () => {
    noticesState.editorError = 'Could not save the page.'
    noticesState.editorError = 'Could not add “gamma”.'
    showNotice('Saved.')

    noticesState.editorError = ''

    expect(noticesState.editorError).toBe('')
    expect(shown()).toEqual(['Saved.'])
  })

  // FR-NOTICE-011
  it('pauses the timers and resumes them with the time left', () => {
    showNotice('first')
    vi.advanceTimersByTime(1000)

    holdNotices()
    vi.advanceTimersByTime(NOTICE_DURATION_MS * 5)
    expect(shown()).toEqual(['first'])
    showNotice('second')

    releaseNotices()
    vi.advanceTimersByTime(NOTICE_DURATION_MS - 1001)
    expect(shown()).toEqual(['first', 'second'])
    vi.advanceTimersByTime(1)
    expect(shown()).toEqual(['second'])
    vi.advanceTimersByTime(1000)
    expect(shown()).toEqual([])
  })

  // FR-NOTICE-012
  it('removes every notice at once when cleared', () => {
    noticesState.editorError = 'Could not save the page.'
    showNotice('Saved.')

    clearNotices()

    expect(noticesState.notices).toEqual([])
    vi.advanceTimersByTime(NOTICE_DURATION_MS)
    expect(noticesState.notices).toEqual([])
  })
})

describe('announcing notices', () => {
  // FR-NOTICE-016
  it('announces through ariaNotify, errors with high priority', () => {
    const ariaNotify = vi.fn()
    Object.defineProperty(document, 'ariaNotify', {
      value: ariaNotify,
      configurable: true,
    })

    showNotice('Saved.')
    noticesState.editorError = 'Could not save.'
    showNotice('Saved.')

    expect(ariaNotify.mock.calls).toEqual([
      ['Saved.', { priority: 'normal' }],
      ['Could not save.', { priority: 'high' }],
      ['Saved.', { priority: 'normal' }],
    ])
    expect(noticesState.announcement).toBeNull()
  })

  // FR-NOTICE-016
  it('hands each message to the live regions without ariaNotify', () => {
    showWarning('Some images were not copied.')
    const first = noticesState.announcement
    expect(first).toMatchObject({
      message: 'Some images were not copied.',
      urgent: false,
    })

    showWarning('Some images were not copied.')
    expect(noticesState.announcement?.id).not.toBe(first?.id)

    showError('Could not upload.')
    expect(noticesState.announcement).toMatchObject({
      message: 'Could not upload.',
      urgent: true,
    })
  })

  // FR-NOTICE-019
  it('says a status politely as no notice, and withdraws it only while it is the last', () => {
    const before = noticesState.notices.length
    const id = announceStatus('1 problem: x is unknown')
    expect(noticesState.announcement).toMatchObject({ id, message: '1 problem: x is unknown', urgent: false })
    expect(noticesState.notices).toHaveLength(before)
    clearStatus(id)
    expect(noticesState.announcement).toBeNull()
    const stale = announceStatus('Suggestions: 3')
    showWarning('Some images were not copied.')
    clearStatus(stale)
    expect(noticesState.announcement?.message).toBe('Some images were not copied.')
  })
})
