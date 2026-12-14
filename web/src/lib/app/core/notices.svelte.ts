import { untrack } from 'svelte'

export type NoticeTone = 'success' | 'warning' | 'error'

type NoticeSource = 'notice' | 'editor-error'

export interface Notice {
  id: number
  message: string
  tone: NoticeTone
  source: NoticeSource

  count: number

  leaving: boolean
}

export interface Announcement {
  id: number
  message: string
  urgent: boolean
}

export const NOTICE_DURATION_MS = 5000

export const NOTICE_LIMIT = 4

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
  notices = $state<Notice[]>([])

  announcement = $state<Announcement | null>(null)

  held = $state(false)

  get editorError(): string {
    return newest(this.notices, 'editor-error')?.message ?? ''
  }

  set editorError(message: string) {
    if (message) {
      pushNotice(message, 'error', 'editor-error')
      return
    }
    untrack(() => {
      for (const notice of this.notices) {
        if (notice.source === 'editor-error') dismissNotice(notice.id)
      }
    })
  }

  get editorNotice(): string {
    return newest(this.notices, 'notice')?.message ?? ''
  }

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

export function announceStatus(message: string): number {
  return announce(message, 'success')
}

export function clearStatus(id: number): void {
  if (id !== 0 && noticesState.announcement?.id === id)
    noticesState.announcement = null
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
    repeat.count += 1
    if (source === 'editor-error') repeat.source = source
    noticesState.notices = [...notices.filter((n) => n !== repeat), repeat]
    startCountdown(repeat.id)
    announce(message, tone)
    return
  }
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

export function clearNotices(): void {
  for (const id of countdowns.keys()) stopCountdown(id)
  for (const handle of exits.values()) clearTimeout(handle)
  exits.clear()
  noticesState.notices = []
  noticesState.announcement = null
}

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

export function releaseNotices(): void {
  if (!untrack(() => noticesState.held)) return
  noticesState.held = false
  for (const [id, countdown] of countdowns) runCountdown(id, countdown)
}
