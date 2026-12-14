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
