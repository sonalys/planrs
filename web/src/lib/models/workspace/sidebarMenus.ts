export function pageMenuAvailable(options: {
  writable: boolean
  canCreatePage: boolean
  canFavorite?: boolean
}): boolean {
  return (
    options.writable || options.canCreatePage || Boolean(options.canFavorite)
  )
}

export function folderMenuAvailable(options: {
  admin: boolean
  canCreatePage: boolean
  canFavorite?: boolean
}): boolean {
  return options.admin || options.canCreatePage || Boolean(options.canFavorite)
}
