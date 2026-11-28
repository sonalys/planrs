import { describe, expect, it } from 'vitest'
import { folderMenuAvailable, pageMenuAvailable } from './sidebarMenus'

/*
 * Requirements: right-click a page, folder, multi-selection, or the Pages
 * header for a context menu. Every action has an icon; rename is first, share
 * and delete sit at the bottom. Options are context-sensitive: for example New
 * subfolder is hidden while its input is open, and Delete folder is hidden for
 * the last root folder. Read-only pages and folders hide editing actions from
 * members.
 */

describe('sidebar menu availability', () => {
  it('hides the page menu when clicking the row is the only action', () => {
    expect(pageMenuAvailable({ writable: false, canCreatePage: false })).toBe(
      false,
    )
  })

  it('shows the page menu when the page can be edited or a page can be added', () => {
    expect(pageMenuAvailable({ writable: true, canCreatePage: false })).toBe(
      true,
    )
    expect(pageMenuAvailable({ writable: false, canCreatePage: true })).toBe(
      true,
    )
  })

  it('hides read-only folder menus from members', () => {
    expect(folderMenuAvailable({ admin: false, canCreatePage: false })).toBe(
      false,
    )
    expect(folderMenuAvailable({ admin: false, canCreatePage: true })).toBe(
      true,
    )
    expect(folderMenuAvailable({ admin: true, canCreatePage: false })).toBe(
      true,
    )
  })
})
