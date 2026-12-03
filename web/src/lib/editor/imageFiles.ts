/**
 * Image files a paste, a drop, or the file picker hands the page
 * (FR-IMAGE-001–FR-IMAGE-004).
 */

/** FR-IMAGE-004: an image file is one whose media type starts with `image/`. */
export function imageFilesOf(
  files: Iterable<File> | ArrayLike<File> | null | undefined,
): File[] {
  if (!files) return []
  return Array.from(files).filter((file) => file.type.startsWith('image/'))
}

/** The image files a clipboard or a drop carries, in their order. */
export function transferImageFiles(transfer: DataTransfer | null): File[] {
  if (!transfer) return []
  const files = imageFilesOf(transfer.files)
  if (files.length > 0) return files
  // Some browsers list a pasted file only among the items.
  return imageFilesOf(
    Array.from(transfer.items ?? [])
      .filter((item) => item.kind === 'file')
      .flatMap((item) => {
        const file = item.getAsFile()
        return file ? [file] : []
      }),
  )
}

/** Whether a drag carries files from outside the page. */
export function carriesFiles(transfer: DataTransfer | null): boolean {
  if (!transfer) return false
  try {
    return Array.from(transfer.types).includes('Files')
  } catch {
    return false
  }
}

/**
 * FR-IMAGE-051: how many image files a drag over the page carries. While the
 * drag is under way the browser shows each file's kind and media type but
 * not the file, so the count is taken from those. When it tells no types,
 * every file counts as an image; when it lists no files, there is one.
 */
export function draggedImageCount(transfer: DataTransfer | null): number {
  if (!carriesFiles(transfer)) return 0
  const files = Array.from(transfer?.items ?? []).filter(
    (item) => item.kind === 'file',
  )
  if (files.length === 0) return 1
  if (files.every((item) => item.type === '')) return files.length
  return files.filter((item) => item.type.startsWith('image/')).length
}

let pickerInput: HTMLInputElement | null = null

/**
 * FR-IMAGE-001: open the system file picker for image files. Call it while
 * the user's key press or click is being handled, or the browser refuses to
 * open the picker. Cancelling it calls nothing.
 */
export function pickImageFiles(onFiles: (files: File[]) => void): void {
  pickerInput?.remove()
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.multiple = true
  input.hidden = true
  input.dataset.imagePicker = ''
  const finish = (): void => {
    input.remove()
    if (pickerInput === input) pickerInput = null
  }
  input.addEventListener(
    'change',
    () => {
      const files = imageFilesOf(input.files)
      finish()
      if (files.length > 0) onFiles(files)
    },
    { once: true },
  )
  input.addEventListener('cancel', finish, { once: true })
  document.body.append(input)
  pickerInput = input
  input.click()
}
