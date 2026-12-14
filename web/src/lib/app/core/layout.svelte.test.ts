import { afterEach, describe, expect, it } from 'vitest'
import { layoutState, noteContentsState } from './layout.svelte'

afterEach(() => {
  layoutState.mobileSidebarOpen = false
  layoutState.tocOpen = false
  layoutState.tocAvailable = false
})

describe('noteContentsState', () => {
  it('closes the sidebar drawer when the contents opens', () => {
    layoutState.mobileSidebarOpen = true

    noteContentsState({ open: true, available: true })

    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(layoutState.tocOpen).toBe(true)
    expect(layoutState.tocAvailable).toBe(true)
  })

  it('leaves the sidebar alone while the contents only stays open or closes', () => {
    noteContentsState({ open: true, available: true })
    layoutState.mobileSidebarOpen = true

    noteContentsState({ open: true, available: true })
    expect(layoutState.mobileSidebarOpen).toBe(true)

    noteContentsState({ open: false, available: true })
    expect(layoutState.mobileSidebarOpen).toBe(true)
    expect(layoutState.tocOpen).toBe(false)
  })
})
