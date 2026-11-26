import { describe, expect, it } from 'vitest'
import { folderMenuAvailable, pageMenuAvailable } from './sidebarMenus'

describe('sidebar menu availability', () => {
  it('hides the page menu when a read-only current page has no actions', () => {
    expect(
      pageMenuAvailable({ current: true, writable: false, canCreatePage: false }),
    ).toBe(false)
  })

  it('shows the page menu when the page can be opened or edited', () => {
    expect(
      pageMenuAvailable({ current: false, writable: false, canCreatePage: false }),
    ).toBe(true)
    expect(
      pageMenuAvailable({ current: true, writable: true, canCreatePage: false }),
    ).toBe(true)
    expect(
      pageMenuAvailable({ current: true, writable: false, canCreatePage: true }),
    ).toBe(true)
  })

  it('hides read-only folder menus from members', () => {
    expect(folderMenuAvailable({ admin: false, canCreatePage: false })).toBe(
      false,
    )
    expect(folderMenuAvailable({ admin: false, canCreatePage: true })).toBe(true)
    expect(folderMenuAvailable({ admin: true, canCreatePage: false })).toBe(true)
  })
})
