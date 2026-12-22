import { cleanup, fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newDocumentId } from '@/lib/models/ids'
import BlobPickerDialog, {
  type BlobPickerOption,
} from './BlobPickerDialog.svelte'

const createdUrls: string[] = []
const revokedUrls: string[] = []

function makeOption(
  overrides: Partial<BlobPickerOption> = {},
): BlobPickerOption {
  return {
    id: newDocumentId(),
    name: 'Architecture.png',
    media_type: 'image/png',
    size: 2048,
    created_at: '2026-06-01T12:00:00Z',
    queued: false,
    queueStatus: null,
    ...overrides,
  }
}

beforeEach(() => {
  createdUrls.length = 0
  revokedUrls.length = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:picker/${createdUrls.length + 1}`
    createdUrls.push(url)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    revokedUrls.push(url)
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'image' as const,
    items: [] as BlobPickerOption[],
    query: '',
    loading: false,
    loadingMore: false,
    hasMore: false,
    offlineMode: false,
    error: null as string | null,
    onQueryChange: vi.fn(),
    onLoadMore: vi.fn(),
    onRetry: vi.fn(),
    onSelect: vi.fn(),
    onUploadFiles: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  }
}

describe('BlobPickerDialog', () => {
  it('renders an image grid, captures thumbnail dimensions on load, and selects on click', async () => {
    const item = makeOption({
      name: 'Hero Banner.png',
      media_type: 'image/png',
    })
    const onSelect = vi.fn()
    const { container } = render(
      BlobPickerDialog,
      baseProps({ items: [item], onSelect }),
    )

    expect(
      screen.getByRole('heading', { level: 1, name: 'Insert image' }),
    ).toBeTruthy()
    const search = screen.getByLabelText('Search uploaded images')
    expect(search).toBeTruthy()

    const img = container.querySelector<HTMLImageElement>(
      'img.blob-picker-tile-img',
    )
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe(`/api/blobs/${item.id}`)
    Object.defineProperty(img, 'naturalWidth', {
      value: 800,
      configurable: true,
    })
    Object.defineProperty(img, 'naturalHeight', {
      value: 600,
      configurable: true,
    })
    if (img) await fireEvent.load(img)

    const button = container.querySelector<HTMLButtonElement>(
      `button[data-blob="${item.id}"]`,
    )
    expect(button).not.toBeNull()
    if (button) await fireEvent.click(button)

    expect(onSelect).toHaveBeenCalledWith(item, { width: 800, height: 600 })
  })
  it('replaces a broken image thumbnail with a clean placeholder', async () => {
    const item = makeOption({ name: 'Broken.png' })
    const { container } = render(BlobPickerDialog, baseProps({ items: [item] }))

    const img = container.querySelector<HTMLImageElement>(
      'img.blob-picker-tile-img',
    )
    expect(img).not.toBeNull()
    if (img) await fireEvent.error(img)

    expect(container.querySelector('img.blob-picker-tile-img')).toBeNull()
    expect(
      container.querySelector('.blob-picker-tile-placeholder'),
    ).not.toBeNull()
  })
  it('renders file rows with category, extension badge, queued status, and image thumbnails', async () => {
    const pdf = makeOption({
      name: 'Quarterly Budget.pdf',
      media_type: 'application/pdf',
      size: 15_360,
      queued: true,
      queueStatus: 'waiting',
    })
    const img = makeOption({
      name: 'Chart.png',
      media_type: 'image/png',
      size: 4096,
    })
    const onSelect = vi.fn()
    const { container } = render(
      BlobPickerDialog,
      baseProps({ mode: 'file', items: [pdf, img], onSelect }),
    )

    expect(
      screen.getByRole('heading', { level: 1, name: 'Insert file' }),
    ).toBeTruthy()
    expect(screen.getByText('Quarterly Budget.pdf')).toBeTruthy()
    expect(container.querySelector('.blob-picker-row-ext')?.textContent).toBe(
      'PDF',
    )
    expect(screen.getByText('Waiting to upload')).toBeTruthy()
    expect(container.querySelector('img.blob-picker-row-thumb')).not.toBeNull()

    const pdfBtn = container.querySelector<HTMLButtonElement>(
      `button[data-blob="${pdf.id}"]`,
    )
    if (pdfBtn) await fireEvent.click(pdfBtn)
    expect(onSelect).toHaveBeenCalledWith(pdf, null)
  })
  it('ignores Enter during IME composition and submits immediately on plain Enter', async () => {
    const onQueryChange = vi.fn()
    render(BlobPickerDialog, baseProps({ query: 'plan', onQueryChange }))

    const search = screen.getByLabelText('Search uploaded images')
    await fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(onQueryChange).not.toHaveBeenCalled()

    await fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 })
    expect(onQueryChange).not.toHaveBeenCalled()

    await fireEvent.keyDown(search, { key: 'Enter', isComposing: false })
    expect(onQueryChange).toHaveBeenCalledWith('plan', true)
  })
  it('shows offline banner, retryable errors, clear search, and Load more controls', async () => {
    const onQueryChange = vi.fn()
    const onRetry = vi.fn()
    const onLoadMore = vi.fn()
    const { rerender } = render(
      BlobPickerDialog,
      baseProps({
        query: 'missing',
        offlineMode: true,
        error: 'Could not load your uploads.',
        onQueryChange,
        onRetry,
        onLoadMore,
      }),
    )

    expect(screen.getByRole('status').textContent).toContain('Offline')
    expect(screen.getByRole('alert').textContent).toContain(
      'Could not load your uploads.',
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    await fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(onQueryChange).toHaveBeenCalledWith('', true)

    await rerender(
      baseProps({
        items: [makeOption()],
        hasMore: true,
        onQueryChange,
        onRetry,
        onLoadMore,
      }),
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(onLoadMore).toHaveBeenCalledTimes(1)
  })
  it('triggers system file picker on Upload new and forwards dropped files', async () => {
    const onUploadFiles = vi.fn()
    const onClose = vi.fn()
    const clickSpy = vi
      .spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementation(() => {})
    const { container } = render(
      BlobPickerDialog,
      baseProps({ mode: 'file', onUploadFiles, onClose }),
    )

    await fireEvent.click(screen.getByRole('button', { name: 'Upload new' }))
    expect(clickSpy).toHaveBeenCalledTimes(1)
    const input = container.querySelector<HTMLInputElement>(
      'input[data-file-picker]',
    )
    expect(input).not.toBeNull()
    expect(input?.getAttribute('accept')).toBeNull()

    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    if (input) await fireEvent.change(input)
    expect(onUploadFiles).toHaveBeenCalledWith([file])

    const dialog = container.querySelector('dialog')
    expect(dialog).not.toBeNull()
    const dropped = new File(['world'], 'dropped.pdf', {
      type: 'application/pdf',
    })
    if (dialog) {
      await fireEvent.drop(dialog, {
        dataTransfer: { types: ['Files'], files: [dropped] },
      })
    }
    expect(onUploadFiles).toHaveBeenLastCalledWith([dropped])

    await fireEvent.click(
      screen.getByRole('button', { name: 'Close insert file dialog' }),
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('loads local preview URLs when offline and revokes them on unmount', async () => {
    const item = makeOption({ name: 'Local.png', media_type: 'image/png' })
    const readLocalPreview = vi.fn(
      async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
    )
    const { container, unmount } = render(
      BlobPickerDialog,
      baseProps({
        items: [item],
        offlineMode: true,
        readLocalPreview,
      }),
    )

    await vi.waitFor(() => {
      const img = container.querySelector<HTMLImageElement>(
        'img.blob-picker-tile-img',
      )
      expect(img?.getAttribute('src')).toBe('blob:picker/1')
    })
    expect(readLocalPreview).toHaveBeenCalledWith(item.id, false)

    unmount()
    expect(revokedUrls).toEqual(['blob:picker/1'])
  })
  it('keeps in-flight local previews alive when items change mid-read', async () => {
    const first = makeOption({ name: 'First.png', media_type: 'image/png' })
    const second = makeOption({ name: 'Second.png', media_type: 'image/png' })
    let resolveFirst: (blob: Blob | null) => void = () => {}
    const readLocalPreview = vi.fn((id: string) =>
      id === first.id
        ? new Promise<Blob | null>((resolve) => {
            resolveFirst = resolve
          })
        : Promise.resolve(
            new Blob([new Uint8Array([4, 5])], { type: 'image/png' }),
          ),
    )

    const { container, rerender } = render(
      BlobPickerDialog,
      baseProps({
        items: [first],
        offlineMode: true,
        readLocalPreview,
      }),
    )
    expect(readLocalPreview).toHaveBeenCalledWith(first.id, false)
    await rerender(
      baseProps({
        items: [first, second],
        offlineMode: true,
        readLocalPreview,
      }),
    )
    resolveFirst(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }))

    await vi.waitFor(() => {
      const imgs = container.querySelectorAll<HTMLImageElement>(
        'img.blob-picker-tile-img',
      )
      expect(imgs).toHaveLength(2)
    })
  })
  it('manages roving tabindex, spatial arrow keys, separate upload errors, and stops drag propagation', async () => {
    const a = makeOption({ name: 'Alpha.png' })
    const b = makeOption({ name: 'Beta.png' })
    const onDismissUploadError = vi.fn()
    const { container } = render(
      BlobPickerDialog,
      baseProps({
        items: [a, b],
        uploadError: 'Choose an image file.',
        onDismissUploadError,
      }),
    )
    expect(screen.getByRole('alert').textContent).toContain(
      'Choose an image file.',
    )
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismissUploadError).toHaveBeenCalledTimes(1)
    expect(
      screen.getByRole('listbox', { name: 'Uploaded images' }),
    ).toBeTruthy()
    const options = screen.getAllByRole('option') as HTMLButtonElement[]
    expect(options).toHaveLength(2)
    expect(options[0]?.tabIndex).toBe(0)
    expect(options[1]?.tabIndex).toBe(-1)
    vi.spyOn(options[0]!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 150, 150),
    )
    vi.spyOn(options[1]!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(160, 0, 150, 150),
    )
    options[0]!.scrollIntoView = vi.fn()
    options[1]!.scrollIntoView = vi.fn()

    const search = screen.getByLabelText('Search uploaded images')
    await fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[0])

    await fireEvent.keyDown(options[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(options[1])
    expect(options[0]?.tabIndex).toBe(-1)
    expect(options[1]?.tabIndex).toBe(0)
    const windowDragOver = vi.fn()
    window.addEventListener('dragover', windowDragOver)
    try {
      const dialog = container.querySelector('dialog')!
      await fireEvent.dragOver(dialog, {
        dataTransfer: { types: ['Files'] },
      })
      expect(windowDragOver).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('dragover', windowDragOver)
    }
  })
  it('pastes clipboard images inside image mode via paste event or Paste button without blocking text search', async () => {
    const onUploadFiles = vi.fn()
    const { container, unmount } = render(
      BlobPickerDialog,
      baseProps({ mode: 'image', onUploadFiles }),
    )
    const search = screen.getByLabelText('Search uploaded images')
    const shot = new File(['png'], 'shot.png', { type: 'image/png' })
    const filePaste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(filePaste, 'clipboardData', {
      value: {
        files: [shot],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => shot }],
        types: ['Files', 'text/plain'],
        getData: (type: string) =>
          type === 'text/plain' ? '/home/user/Pictures/shot.png' : '',
      },
    })
    await fireEvent(search, filePaste)
    expect(filePaste.defaultPrevented).toBe(true)
    expect(onUploadFiles).toHaveBeenCalledTimes(1)
    expect(onUploadFiles).toHaveBeenCalledWith([shot])

    const textPaste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(textPaste, 'clipboardData', {
      value: {
        files: [],
        items: [],
        types: ['text/plain'],
        getData: (type: string) => (type === 'text/plain' ? 'banner' : ''),
      },
    })
    await fireEvent(search, textPaste)
    expect(textPaste.defaultPrevented).toBe(false)
    expect(onUploadFiles).toHaveBeenCalledTimes(1)

    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
    vi.stubGlobal('navigator', {
      clipboard: {
        read: vi.fn(async () => [
          {
            types: ['image/png'],
            getType: vi.fn(async () => blob),
          },
        ]),
      },
    })
    try {
      await fireEvent.click(screen.getByRole('button', { name: 'Paste' }))
      await vi.waitFor(() => expect(onUploadFiles).toHaveBeenCalledTimes(2))
      const uploaded = onUploadFiles.mock.calls[1]?.[0] as File[]
      expect(uploaded).toHaveLength(1)
      expect(uploaded[0]?.type).toBe('image/png')

      vi.stubGlobal('navigator', {
        clipboard: {
          read: vi.fn(async () => []),
        },
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Paste' }))
      await vi.waitFor(() => {
        expect(screen.getByRole('alert').textContent).toContain(
          'No image found on the clipboard.',
        )
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }

    expect(container.querySelector('.blob-picker-paste-btn')).not.toBeNull()
    unmount()

    const fileDialog = render(
      BlobPickerDialog,
      baseProps({ mode: 'file', onUploadFiles }),
    )
    expect(fileDialog.queryByRole('button', { name: 'Paste' })).toBeNull()
  })
})
