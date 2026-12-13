import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canvasObjectId, documentId } from '@/lib/models/ids'
import CanvasLinkPanel from './CanvasLinkPanel.svelte'

const PAGE = documentId('0190a000-0000-7000-8000-00000000a001')
const OBJECT = canvasObjectId('0190a000-0000-7000-8000-00000000a002')

describe('CanvasLinkPanel', () => {
  let anchorX: HTMLButtonElement
  let anchorFill: HTMLButtonElement

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    anchorX = document.createElement('button')
    anchorX.setAttribute('data-canvas-link', 'text_color')
    anchorX.getBoundingClientRect = () => new DOMRect(100, 100, 24, 24)
    document.body.appendChild(anchorX)
    anchorFill = document.createElement('button')
    anchorFill.setAttribute('data-canvas-link', 'fill')
    anchorFill.getBoundingClientRect = () => new DOMRect(100, 140, 24, 24)
    document.body.appendChild(anchorFill)
  })

  afterEach(() => {
    anchorX.remove()
    anchorFill.remove()
    vi.unstubAllGlobals()
  })

  // FR-CANVAS-211
  it('explains two-way sync and shows an empty state when a page has no compatible properties', async () => {
    const onLink = vi.fn()
    const { rerender, unmount } = render(CanvasLinkPanel, {
      props: {
        editor: {
          objectId: OBJECT,
          property: 'text_color',
          anchor: '[data-canvas-link="text_color"]',
          docId: PAGE,
          path: '',
          loading: false,
          error: '',
        },
        pageOptions: [{ id: PAGE, title: 'Roadmap' }],
        fieldOptions: [],
        linked: false,
        onclose: vi.fn(),
        onChooseDoc: vi.fn(),
        onChooseProperty: vi.fn(),
        onUnlink: vi.fn(),
        onLink,
      },
    })

    expect(screen.getByText('Link Text colour to a page property')).toBeTruthy()
    expect(
      screen.getByText(
        'Stays in sync with the page — edits update the page when writable.',
      ),
    ).toBeTruthy()
    await vi.waitFor(() =>
      expect(screen.getByRole('status').textContent?.trim()).toBe(
        'This page has no text or colour properties compatible with Text colour.',
      ),
    )
    const submit = screen.getByRole('button', { name: 'Link property' })
    expect((submit as HTMLButtonElement).disabled).toBe(true)

    const panel = document.querySelector<HTMLElement>('.canvas-link-form')
    if (!panel) throw new Error('missing canvas-link-form')
    // FR-CANVAS-254: positioned synchronously below the active anchor on mount.
    expect(panel.style.top).toBe('130px')

    // FR-CANVAS-254: blurring to an outside element closes without hijacking focus back to anchor.
    const outsideBtn = document.createElement('button')
    outsideBtn.textContent = 'Outside control'
    document.body.appendChild(outsideBtn)
    const onBlurClose = vi.fn()
    await rerender({
      editor: {
        objectId: OBJECT,
        property: 'text_color',
        anchor: '[data-canvas-link="text_color"]',
        docId: PAGE,
        path: '',
        loading: false,
        error: '',
      },
      pageOptions: [{ id: PAGE, title: 'Roadmap' }],
      fieldOptions: [],
      linked: false,
      onclose: onBlurClose,
      onChooseDoc: vi.fn(),
      onChooseProperty: vi.fn(),
      onUnlink: vi.fn(),
      onLink,
    })
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' })
    cancelBtn.focus()
    outsideBtn.focus()
    expect(onBlurClose).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(outsideBtn)
    outsideBtn.remove()

    await rerender({
      editor: {
        objectId: OBJECT,
        property: 'fill',
        anchor: '[data-canvas-link="fill"]',
        docId: PAGE,
        path: '',
        loading: false,
        error: '',
      },
      pageOptions: [{ id: PAGE, title: 'Roadmap' }],
      fieldOptions: [],
      linked: false,
      onclose: vi.fn(),
      onChooseDoc: vi.fn(),
      onChooseProperty: vi.fn(),
      onUnlink: vi.fn(),
      onLink,
    })
    expect(screen.getByRole('status').textContent?.trim()).toBe(
      'This page has no text or colour properties compatible with Background.',
    )
    // FR-CANVAS-254: switching target property re-anchors the form immediately.
    await vi.waitFor(() => expect(panel.style.top).toBe('170px'))

    // With a compatible property selected, submitting invokes onLink and
    // unmounting while focused emits no warnings.
    await rerender({
      editor: {
        objectId: OBJECT,
        property: 'fill',
        anchor: '[data-canvas-link="fill"]',
        docId: PAGE,
        path: 'Accent',
        loading: false,
        error: '',
      },
      pageOptions: [{ id: PAGE, title: 'Roadmap' }],
      fieldOptions: [{ value: 'Accent', label: 'Accent' }],
      linked: false,
      onclose: vi.fn(),
      onChooseDoc: vi.fn(),
      onChooseProperty: vi.fn(),
      onUnlink: vi.fn(),
      onLink,
    })
    const enabled = screen.getByRole('button', { name: 'Link property' })
    expect((enabled as HTMLButtonElement).disabled).toBe(false)
    await fireEvent.click(enabled)
    expect(onLink).toHaveBeenCalledTimes(1)
    unmount()
  })
})
