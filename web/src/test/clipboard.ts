import {
  ClipboardContent,
  PASTE_CATCHER_ATTRIBUTE,
  setClipboardAccess,
} from '@/lib/editor/clipboardCommands'

/** What a copy or cut put on a clipboard event, with the app's formats. */
export function copiedContent(data: DataTransfer): ClipboardContent {
  return ClipboardContent.fromDataTransfer(data)
}

/**
 * Stand in for the system clipboard while a test uses the copy and cut
 * shortcuts. Returns what was last written and the way to undo this.
 */
export function useTestClipboard(): {
  written: () => ClipboardContent | null
  /** How the image that went with the last write is read (FR-IMAGE-025). */
  writtenImage: () => (() => Promise<Blob>) | null
  restore: () => void
} {
  let content: ClipboardContent | null = null
  let image: (() => Promise<Blob>) | null = null
  setClipboardAccess({
    canWrite: () => true,
    write: (next) => {
      // Through the two formats that reach a real clipboard.
      const { plain, html } = next.wire()
      content = ClipboardContent.fromWire(plain, html)
      image = next.image
      return Promise.resolve()
    },
  })
  return {
    written: () => content,
    writtenImage: () => image,
    restore: () => setClipboardAccess(null),
  }
}

/**
 * Paste as a browser does that delivers no paste event (Firefox with
 * `dom.event.clipboardevents.enabled` off): it announces the paste with
 * `beforeinput` and then inserts the clipboard's HTML at the selection
 * itself. Returns the announcement, and whether the page had the paste land
 * in its catcher instead of where the caret was.
 */
export function browserPastes(
  target: Element,
  content: ClipboardContent,
): { announced: InputEvent; caught: boolean } {
  const announced = new InputEvent('beforeinput', {
    inputType: 'insertFromPaste',
    bubbles: true,
    cancelable: true,
  })
  target.dispatchEvent(announced)
  const catcher = document.querySelector(`[${PASTE_CATCHER_ATTRIBUTE}]`)
  if (!catcher) return { announced, caught: false }
  const { plain, html } = content.wire()
  if (html !== '') catcher.innerHTML = html
  else catcher.textContent = plain
  catcher.dispatchEvent(
    new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true }),
  )
  return { announced, caught: true }
}
