import type { DocumentId } from '@/lib/models/ids'
import type { AndroidIncomingShareItem } from '@/lib/utils/androidBridge'
import type { ResolvedFolder } from './folders'
import { isCollectionNode } from './indexTree'

export type IncomingShareTargetMode = 'existing-page' | 'new-page'
export type IncomingSharePlacementStage = 'pick-destination' | 'pick-slot'
export type IncomingShareImagePlacement = 'image' | 'file'

export interface ShareDestinationPage {
  id: DocumentId
  title: string
  folderId: string | null
  folderPath: string
  isCurrent: boolean
  isFavorite: boolean
  updatedAt: string
  offlineExcluded?: boolean
}

export interface ShareDestinationFolder {
  id: string
  blockId: string
  name: string
  path: string
  depth: number
  folderKey: string
}

export interface SharePageGroup {
  key: 'current' | 'favorites' | 'recent' | 'matches'
  label: string
  items: ShareDestinationPage[]
}

export function isShareImageItem(
  item: Pick<AndroidIncomingShareItem, 'isImage' | 'mimeType'>,
): boolean {
  return item.isImage || item.mimeType.toLowerCase().startsWith('image/')
}

export function buildFolderPathLabels(
  folders: readonly ResolvedFolder[],
): Map<string, string> {
  const result = new Map<string, string>()
  const visit = (nodes: readonly ResolvedFolder[], trail: string[]): void => {
    for (const node of nodes) {
      if (isCollectionNode(node)) continue
      const label = node.name.trim() || 'Folder'
      const nextTrail = [...trail, label]
      const displayTrail =
        nextTrail.length > 1 && folders.length === 1
          ? nextTrail.slice(1)
          : nextTrail
      result.set(node.id, displayTrail.join(' / '))
      if (node.children.length > 0) {
        visit(node.children, nextTrail)
      }
    }
  }
  visit(folders, [])
  return result
}

function normalizeQuery(text: string): string {
  return text.trim().toLowerCase()
}

function timestampMs(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

function matchRank(page: ShareDestinationPage, query: string): number {
  const title = page.title.toLowerCase()
  const folder = page.folderPath.toLowerCase()
  if (title === query) return 0
  if (title.startsWith(query)) return 1
  if (title.includes(query)) return 2
  if (folder.includes(query)) return 3
  return -1
}

export function buildSharePageGroups(
  pages: readonly ShareDestinationPage[],
  query: string,
): SharePageGroup[] {
  const normalized = normalizeQuery(query)
  if (normalized !== '') {
    const scored: Array<{ page: ShareDestinationPage; rank: number }> = []
    for (const page of pages) {
      const rank = matchRank(page, normalized)
      if (rank >= 0) scored.push({ page, rank })
    }
    scored.sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank
      if (left.page.isCurrent !== right.page.isCurrent) {
        return left.page.isCurrent ? -1 : 1
      }
      if (left.page.isFavorite !== right.page.isFavorite) {
        return left.page.isFavorite ? -1 : 1
      }
      return timestampMs(right.page.updatedAt) - timestampMs(left.page.updatedAt)
    })
    return scored.length > 0
      ? [{ key: 'matches', label: 'Matching pages', items: scored.map((entry) => entry.page) }]
      : []
  }

  const current: ShareDestinationPage[] = []
  const favorites: ShareDestinationPage[] = []
  const recent: ShareDestinationPage[] = []

  for (const page of pages) {
    if (page.isCurrent) {
      current.push(page)
    } else if (page.isFavorite) {
      favorites.push(page)
    } else {
      recent.push(page)
    }
  }

  recent.sort((left, right) => timestampMs(right.updatedAt) - timestampMs(left.updatedAt))

  const groups: SharePageGroup[] = []
  if (current.length > 0) {
    groups.push({ key: 'current', label: 'Current page', items: current })
  }
  if (favorites.length > 0) {
    groups.push({ key: 'favorites', label: 'Favorites', items: favorites })
  }
  if (recent.length > 0) {
    groups.push({ key: 'recent', label: 'Recent pages', items: recent })
  }
  return groups
}

export function filterShareFolders(
  folders: readonly ShareDestinationFolder[],
  query: string,
): ShareDestinationFolder[] {
  const normalized = normalizeQuery(query)
  if (normalized === '') return [...folders]
  return folders.filter(
    (folder) =>
      folder.name.toLowerCase().includes(normalized) ||
      folder.path.toLowerCase().includes(normalized),
  )
}

