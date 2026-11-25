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

export function isRichTextEmpty(value: string): boolean {
  if (value.trim() === '') return true
  const container = document.createElement('div')
  container.innerHTML = value
  if (container.querySelector('hr, img')) return false
  return (container.textContent ?? '').trim() === ''
}

export function richTextToPlainText(value: string): string {
  if (!/<[a-z][\s\S]*>/i.test(value)) return value
  const container = document.createElement('div')
  container.innerHTML = value
  return (container.textContent ?? '').trim()
}
