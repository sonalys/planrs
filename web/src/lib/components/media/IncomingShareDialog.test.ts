import { cleanup, fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import type {
  ShareDestinationFolder,
  ShareDestinationPage,
} from '@/lib/models/workspace/incomingShare'
import type { AndroidIncomingShareItem } from '@/lib/utils/androidBridge'
import IncomingShareDialog from './IncomingShareDialog.svelte'

const PAGE_1 = documentId('0190c000-0000-7000-8000-000000000001')
const PAGE_2 = documentId('0190c000-0000-7000-8000-000000000002')

const SAMPLE_ITEMS: AndroidIncomingShareItem[] = [
  {
    id: 'item_0',
    name: 'sunset.jpg',
    mimeType: 'image/jpeg',
    size: 204_800,
    isImage: true,
  },
  {
    id: 'item_1',
    name: 'receipt.pdf',
    mimeType: 'application/pdf',
    size: 48_120,
    isImage: false,
  },
]

const SAMPLE_PAGES: ShareDestinationPage[] = [
  {
    id: PAGE_1,
    title: '📝 Daily Notes',
    folderId: '0',
    folderPath: 'Workspace',
    isCurrent: true,
    isFavorite: false,
    updatedAt: '2026-06-05T10:00:00Z',
  },
  {
    id: PAGE_2,
    title: 'Receipts 2026',
    folderId: '0.0',
    folderPath: 'Finance / Receipts',
    isCurrent: false,
    isFavorite: true,
    updatedAt: '2026-06-06T10:00:00Z',
  },
]

const SAMPLE_FOLDERS: ShareDestinationFolder[] = [
  {
    id: '0',
    blockId: 'b0',
    name: 'Workspace',
    path: 'Workspace',
    depth: 0,
    folderKey: 'k0',
  },
  {
    id: '0.0',
    blockId: 'b1',
    name: 'Receipts',
    path: 'Finance / Receipts',
    depth: 1,
    folderKey: 'k1',
  },
]

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    items: SAMPLE_ITEMS,
    skippedCount: 0,
    targetMode: 'existing-page' as const,
    pages: SAMPLE_PAGES,
    folders: SAMPLE_FOLDERS,
    selectedPageId: PAGE_1,
    selectedFolderId: '0.0',
    imagePlacement: 'image' as const,
    newPageTitle: 'Shared files (2)',
    query: '',
    networkOnline: true,
    placing: false,
    progressText: '',
    error: null as string | null,
    readPreview: vi.fn().mockResolvedValue({
      dataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
      width: 400,
      height: 300,
    }),
    onRemoveItem: vi.fn(),
    onTargetModeChange: vi.fn(),
    onSelectPage: vi.fn(),
    onSelectFolder: vi.fn(),
    onImagePlacementChange: vi.fn(),
    onNewPageTitleChange: vi.fn(),
    onQueryChange: vi.fn(),
    onDismissError: vi.fn(),
    onPlace: vi.fn(),
    onCancel: vi.fn(),
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
})

describe('IncomingShareDialog', () => {
  it('renders shared files, groups destination pages, and fires placement callbacks', async () => {
    const props = makeProps()
    render(IncomingShareDialog, props)

    expect(
      screen.getByRole('heading', { level: 1, name: 'Place 2 shared files' }),
    ).toBeTruthy()
    expect(screen.getByText('sunset.jpg')).toBeTruthy()
    expect(screen.getByText('receipt.pdf')).toBeTruthy()
    expect(screen.getByText('Current')).toBeTruthy()

    await fireEvent.click(screen.getByRole('option', { name: /Receipts 2026/ }))
    expect(props.onSelectPage).toHaveBeenCalledWith(PAGE_2)

    await fireEvent.click(screen.getByRole('button', { name: 'File' }))
    expect(props.onImagePlacementChange).toHaveBeenCalledWith('file')

    await fireEvent.click(screen.getByRole('button', { name: 'Remove receipt.pdf' }))
    expect(props.onRemoveItem).toHaveBeenCalledWith('item_1')

    await fireEvent.click(screen.getByRole('button', { name: 'Choose spot' }))
    expect(props.onPlace).toHaveBeenCalledTimes(1)
  })

  it('supports new-page mode with title input and folder selection', async () => {
    const props = makeProps({ targetMode: 'new-page' as const })
    render(IncomingShareDialog, props)

    const titleInput = screen.getByLabelText('Page title') as HTMLInputElement
    expect(titleInput.value).toBe('Shared files (2)')
    await fireEvent.input(titleInput, { target: { value: 'Trip Docs' } })
    expect(props.onNewPageTitleChange).toHaveBeenCalledWith('Trip Docs')

    await fireEvent.click(screen.getByRole('option', { name: /Workspace/ }))
    expect(props.onSelectFolder).toHaveBeenCalledWith('0')

    await fireEvent.click(screen.getByRole('button', { name: 'Create page' }))
    expect(props.onPlace).toHaveBeenCalledTimes(1)
  })

  it('locks dismissal and disables controls while placing, and displays offline/error banners', async () => {
    const props = makeProps({
      networkOnline: false,
      skippedCount: 3,
      error: 'Upload failed.',
      placing: true,
      progressText: 'Uploading 1 of 2…',
    })
    const { container } = render(IncomingShareDialog, props)

    const dialog = container.querySelector('dialog')
    expect(dialog?.getAttribute('closedby')).toBe('none')
    expect(screen.getByText(/Offline · Files will be saved/)).toBeTruthy()
    expect(screen.getByText(/3 additional items were skipped/)).toBeTruthy()
    expect(screen.getByText('Upload failed.')).toBeTruthy()
    expect(screen.getByText('Uploading 1 of 2…')).toBeTruthy()

    const cancelBtn = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement
    expect(cancelBtn.disabled).toBe(true)
    await fireEvent.click(cancelBtn)
    expect(props.onCancel).not.toHaveBeenCalled()
  })

  it('displays formatted EXIF GPS coordinates when present on a shared image', () => {
    const props = makeProps({
      items: [
        {
          id: 'item_0',
          name: 'paris.jpg',
          mimeType: 'image/jpeg',
          size: 320_000,
          isImage: true,
          coordinates: { lat: 48.8584, lng: 2.2945 },
        },
      ],
    })
    render(IncomingShareDialog, props)
    expect(screen.getByText('48.8584° N, 2.2945° E')).toBeTruthy()
  })
})
