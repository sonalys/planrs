function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function normalizeRichText(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') return ''
  if (/<[a-z][\s\S]*>/i.test(trimmed)) return value
  return trimmed
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replaceAll('\n', '<br>')}</p>`)
    .join('')
}

/**
 * Parse stored HTML to read it, never to show it. A stored value is not
 * trusted (another writer, an import, or a paste may have put it there), and
 * an element of the live document would load its media and run its handlers
 * even while detached. A parsed document does neither.
 */
export function inertHtml(value: string): HTMLElement {
  return new DOMParser().parseFromString(value, 'text/html').body
}

export function isRichTextEmpty(value: string): boolean {
  if (value.trim() === '') return true
  const container = inertHtml(value)
  if (container.querySelector('hr, img')) return false
  return (container.textContent ?? '').trim() === ''
}

export function richTextToPlainText(value: string): string {
  if (!/<[a-z][\s\S]*>/i.test(value)) return value
  return (inertHtml(value).textContent ?? '').trim()
}

/**
 * Enter without Shift/Ctrl/Meta/Alt is a submit/advance key. Shift+Enter must
 * keep falling through to the editor so it inserts a hard break instead of
 * submitting.
 */
export function isPlainEnter(
  event: Pick<
    KeyboardEvent,
    'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'
  >,
): boolean {
  return (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  )
}
