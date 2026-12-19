const activeMenuClosers = new Map<symbol, () => void>()

export function registerFloatingMenuCloser(
  token: symbol,
  close: () => void,
): void {
  activeMenuClosers.set(token, close)
}

export function unregisterFloatingMenuCloser(token: symbol): void {
  activeMenuClosers.delete(token)
}

export function closeAllFloatingMenus(): void {
  for (const close of [...activeMenuClosers.values()]) {
    close()
  }
}
