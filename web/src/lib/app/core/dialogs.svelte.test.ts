import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, userId } from '@/lib/models/ids'
import { authState } from './auth.svelte'
import {
  closeContextMenu,
  dialogsState,
  getContextMenuAnchor,
  openContextMenu,
} from './dialogs.svelte'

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
  let originalInnerWidth: PropertyDescriptor | undefined
  let originalInnerHeight: PropertyDescriptor | undefined

  beforeEach(() => {
    originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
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
    if (originalInnerWidth) {
      Object.defineProperty(window, 'innerWidth', originalInnerWidth)
    }
    if (originalInnerHeight) {
      Object.defineProperty(window, 'innerHeight', originalInnerHeight)
    }
    vi.restoreAllMocks()
  })
  it('anchors click-opened menus directly to the triggering button', () => {
    const button = mockButtonAt({
      left: 200,
      right: 228,
      top: 140,
      bottom: 168,
    })
    const event = new MouseEvent('click', { clientX: 214, clientY: 152 })
    Object.defineProperty(event, 'currentTarget', { value: button })

    openContextMenu(event, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(getContextMenuAnchor()).toBe(button)
    expect(dialogsState.contextMenu).toEqual({
      x: 200,
      y: 174,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
  })
  it('sets end-alignment hint for click-opened menus on the right side of the viewport', () => {
    const button = mockButtonAt({
      left: 1210,
      right: 1238,
      top: 8,
      bottom: 36,
    })
    const event = new MouseEvent('click', { clientX: 1224, clientY: 20 })
    Object.defineProperty(event, 'currentTarget', { value: button })

    openContextMenu(event, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(getContextMenuAnchor()).toBe(button)
    expect(dialogsState.contextMenu).toEqual({
      x: 1210,
      y: 42,
      right: 42,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
  })
  it('passes raw anchor and edge coordinates without pre-clamping against guessed menu sizes', () => {
    const button = mockButtonAt({
      left: 200,
      right: 228,
      top: 740,
      bottom: 768,
    })
    const clickEvent = new MouseEvent('click', { clientX: 214, clientY: 754 })
    Object.defineProperty(clickEvent, 'currentTarget', { value: button })

    openContextMenu(clickEvent, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(getContextMenuAnchor()).toBe(button)
    expect(dialogsState.contextMenu).toEqual({
      x: 200,
      y: 774,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
    const ctxEvent = new MouseEvent('contextmenu', {
      clientX: 1265,
      clientY: 790,
    })
    Object.defineProperty(ctxEvent, 'currentTarget', { value: button })

    openContextMenu(ctxEvent, { kind: 'offline-page', pageId: SAMPLE_PAGE })

    expect(getContextMenuAnchor()).toBeNull()
    expect(dialogsState.contextMenu).toEqual({
      x: 1265,
      y: 790,
      target: { kind: 'offline-page', pageId: SAMPLE_PAGE },
    })
    expect(dialogsState.contextMenu?.right).toBeUndefined()
  })
})
