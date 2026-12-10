import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, userId } from '@/lib/models/ids'
import { authState } from './auth.svelte'
import { closeContextMenu, dialogsState, openContextMenu } from './dialogs.svelte'

/*
 * Requirements (FR-SECTION-148): click-opened button menus (such as the
 * offline cache menu) anchor below the triggering button rather than popping
 * over the button and adjacent icons, align to the button's right edge when
 * near the right edge of the viewport, and flip above when near the bottom.
 * Right-click context menus remain anchored at the pointer.
 */

const SAMPLE_PAGE = documentId('0190a000-0000-7000-8000-000000000099')

function mockButtonAt(rect: Partial<DOMRect>): HTMLButtonElement {
  const button = document.createElement('button')
  document.body.append(button)
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({
    left: 100,
    right: 128,
    top: 120,
    bottom: 148,
    width: 28,
    height: 28,
    x: 100,
    y: 120,
    toJSON: () => ({}),
    ...rect,
  })
  return button
}

describe('openContextMenu anchoring', () => {
  beforeEach(() => {
    authState.session = {
      user_id: userId('0190a000-0000-7000-8000-0000000000aa'),
      username: 'admin',
      groups: ['admin'],
    }
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1280,
    })
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      value: 800,
    })
  })

  afterEach(() => {
    closeContextMenu()
    authState.session = null
    document.body.replaceChildren()
    vi.restoreAllMocks()
  })

  // FR-SECTION-148
  it('anchors click-opened menus below the triggering button', () => {
    const button = mockButtonAt({ left: 200, right: 228, top: 140, bottom: 168 })
    const event = new MouseEvent('click', { clientX: 214, clientY: 152 })
    Object.defineProperty(event, 'currentTarget', { value: button })

    openContextMenu(event, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(dialogsState.contextMenu).toEqual({
      x: 200,
      y: 174,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
  })

  // FR-SECTION-148
  it('right-aligns click-opened menus near the right viewport edge', () => {
    const button = mockButtonAt({
      left: 1210,
      right: 1238,
      top: 8,
      bottom: 36,
    })
    const event = new MouseEvent('click', { clientX: 1224, clientY: 20 })
    Object.defineProperty(event, 'currentTarget', { value: button })

    openContextMenu(event, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(dialogsState.contextMenu).toEqual({
      x: 1018,
      y: 42,
      right: 42,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
  })

  // FR-SECTION-148
  it('clamps narrow-viewport click menus inside the viewport without overflowing left', () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 360,
    })
    const button = mockButtonAt({
      left: 183,
      right: 211,
      top: 186,
      bottom: 226,
    })
    const event = new MouseEvent('click', { clientX: 197, clientY: 206 })
    Object.defineProperty(event, 'currentTarget', { value: button })

    openContextMenu(event, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(dialogsState.contextMenu).toEqual({
      x: 132,
      y: 232,
      right: 8,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
    // A 220px menu anchored at right=8 occupies [132, 352] inside [8, 352].
    expect(360 - (dialogsState.contextMenu?.right ?? 0) - 220).toBeGreaterThanOrEqual(8)
  })

  // FR-SECTION-148
  it('flips click-opened menus above the button when clipped near the bottom', () => {
    const button = mockButtonAt({
      left: 200,
      right: 228,
      top: 740,
      bottom: 768,
    })
    const event = new MouseEvent('click', { clientX: 214, clientY: 754 })
    Object.defineProperty(event, 'currentTarget', { value: button })

    openContextMenu(event, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(dialogsState.contextMenu).toEqual({
      x: 200,
      y: 554,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
  })

  // FR-SECTION-148
  it('keeps pointer coordinates for right-click contextmenu events', () => {
    const button = mockButtonAt({ left: 200, right: 228, top: 140, bottom: 168 })
    const event = new MouseEvent('contextmenu', { clientX: 410, clientY: 260 })
    Object.defineProperty(event, 'currentTarget', { value: button })

    openContextMenu(event, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(dialogsState.contextMenu).toEqual({
      x: 410,
      y: 260,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
    expect(dialogsState.contextMenu?.right).toBeUndefined()
  })
})
