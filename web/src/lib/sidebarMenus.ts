/**
 * Whether a sidebar row should expose its context-menu button. Rows with no
 * available action would otherwise open a menu that only repeats the row name.
 */
export function pageMenuAvailable(options: {
  current: boolean
  writable: boolean
  canCreatePage: boolean
}): boolean {
  return options.writable || options.canCreatePage || !options.current
}

export function folderMenuAvailable(options: {
  admin: boolean
  canCreatePage: boolean
}): boolean {
  return options.admin || options.canCreatePage
}
