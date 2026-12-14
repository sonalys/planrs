import { ClipboardContent } from '@/lib/editor/clipboardCommands'

export function linkCopyContent(
  href: string,
  formats: Record<string, string> = {},
): ClipboardContent {
  const link = document.createElement('a')
  link.href = href
  link.textContent = href
  const content = new ClipboardContent()
  content.setData('text/plain', href)
  content.setData('text/html', link.outerHTML)
  for (const [type, value] of Object.entries(formats)) {
    content.setData(type, value)
  }
  return content
}
