/**
 * The notices shown in the bottom right corner (FR-NOTICE in
 * `NoticeStack.spec.md`). Every report becomes a notice of its own in one
 * queue, oldest first, which `NoticeStack.svelte` draws.
 */

import { untrack } from 'svelte'

export type NoticeTone = 'success' | 'warning' | 'error'

/**
 * How a notice was reported: through `showNotice` and its siblings, or by
 * assigning `noticesState.editorError`, which reads it back.
 */
type NoticeSource = 'notice' | 'editor-error'

export interface Notice {
  id: number
  message: string
  tone: NoticeTone
  source: NoticeSource
  /** How many times the message was reported while shown (FR-NOTICE-003). */
  count: number
  /** Fading out: gone for everything but the stack's exit (FR-NOTICE-008). */
  leaving: boolean
}

/** One message for the live-region fallback of `ariaNotify` (FR-NOTICE-016). */
export interface Announcement {
  id: number
  message: string
  urgent: boolean
}

/** How long a notice stays (FR-NOTICE-009). */
export const NOTICE_DURATION_MS = 5000
/** The most notices shown at once (FR-NOTICE-002). */
export const NOTICE_LIMIT = 4
/** The exit of `.notice-item[data-leaving]` in app.css (FR-NOTICE-008). */
export const NOTICE_EXIT_MS = 200

function newest(
  notices: Notice[],
  source: NoticeSource,
  tone?: NoticeTone,
): Notice | undefined {
  return notices.findLast(
    (notice) =>
      !notice.leaving &&
      notice.source === source &&
      (tone === undefined || notice.tone === tone),
  )
}

class NoticesState {
  /** Every notice, oldest first, including those fading out. */
  notices = $state<Notice[]>([])
  /** The latest message for the live regions when `ariaNotify` is missing. */
  announcement = $state<Announcement | null>(null)
  /** The timers are paused (FR-NOTICE-011), and so are the rings (FR-NOTICE-013). */
  held = $state(false)

  /**
   * The newest error reported here, or '' when there is none. Assigning a
   * message shows it as an error notice; assigning '' dismisses them all.
   */
  get editorError(): string {
    return newest(this.notices, 'editor-error')?.message ?? ''
  }

  set editorError(message: string) {
    if (message) {
      pushNotice(message, 'error', 'editor-error')
      return
    }
    // A caller inside an effect must not come to depend on the notices.
    untrack(() => {
      for (const notice of this.notices) {
        if (notice.source === 'editor-error') dismissNotice(notice.id)
      }
    })
  }

  /** The newest `showNotice` message, or '' when there is none. */
  get editorNotice(): string {
    return newest(this.notices, 'notice')?.message ?? ''
  }

  /** The newest `showNotice` tone; success when there is none. */
  get noticeTone(): NoticeTone {
    return newest(this.notices, 'notice')?.tone ?? 'success'
  }
}

export const noticesState = new NoticesState()

interface Countdown {
  handle: ReturnType<typeof setTimeout> | null
  remaining: number
  startedAt: number
}

const countdowns = new Map<number, Countdown>()
const exits = new Map<number, ReturnType<typeof setTimeout>>()
let lastNoticeId = 0
let lastAnnouncementId = 0

function runCountdown(id: number, countdown: Countdown): void {
  countdown.startedAt = Date.now()
  countdown.handle = setTimeout(() => dismissNotice(id), countdown.remaining)
}

function startCountdown(id: number): void {
  stopCountdown(id)
  const countdown: Countdown = {
    handle: null,
    remaining: NOTICE_DURATION_MS,
    startedAt: 0,
  }
  countdowns.set(id, countdown)
  if (!untrack(() => noticesState.held)) runCountdown(id, countdown)
}

function stopCountdown(id: number): void {
  const countdown = countdowns.get(id)
  if (countdown?.handle) clearTimeout(countdown.handle)
  countdowns.delete(id)
}

type AriaNotify = (
  message: string,
  options?: { priority?: 'normal' | 'high' },
) => void

