class NoticesState {
  editorError = $state('')
  editorNotice = $state('')
  noticeTone = $state<'success' | 'warning' | 'error'>('success')
  noticeTimer: ReturnType<typeof setTimeout> | null = null
}

export const noticesState = new NoticesState()

export function showNotice(
  message: string,
  tone: 'success' | 'warning' | 'error' = 'success',
): void {
  noticesState.editorNotice = message
  noticesState.noticeTone = tone
  if (noticesState.noticeTimer) clearTimeout(noticesState.noticeTimer)
  noticesState.noticeTimer = setTimeout(() => {
    noticesState.editorNotice = ''
    noticesState.noticeTone = 'success'
    noticesState.noticeTimer = null
  }, 4000)
}

export function showWarning(message: string): void {
  showNotice(message, 'warning')
}

export function showError(message: string): void {
  showNotice(message, 'error')
}
