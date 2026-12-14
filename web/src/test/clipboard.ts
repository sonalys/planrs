import {
  ClipboardContent,
  PASTE_CATCHER_ATTRIBUTE,
  setClipboardAccess,
} from '@/lib/editor/clipboardCommands'

export function copiedContent(data: DataTransfer): ClipboardContent {
  return ClipboardContent.fromDataTransfer(data)
}

export function useTestClipboard(): {
  written: () => ClipboardContent | null

  writtenImage: () => (() => Promise<Blob>) | null
  restore: () => void
} {
  let content: ClipboardContent | null = null
  let image: (() => Promise<Blob>) | null = null
  setClipboardAccess({
    canWrite: () => true,
    write: (next) => {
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