export function defaultNewPageTitle(
  items: readonly Pick<AndroidIncomingShareItem, 'name' | 'isImage' | 'mimeType'>[],
): string {
  if (items.length === 0) return 'Shared files'
  if (items.length === 1) {
    const rawName = items[0].name.trim()
    const withoutExt = rawName.replace(/\.[^./\\]{1,10}$/, '').trim()
    const clean = (withoutExt || rawName).replace(/[_]+/g, ' ').trim()
    if (clean !== '') {
      return Array.from(clean).slice(0, 80).join('').trim()
    }
    return isShareImageItem(items[0]) ? 'Shared image' : 'Shared file'
  }
  const allImages = items.every(isShareImageItem)
  return allImages
    ? `Shared images (${items.length})`
    : `Shared files (${items.length})`
}

export function shareDialogHeading(
  items: readonly Pick<AndroidIncomingShareItem, 'isImage' | 'mimeType' | 'error'>[],
): string {
  const valid = items.filter((item) => !item.error)
  const sample = valid.length > 0 ? valid : items
  if (sample.length === 0) return 'Place shared files'
  const allImages = sample.every(isShareImageItem)
  if (sample.length === 1) {
    return allImages ? 'Place shared image' : 'Place shared file'
  }
  return allImages
    ? `Place ${sample.length} shared images`
    : `Place ${sample.length} shared files`
}

export function sharePlacementSummary(
  items: readonly Pick<
    AndroidIncomingShareItem,
    'name' | 'isImage' | 'mimeType' | 'error'
  >[],
): string {
  const valid = items.filter((item) => !item.error)
  if (valid.length === 0) return 'Shared files'
  if (valid.length === 1) {
    return valid[0].name.trim() || (isShareImageItem(valid[0]) ? 'Image' : 'File')
  }
  const allImages = valid.every(isShareImageItem)
  return allImages ? `${valid.length} images` : `${valid.length} files`
}

export interface SharePlacementSlot {
  insertIndex: number
  prevSectionIndex: number | null
  nextSectionIndex: number | null
}

export interface SharePlacementEntry<T> {
  section: T
  sectionIndex: number
  beforeSlot: SharePlacementSlot
}

export interface SharePlacementLayout<T> {
  entries: SharePlacementEntry<T>[]
  trailingSlot: SharePlacementSlot
}

export function buildSharePlacementLayout<T>(
  sections: readonly T[],
  isEmptySection: (section: T) => boolean,
): SharePlacementLayout<T> {
  const visible: Array<{ section: T; sectionIndex: number }> = []
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]
    if (!isEmptySection(section)) {
      visible.push({ section, sectionIndex: index })
    }
  }
  if (visible.length === 0) {
    return {
      entries: [],
      trailingSlot: {
        insertIndex: 0,
        prevSectionIndex: null,
        nextSectionIndex: null,
      },
    }
  }
  const entries: SharePlacementEntry<T>[] = visible.map((item, visibleIndex) => {
    const prev = visibleIndex > 0 ? visible[visibleIndex - 1] : null
    return {
      section: item.section,
      sectionIndex: item.sectionIndex,
      beforeSlot: {
        insertIndex: prev ? prev.sectionIndex + 1 : item.sectionIndex,
        prevSectionIndex: prev ? prev.sectionIndex : null,
        nextSectionIndex: item.sectionIndex,
      },
    }
  })
  const last = visible[visible.length - 1]
  return {
    entries,
    trailingSlot: {
      insertIndex: last.sectionIndex + 1,
      prevSectionIndex: last.sectionIndex,
      nextSectionIndex: null,
    },
  }
}

export function shareSlotAriaLabel(
  slot: SharePlacementSlot,
  labelOf: (index: number) => string,
): string {
  if (slot.prevSectionIndex === null && slot.nextSectionIndex === null) {
    return 'Place here'
  }
  if (slot.prevSectionIndex === null && slot.nextSectionIndex !== null) {
    return `Place before ${labelOf(slot.nextSectionIndex)}`
  }
  if (slot.prevSectionIndex !== null && slot.nextSectionIndex === null) {
    return `Place after ${labelOf(slot.prevSectionIndex)}`
  }
  return `Place between ${labelOf(slot.prevSectionIndex as number)} and ${labelOf(slot.nextSectionIndex as number)}`
}
