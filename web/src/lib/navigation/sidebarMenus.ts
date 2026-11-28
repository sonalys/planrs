/**
 * Whether a sidebar row should expose its context-menu button. Rows with no
 * available action would otherwise open a menu that only repeats the row name.
 *
 * Opening a page is the row click itself, so a read-only page without any
 * other action does not need a menu.
 */
export function pageMenuAvailable(options: {
  writable: boolean
  canCreatePage: boolean
}): boolean {
  return options.writable || options.canCreatePage
}

export function folderMenuAvailable(options: {
  admin: boolean
  canCreatePage: boolean
}): boolean {
  return options.admin || options.canCreatePage
}
