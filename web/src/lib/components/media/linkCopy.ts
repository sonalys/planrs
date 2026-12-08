import { ClipboardContent } from '@/lib/editor/clipboardCommands'

/**
 * What copying a link puts on the clipboard (FR-LINK-047, FR-LINK-049): its
 * address as plain text and as an HTML link, with the app's own `formats`,
 * such as a link block with its preview and layout (FR-LINK-031).
 */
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
