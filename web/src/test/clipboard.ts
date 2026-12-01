import {
  ClipboardContent,
  setClipboardAccess,
} from '@/lib/editor/clipboardCommands'

/** What a copy or cut put on a clipboard event, with the app's formats. */
export function copiedContent(data: DataTransfer): ClipboardContent {
  return ClipboardContent.fromDataTransfer(data)
}

/**
 * Stand in for the system clipboard while a test uses the copy, cut, and
 * paste shortcuts. Returns what was last written and the way to undo this.
 */
export function useTestClipboard(): {
  written: () => ClipboardContent | null
  restore: () => void
} {
  let content: ClipboardContent | null = null
  setClipboardAccess({
    canWrite: () => true,
    write: (next) => {
      // Through the two formats that reach a real clipboard.
      const { plain, html } = next.wire()
      content = ClipboardContent.fromWire(plain, html)
      return Promise.resolve()
    },
    read: () => Promise.resolve(content),
  })
  return {
    written: () => content,
    restore: () => setClipboardAccess(null),
  }
}
