import { afterEach, describe, expect, it } from 'vitest'
import { layoutState, noteContentsState } from './layout.svelte'

/*
 * Requirements: on a narrow screen the sidebar and the contents panel are
 * both drawers, and the one opened last stays open: the contents opening
 * closes the sidebar (FR-SECTION-104). `PageToc.test.ts` covers the other
 * direction.
 */

afterEach(() => {
  layoutState.mobileSidebarOpen = false
  layoutState.tocOpen = false
  layoutState.tocAvailable = false
})

describe('noteContentsState', () => {
  // FR-SECTION-104
  it('closes the sidebar drawer when the contents opens', () => {
    layoutState.mobileSidebarOpen = true

    noteContentsState({ open: true, available: true })

    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(layoutState.tocOpen).toBe(true)
    expect(layoutState.tocAvailable).toBe(true)
  })

  it('leaves the sidebar alone while the contents only stays open or closes', () => {
    noteContentsState({ open: true, available: true })
    // The sidebar opened after the contents; the contents then closes.
    layoutState.mobileSidebarOpen = true

    noteContentsState({ open: true, available: true })
    expect(layoutState.mobileSidebarOpen).toBe(true)

    noteContentsState({ open: false, available: true })
    expect(layoutState.mobileSidebarOpen).toBe(true)
    expect(layoutState.tocOpen).toBe(false)
  })
})
