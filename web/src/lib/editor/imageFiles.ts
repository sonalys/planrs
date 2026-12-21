export function imageFilesOf(
  files: Iterable<File> | ArrayLike<File> | null | undefined,
): File[] {
  if (!files) return []
  return Array.from(files).filter((file) => file.type.startsWith('image/'))
}

export function transferImageFiles(transfer: DataTransfer | null): File[] {
  if (!transfer) return []
  const files = imageFilesOf(transfer.files)
  if (files.length > 0) return files
  return imageFilesOf(
    Array.from(transfer.items ?? [])
      .filter((item) => item.kind === 'file')
      .flatMap((item) => {
        const file = item.getAsFile()
        return file ? [file] : []
      }),
  )
}

export function carriesFiles(transfer: DataTransfer | null): boolean {
  if (!transfer) return false
  try {
    return Array.from(transfer.types).includes('Files')
  } catch {
    return false
  }
}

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

export function pickAnyFiles(onFiles: (files: File[]) => void): void {
  pickerInput?.remove()
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.hidden = true
  input.dataset.filePicker = ''
  const finish = (): void => {
    input.remove()
    if (pickerInput === input) pickerInput = null
  }
  input.addEventListener(
    'change',
    () => {
      const files = Array.from(input.files ?? [])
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
