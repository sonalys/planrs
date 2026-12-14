export type ReferenceAccessKind =
  | 'readable'
  | 'unreadable'
  | 'unknown'
  | 'unavailable'

export interface ReadableControl {
  canReadDocumentById(id: string): boolean
}

export function referenceAccessKind(
  control: ReadableControl | null | undefined,
  id: string,
): ReferenceAccessKind {
  if (control === undefined) return 'unavailable'
  if (control === null) return 'unknown'
  try {
    return control.canReadDocumentById(id) ? 'readable' : 'unreadable'
  } catch {
    return 'unavailable'
  }
}

export interface ReferenceVisibility {
  visible: boolean

  request: boolean

  offline: boolean
}

export function referenceVisibility(
  kind: ReferenceAccessKind,
  { denied, online }: { denied: boolean; online: boolean },
): ReferenceVisibility {
  if (kind === 'unavailable')
    return { visible: true, request: false, offline: false }
  if (denied) return { visible: false, request: false, offline: false }
  if (kind === 'readable')
    return { visible: true, request: false, offline: false }
  if (kind === 'unreadable')
    return { visible: false, request: false, offline: false }
  if (!online) return { visible: false, request: false, offline: true }
  return { visible: false, request: true, offline: false }
}
