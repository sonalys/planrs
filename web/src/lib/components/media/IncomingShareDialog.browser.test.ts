import { cleanup, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import CanvasBlock, {
  type CanvasMapConfig,
} from '@/lib/components/canvas/CanvasBlock.svelte'
import { documentId } from '@/lib/models/ids'
import { DEFAULT_MAP_DISPLAY } from '@/lib/models/map/map'
import type {
  ShareDestinationFolder,
  ShareDestinationPage,
} from '@/lib/models/workspace/incomingShare'
import type { AndroidIncomingShareItem } from '@/lib/utils/androidBridge'
import IncomingShareDialog from './IncomingShareDialog.svelte'
import IncomingSharePlacementBar from './IncomingSharePlacementBar.svelte'

const PAGE_1 = documentId('0190d000-0000-7000-8000-000000000001')
const PAGE_2 = documentId('0190d000-0000-7000-8000-000000000002')

const ITEMS: AndroidIncomingShareItem[] = [
  {
    id: 'item_0',
    name: 'very-long-shared-camera-photo-2026-12-21-001.jpg',
    mimeType: 'image/jpeg',
    size: 1_240_000,
    isImage: true,
  },
  {
    id: 'item_1',
    name: 'quarterly-report.pdf',
    mimeType: 'application/pdf',
    size: 320_000,
    isImage: false,
  },
]

const PAGES: ShareDestinationPage[] = [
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

const FOLDERS: ShareDestinationFolder[] = [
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
    items: ITEMS,
    skippedCount: 0,
    targetMode: 'existing-page' as const,
    pages: PAGES,
    folders: FOLDERS,
    selectedPageId: PAGE_1,
    selectedFolderId: '0.0',
    imagePlacement: 'image' as const,
    newPageTitle: 'Shared files (2)',
    query: '',
    networkOnline: true,
    placing: false,
    progressText: '',
    error: null as string | null,
    readPreview: vi.fn().mockResolvedValue(null),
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

describe('IncomingShareDialog in a browser', () => {
  it('fits cleanly on a narrow Android mobile viewport with no horizontal overflow and selectable targets', async () => {
    await page.viewport(360, 740)
    const props = makeProps()
    const { container } = render(IncomingShareDialog, props)

    const dialog = container.querySelector<HTMLDialogElement>('dialog')
    expect(dialog).not.toBeNull()
    expect(dialog?.open).toBe(true)

    const rect = dialog!.getBoundingClientRect()
    expect(rect.left).toBeGreaterThanOrEqual(0)
    expect(rect.right).toBeLessThanOrEqual(360)
    expect(rect.bottom).toBeLessThanOrEqual(740)
    expect(dialog!.scrollWidth).toBeLessThanOrEqual(dialog!.clientWidth + 1)

    const receiptsOption = screen.getByRole('option', { name: /Receipts 2026/ })
    await userEvent.click(receiptsOption)
    expect(props.onSelectPage).toHaveBeenCalledWith(PAGE_2)

    const placeButton = screen.getByRole('button', { name: 'Choose spot' })
    const btnRect = placeButton.getBoundingClientRect()
    expect(btnRect.bottom).toBeLessThanOrEqual(rect.bottom + 1)
    await userEvent.click(placeButton)
    expect(props.onPlace).toHaveBeenCalledTimes(1)
  })

  it('keeps footer visible and scrollable inside dialog for many pages on small screens', async () => {
    await page.viewport(360, 640)
    const manyPages: ShareDestinationPage[] = Array.from({ length: 24 }, (_, idx) => ({
      id: documentId(`0190d000-0000-7000-8000-${String(idx + 10).padStart(12, '0')}`),
      title: `Project Note ${idx + 1}`,
      folderId: '0',
      folderPath: 'Workspace / Projects',
      isCurrent: idx === 0,
      isFavorite: idx === 1,
      updatedAt: `2026-06-${String((idx % 20) + 1).padStart(2, '0')}T10:00:00Z`,
    }))
    const props = makeProps({
      pages: manyPages,
      selectedPageId: manyPages[0].id,
    })
    const { container } = render(IncomingShareDialog, props)

    const dialog = container.querySelector<HTMLDialogElement>('dialog')!
    const listWrap = container.querySelector<HTMLElement>('.incoming-share-list-wrap')!
    const footer = container.querySelector<HTMLElement>('.incoming-share-footer')!

    expect(listWrap.scrollHeight).toBeGreaterThan(listWrap.clientHeight)
    const dialogRect = dialog.getBoundingClientRect()
    const footerRect = footer.getBoundingClientRect()
    expect(footerRect.bottom).toBeLessThanOrEqual(640)
    expect(footerRect.bottom).toBeLessThanOrEqual(dialogRect.bottom + 1)
  })

  it('prevents closing on Escape while placing is active', async () => {
    await page.viewport(412, 820)
    const props = makeProps({ placing: true, progressText: 'Uploading 1 of 2…' })
    render(IncomingShareDialog, props)

    await userEvent.keyboard('{Escape}')
    expect(props.onCancel).not.toHaveBeenCalled()
  })

  it('renders the floating placement dock within narrow mobile bounds and fires controls', async () => {
    await page.viewport(360, 640)
    const onImagePlacementChange = vi.fn()
    const onChangePage = vi.fn()
    const onCancel = vi.fn()
    const { container } = render(IncomingSharePlacementBar, {
      items: ITEMS,
      imagePlacement: 'image',
      onWritablePage: true,
      networkOnline: true,
      placing: false,
      progressText: '',
      error: null,
      onImagePlacementChange,
      onChangePage,
      onDismissError: vi.fn(),
      onCancel,
    })

    const dock = container.querySelector<HTMLElement>('[data-share-placement-dock]')!
    const rect = dock.getBoundingClientRect()
    expect(rect.left).toBeGreaterThanOrEqual(0)
    expect(rect.right).toBeLessThanOrEqual(360)
    expect(rect.bottom).toBeLessThanOrEqual(640)

    await userEvent.click(screen.getByRole('button', { name: 'File' }))
    expect(onImagePlacementChange).toHaveBeenCalledWith('file')

    await userEvent.click(screen.getByRole('button', { name: 'Pages' }))
    expect(onChangePage).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('shows a centered + handle inside a writable canvas during share placement and emits canvas coordinates on click', async () => {
    await page.viewport(420, 640)
    const onshareplace = vi.fn()
    const noop = () => {}
    const { container } = render(CanvasBlock, {
      sectionId: 'canvas-share-1',
      objects: [],
      height: 300,
      canWrite: true,
      oncreate: async () => null,
      onchange: noop,
      onremove: noop,
      onduplicate: async () => [],
      onlayer: noop,
      onheight: noop,
      onlink: noop,
      onunlink: noop,
      sharePlacementActive: true,
      sharePlacementBusy: false,
      onshareplace,
    })

    const plusBtn = screen.getByRole('button', {
      name: 'Place shared items inside this canvas',
    })
    const rootRect = container
      .querySelector<HTMLElement>('.canvas-root')!
      .getBoundingClientRect()
    const btnRect = plusBtn.getBoundingClientRect()
    const btnCenterX = btnRect.left + btnRect.width / 2
    const btnCenterY = btnRect.top + btnRect.height / 2
    const rootCenterX = rootRect.left + rootRect.width / 2
    const rootCenterY = rootRect.top + rootRect.height / 2
    expect(Math.abs(btnCenterX - rootCenterX)).toBeLessThan(4)
    expect(Math.abs(btnCenterY - rootCenterY)).toBeLessThan(4)
    expect(container.querySelector('.canvas-toolbar')).toBeNull()
    expect(container.querySelector('.canvas-hint')).toBeNull()

    await userEvent.click(plusBtn)
    expect(onshareplace).toHaveBeenCalledTimes(1)
    const [point] = onshareplace.mock.calls[0]
    expect(Number.isFinite(point.x)).toBe(true)
    expect(Number.isFinite(point.y)).toBe(true)
  })

  it('shows a centered + handle inside a writable map block during share placement and emits map placement parameters', async () => {
    await page.viewport(420, 640)
    const onSharePlaceMap = vi.fn()
    const noop = () => {}
    const mapConfig: CanvasMapConfig = {
      display: { ...DEFAULT_MAP_DISPLAY },
      networkOnline: false,
      onSharePlaceMap,
    }
    const { container } = render(CanvasBlock, {
      sectionId: 'map-share-1',
      objects: [],
      height: 300,
      canWrite: true,
      map: mapConfig,
      oncreate: async () => null,
      onchange: noop,
      onremove: noop,
      onduplicate: async () => [],
      onlayer: noop,
      onheight: noop,
      onlink: noop,
      onunlink: noop,
      sharePlacementActive: true,
      sharePlacementBusy: false,
    })

    const plusBtn = screen.getByRole('button', {
      name: 'Place shared items inside this map',
    })
    const rootRect = container
      .querySelector<HTMLElement>('.canvas-root')!
      .getBoundingClientRect()
    const btnRect = plusBtn.getBoundingClientRect()
    const btnCenterX = btnRect.left + btnRect.width / 2
    const btnCenterY = btnRect.top + btnRect.height / 2
    const rootCenterX = rootRect.left + rootRect.width / 2
    const rootCenterY = rootRect.top + rootRect.height / 2
    expect(Math.abs(btnCenterX - rootCenterX)).toBeLessThan(4)
    expect(Math.abs(btnCenterY - rootCenterY)).toBeLessThan(4)
    expect(container.querySelector('.canvas-toolbar')).toBeNull()

    await userEvent.click(plusBtn)
    expect(onSharePlaceMap).toHaveBeenCalledTimes(1)
    const [atScreen, toStoredRect, zoom] = onSharePlaceMap.mock.calls[0]
    expect(Number.isFinite(atScreen.x)).toBe(true)
    expect(Number.isFinite(atScreen.y)).toBe(true)
    expect(Number.isFinite(zoom)).toBe(true)
    const stored = toStoredRect({ x: 100, y: 80, width: 200, height: 150 })
    expect(stored.x).toBeGreaterThanOrEqual(0)
    expect(stored.x).toBeLessThanOrEqual(1)
    expect(stored.y).toBeGreaterThanOrEqual(0)
    expect(stored.y).toBeLessThanOrEqual(1)
    expect(stored.width).toBe(200)
    expect(stored.height).toBe(150)
  })
})