// FR-NOTICE-016: only the message is announced, never the Dismiss button.
// The fallback's id, or 0 when `ariaNotify` said it (nothing left to clear).
function announce(message: string, tone: NoticeTone): number {
  if (typeof document === 'undefined') return 0
  const urgent = tone === 'error'
  const notify = (document as Document & { ariaNotify?: AriaNotify }).ariaNotify
  if (typeof notify === 'function') {
    notify.call(document, message, { priority: urgent ? 'high' : 'normal' })
    return 0
  }
  lastAnnouncementId += 1
  noticesState.announcement = { id: lastAnnouncementId, message, urgent }
  return lastAnnouncementId
}

/**
 * FR-NOTICE-019: a status said politely through the page's one polite
 * region (or `ariaNotify`), shown as no notice: a field's problems once the
 * writer leaves it, a list of suggestions opening. Its id, for `clearStatus`.
 */
export function announceStatus(message: string): number {
  return announce(message, 'success')
}

/**
 * FR-NOTICE-019: the status `id` taken out of the region while it is still
 * the one said, so a problem since fixed is not found later reading the page.
 */
export function clearStatus(id: number): void {
  if (id !== 0 && noticesState.announcement?.id === id) noticesState.announcement = null
}

function pushNotice(message: string, tone: NoticeTone, source: NoticeSource) {
  untrack(() => addNotice(message, tone, source))
}

function addNotice(message: string, tone: NoticeTone, source: NoticeSource) {
  const notices = noticesState.notices
  const repeat = notices.findLast(
    (n) => !n.leaving && n.message === message && n.tone === tone,
  )
  if (repeat) {
    // FR-NOTICE-003: one notice, moved to the bottom, with a count.
    repeat.count += 1
    if (source === 'editor-error') repeat.source = source
    noticesState.notices = [...notices.filter((n) => n !== repeat), repeat]
    startCountdown(repeat.id)
    announce(message, tone)
    return
  }

  // FR-NOTICE-002: the oldest notice gives way.
  const shown = notices.filter((n) => !n.leaving)
  if (shown.length >= NOTICE_LIMIT) dismissNotice(shown[0].id)

  const id = ++lastNoticeId
  noticesState.notices.push({
    id,
    message,
    tone,
    source,
    count: 1,
    leaving: false,
  })
  startCountdown(id)
  announce(message, tone)
}

export function showNotice(message: string, tone: NoticeTone = 'success') {
  pushNotice(message, tone, 'notice')
}

export function showWarning(message: string): void {
  showNotice(message, 'warning')
}

export function showError(message: string): void {
  showNotice(message, 'error')
}

/** Plays one notice's exit, then removes it (FR-NOTICE-008, FR-NOTICE-010). */
export function dismissNotice(id: number): void {
  const notice = untrack(() => noticesState.notices.find((n) => n.id === id))
  if (!notice || notice.leaving) return
  stopCountdown(id)
  notice.leaving = true
  exits.set(
    id,
    setTimeout(() => {
      exits.delete(id)
      noticesState.notices = noticesState.notices.filter((n) => n.id !== id)
    }, NOTICE_EXIT_MS),
  )
}

/** Removes every notice at once, as when another page opens (FR-NOTICE-012). */
export function clearNotices(): void {
  for (const id of countdowns.keys()) stopCountdown(id)
  for (const handle of exits.values()) clearTimeout(handle)
  exits.clear()
  noticesState.notices = []
  noticesState.announcement = null
}

/** Pauses every notice's timer (FR-NOTICE-011). */
export function holdNotices(): void {
  if (untrack(() => noticesState.held)) return
  noticesState.held = true
  const now = Date.now()
  for (const countdown of countdowns.values()) {
    if (!countdown.handle) continue
    clearTimeout(countdown.handle)
    countdown.handle = null
    countdown.remaining = Math.max(
      0,
      countdown.remaining - (now - countdown.startedAt),
    )
  }
}

/** Resumes each paused timer with the time it had left (FR-NOTICE-011). */
export function releaseNotices(): void {
  if (!untrack(() => noticesState.held)) return
  noticesState.held = false
  for (const [id, countdown] of countdowns) runCountdown(id, countdown)
}
