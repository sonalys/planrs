/**
 * Clipboard helpers shared by the editor and table cells.
 *
 * The async Clipboard API is preferred, but it is denied in a number of
 * embedded and non-secure contexts. These helpers fall back to the legacy
 * `execCommand('copy')` path and report failure to the caller instead of
 * depending on component state.
 */

export interface ClipboardContents {
  text: string
  html?: string
  custom?: Record<string, string>
}

export interface ClipboardReadResult {
  text: string
  html: string
  custom: Record<string, string>
}

export function copyTextFallback(text: string): void {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = document.execCommand('copy')
  textarea.remove()
  if (!copied) throw new Error('Copy failed')
}

function copyRichFallback(html: string): void {
  const host = document.createElement('div')
  host.contentEditable = 'true'
  host.style.position = 'fixed'
  host.style.top = '0'
  host.style.left = '-10000px'
  host.innerHTML = html
  document.body.appendChild(host)
  const selection = window.getSelection()
  const previous =
    selection && selection.rangeCount > 0
      ? selection.getRangeAt(0).cloneRange()
      : null
  const range = document.createRange()
  range.selectNodeContents(host)
  selection?.removeAllRanges()
  selection?.addRange(range)
  const copied = document.execCommand('copy')
  selection?.removeAllRanges()
  if (previous) selection?.addRange(previous)
  host.remove()
  if (!copied) throw new Error('Copy failed')
}

function clipboardItemEntries(
  contents: ClipboardContents,
  includeCustom: boolean,
): Record<string, Blob> {
  const entries: Record<string, Blob> = {
    'text/plain': new Blob([contents.text], { type: 'text/plain' }),
  }
  if (contents.html) {
    entries['text/html'] = new Blob([contents.html], { type: 'text/html' })
  }
  if (includeCustom) {
    for (const [type, value] of Object.entries(contents.custom ?? {})) {
      entries[type] = new Blob([value], { type })
    }
  }
  return entries
}

export async function writeClipboardContents(
  contents: ClipboardContents,
): Promise<boolean> {
  const hasCustom = Object.keys(contents.custom ?? {}).length > 0
  try {
    if (
      (contents.html || hasCustom) &&
      navigator.clipboard?.write &&
      typeof ClipboardItem !== 'undefined'
    ) {
      try {
        await navigator.clipboard.write([
          new ClipboardItem(clipboardItemEntries(contents, true)),
        ])
      } catch (error) {
        if (!hasCustom) throw error
        // Some browsers reject unknown MIME types. Keep the standard
        // flavours and fall back to the in-memory cell snapshot.
        await navigator.clipboard.write([
          new ClipboardItem(clipboardItemEntries(contents, false)),
        ])
      }
      return true
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(contents.text)
      return true
    }
  } catch {
    // Fall through to the legacy path when the async clipboard API is
    // unavailable or denied.
  }
  try {
    if (contents.html) copyRichFallback(contents.html)
    else copyTextFallback(contents.text)
    return true
  } catch {
    return false
  }
}

export async function readClipboardContents(): Promise<ClipboardReadResult | null> {
  const clipboard = navigator.clipboard
  if (clipboard?.read) {
    try {
      const items = await clipboard.read()
      for (const item of items) {
        const result: ClipboardReadResult = {
          text: '',
          html: '',
          custom: {},
        }
        for (const type of item.types) {
          const custom = type.startsWith('application/x-planrs')
          if (!type.startsWith('text/') && !custom) continue
          try {
            const text = await (await item.getType(type)).text()
            if (type === 'text/plain') result.text = text
            else if (type === 'text/html') result.html = text
            else result.custom[type] = text
          } catch {
            // Ignore flavours the browser cannot materialize.
          }
        }
        if (
          result.text !== '' ||
          result.html !== '' ||
          Object.keys(result.custom).length > 0
        ) {
          return result
        }
      }
      // The clipboard was readable but held no text-like content. Do not
      // fall back to a stale in-memory snapshot in that case.
      return { text: '', html: '', custom: {} }
    } catch {
      // Permission denied or unavailable; try the text-only read below.
    }
  }
  if (clipboard?.readText) {
    try {
      return { text: await clipboard.readText(), html: '', custom: {} }
    } catch {
      // Clipboard access is blocked.
    }
  }
  return null
}
