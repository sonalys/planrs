import { fuzzyScore } from '@/lib/models/workspace/globalSearch'
import {
  type ReferenceDocumentOption,
  type ReferencePropertyOption,
  type ReferenceTableOption,
  type ReferenceTargetDetails,
  referencePickerRows,
  referencePickerTables,
  tableDimensionsLabel,
} from './referencePicker'

export type ReferenceSearchCategory =
  | 'all'
  | 'pages'
  | 'properties'
  | 'tables'
  | 'checklists'
  | 'tasks'
  | 'views'

export type ReferenceSearchItemKind =
  | 'page'
  | 'property'
  | 'table'
  | 'cell'
  | 'checklist'
  | 'task'
  | 'view'
  | 'section'

export interface ReferenceSearchItem {
  id: string
  kind: ReferenceSearchItemKind
  category: Exclude<ReferenceSearchCategory, 'all'>
  doc: ReferenceDocumentOption
  title: string
  subtitle?: string
  snippet?: string | null
  highlightTerms?: readonly string[]
  badge?: string
  score: number
  section: string | null
  property: string | null
  tableId?: string | null
  insertAsView?: boolean
}

export interface ReferenceSearchGroup {
  key: string
  label: string
  items: ReferenceSearchItem[]
}

export interface RemoteReferenceDocumentHit {
  doc: ReferenceDocumentOption
  folderName?: string
  snippet: string | null
  matchedInTitle: boolean
  matchedInContent: boolean
  score: number
  highlightTerms?: readonly string[]
}

export interface ReferenceSearchCategoryOption {
  id: ReferenceSearchCategory
  label: string
}

export interface BuildReferenceSearchInput {
  query: string
  category?: ReferenceSearchCategory
  documents: readonly ReferenceDocumentOption[]
  remoteHits?: readonly RemoteReferenceDocumentHit[]
  detailsByDocId?: ReadonlyMap<string, ReferenceTargetDetails>
  recentDocIds?: readonly string[]
  folderNameByDocId?: ReadonlyMap<string, string>
  allowViewBlocks?: boolean
  currentDocumentId?: string | null
  documentOnly?: boolean
  online?: boolean
}

export interface BuildReferenceSearchResult {
  groups: ReferenceSearchGroup[]
  items: ReferenceSearchItem[]
  availableCategories: ReferenceSearchCategoryOption[]
}

export interface ReferenceSearchResult {
  remoteHits: RemoteReferenceDocumentHit[]
  detailsByDocId: ReadonlyMap<string, ReferenceTargetDetails>
}

export interface ReferenceSearchOptions {
  signal?: AbortSignal
  limit?: number
  onProgress?: (partial: ReferenceSearchResult) => void
}

export interface ReferenceSearchProvider {
  isOnline: () => boolean
  recentDocumentIds: () => string[]
  folderNameByDocId: () => ReadonlyMap<string, string>
  getCachedDetails: (
    docIds: readonly string[],
  ) => ReadonlyMap<string, ReferenceTargetDetails>
  searchGlobalReferences: (
    query: string,
    options?: ReferenceSearchOptions,
  ) => Promise<ReferenceSearchResult>
}

const CATEGORY_LABELS: Record<ReferenceSearchCategory, string> = {
  all: 'All',
  pages: 'Pages',
  properties: 'Properties',
  tables: 'Tables',
  checklists: 'Checklists',
  tasks: 'Tasks',
  views: 'Views',
}

const CATEGORY_ORDER: readonly Exclude<ReferenceSearchCategory, 'all'>[] = [
  'pages',
  'properties',
  'tables',
  'checklists',
  'tasks',
  'views',
]

const GROUP_LABELS: Record<Exclude<ReferenceSearchCategory, 'all'>, string> = {
  pages: 'Pages',
  properties: 'Properties',
  tables: 'Tables & cells',
  checklists: 'Checklists',
  tasks: 'Recurring tasks',
  views: 'Views',
}

function queryTokens(raw: string): string[] {
  return raw
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token !== '')
}

function scoreReferenceItem(
  query: string,
  tokens: readonly string[],
  primary: string,
  secondary: string,
  context: string,
  requirePrimaryMatch = false,
): number | null {
  if (tokens.length === 0) return 0
  if (requirePrimaryMatch) {
    const primaryMatched = tokens.some(
      (token) => fuzzyScore(token, primary, '') !== null,
    )
    if (!primaryMatched) return null
  }
  const ownScore = fuzzyScore(query, primary, secondary)
  if (ownScore !== null) return ownScore + 80
  if (tokens.length < 2 || context.trim() === '') return null
  const combinedScore = fuzzyScore(
    query,
    primary,
    `${secondary} ${context}`.trim(),
  )
  if (combinedScore === null) return null
  const hasOwnToken = tokens.some(
    (token) => fuzzyScore(token, primary, secondary) !== null,
  )
  return hasOwnToken ? combinedScore : null
}

function tableNameForRow(
  table: ReferenceTableOption,
  rowName: string,
): string {
  const trimmed = rowName.trim()
  if (trimmed !== '') return trimmed
  return table.name.trim() || 'Table'
}

function propertySubtitle(
  docTitle: string,
  property: ReferencePropertyOption,
): string {
  if (property.depth <= 0) return docTitle
  const segments = property.path.split('.').slice(0, -1)
  if (segments.length === 0) return docTitle
  return `${docTitle} · ${segments.join(' › ')}`
}

export function extractDocumentReferenceItems(
  doc: ReferenceDocumentOption,
  details: ReferenceTargetDetails | null,
  options: {
    allowViewBlocks?: boolean
    currentDocumentId?: string | null
  } = {},
): ReferenceSearchItem[] {
  const items: ReferenceSearchItem[] = []
  const seenProperties = new Set<string>()
  const properties = details?.properties ?? doc.properties ?? []
  for (const property of properties) {
    if (property.path === 'title' || seenProperties.has(property.path)) continue
    seenProperties.add(property.path)
    items.push({
      id: `prop:${doc.id}:${property.path}`,
      kind: 'property',
      category: 'properties',
      doc,
      title: property.label,
      subtitle: propertySubtitle(doc.title, property),
      snippet: property.value.trim() || null,
      badge: property.type ?? 'property',
      score: 0,
      section: null,
      property: property.path,
    })
  }
  if (!details) return items

  const tables = referencePickerTables(details)
  const tableById = new Map(tables.map((table) => [table.id, table]))
  const rows = referencePickerRows(details, doc, null, null, {
    allowViewBlocks: options.allowViewBlocks,
    currentDocumentId: options.currentDocumentId,
  })

  for (const row of rows) {
    if (row.property !== null) continue
    if (row.tableId) {
      const table = tableById.get(row.tableId)
      if (!table) continue
      const displayName = tableNameForRow(table, row.name)
      items.push({
        id: `table:${doc.id}:${table.id}`,
        kind: 'table',
        category: 'tables',
        doc,
        title: displayName,
        subtitle: `${doc.title} · ${tableDimensionsLabel(table)}`,
        snippet: table.columns
          .map((column) => column.name.trim())
          .filter(Boolean)
          .join(', '),
        badge: 'table',
        score: 0,
        section: null,
        property: null,
        tableId: table.id,
      })
      for (const tableRow of table.rows) {
        for (let colIndex = 0; colIndex < tableRow.cells.length; colIndex += 1) {
          const cell = tableRow.cells[colIndex]
          const column = table.columns[colIndex]
          if (!cell || !column) continue
          const cellValue = cell.value.trim()
          if (cellValue === '') continue
          const columnName = column.name.trim() || 'Column'
          items.push({
            id: `cell:${doc.id}:${cell.key}`,
            kind: 'cell',
            category: 'tables',
            doc,
            title: cellValue,
            subtitle: `${doc.title} · ${displayName} · ${columnName} #${tableRow.index}`,
            badge: 'cell',
            score: 0,
            section: cell.key,
            property: null,
          })
        }
      }
      continue
    }
    if (!row.section) continue
    if (row.insertAsView) {
      const label = row.value.trim() || row.name
      if (label === '') continue
      items.push({
        id: `view:${doc.id}:${row.section}`,
        kind: 'view',
        category: 'views',
        doc,
        title: label,
        subtitle: `${doc.title} · ${row.name || 'Text'}`,
        badge: 'view',
        score: 0,
        section: row.section,
        property: null,
        insertAsView: true,
      })
      continue
    }
    if (row.type === 'checklist') {
      const label = row.value.trim() || row.name
      if (label === '') continue
      items.push({
        id: `checklist:${doc.id}:${row.section}`,
        kind: 'checklist',
        category: 'checklists',
        doc,
        title: label,
        subtitle: doc.title,
        badge: 'checklist',
        score: 0,
        section: row.section,
        property: null,
      })
      continue
    }
    if (row.type === 'task') {
      const label = row.value.trim() || row.name
      if (label === '') continue
      items.push({
        id: `task:${doc.id}:${row.section}`,
        kind: 'task',
        category: 'tasks',
        doc,
        title: label,
        subtitle: doc.title,
        badge: 'task',
        score: 0,
        section: row.section,
        property: null,
      })
      continue
    }
    const label = row.name.trim() || row.value.trim()
    if (label === '') continue
    items.push({
      id: `section:${doc.id}:${row.section}`,
      kind: 'section',
      category: 'pages',
      doc,
      title: label,
      subtitle: doc.title,
      snippet: row.name.trim() !== '' ? row.value.trim() || null : null,
      badge: row.type || 'text',
      score: 0,
      section: row.section,
      property: null,
    })
  }
  return items
}

export function buildReferenceSearchGroups(
  input: BuildReferenceSearchInput,
): BuildReferenceSearchResult {
  const trimmed = input.query.trim()
  const category = input.category ?? 'all'
  const online = input.online ?? true
  const documentOnly = Boolean(input.documentOnly)
  const docById = new Map<string, ReferenceDocumentOption>()
  for (const doc of input.documents) {
    docById.set(doc.id, doc)
  }
  for (const hit of input.remoteHits ?? []) {
    if (!docById.has(hit.doc.id)) {
      docById.set(hit.doc.id, hit.doc)
    }
  }

  if (trimmed === '') {
    const recentOrder = new Set<string>()
    const recentItems: ReferenceSearchItem[] = []
    for (const id of input.recentDocIds ?? []) {
      const doc = docById.get(id)
      if (!doc || recentOrder.has(id)) continue
      recentOrder.add(id)
      const folder = input.folderNameByDocId?.get(id)
      recentItems.push({
        id: `page:${doc.id}`,
        kind: 'page',
        category: 'pages',
        doc,
        title: doc.title,
        subtitle: folder,
        score: 0,
        section: null,
        property: null,
      })
      if (recentItems.length >= 5) break
    }
    const remainingPages: ReferenceSearchItem[] = []
    for (const doc of input.documents) {
      if (recentOrder.has(doc.id)) continue
      const folder = input.folderNameByDocId?.get(doc.id)
      remainingPages.push({
        id: `page:${doc.id}`,
        kind: 'page',
        category: 'pages',
        doc,
        title: doc.title,
        subtitle: folder,
        score: 0,
        section: null,
        property: null,
      })
      if (recentItems.length + remainingPages.length >= 100) break
    }

    const groups: ReferenceSearchGroup[] = []
    if (recentItems.length > 0 && remainingPages.length > 0) {
      groups.push({
        key: 'recent',
        label: online ? 'Recent pages' : 'Saved offline pages',
        items: recentItems,
      })
      groups.push({
        key: 'pages',
        label: 'Pages',
        items: remainingPages,
      })
    } else {
      const allPages = [...recentItems, ...remainingPages]
      if (allPages.length > 0) {
        groups.push({
          key: 'pages',
          label: online ? 'Pages' : 'Saved offline pages',
          items: allPages,
        })
      }
    }
    const items = groups.flatMap((group) => group.items)
    return { groups, items, availableCategories: [] }
  }

  const tokens = queryTokens(trimmed)
  const remoteByDocId = new Map<string, RemoteReferenceDocumentHit>()
  for (const hit of input.remoteHits ?? []) {
    remoteByDocId.set(hit.doc.id, hit)
  }

  const pageMatches: ReferenceSearchItem[] = []
  for (const doc of docById.values()) {
    const remote = remoteByDocId.get(doc.id)
    const folder = remote?.folderName ?? input.folderNameByDocId?.get(doc.id)
    const localScore = fuzzyScore(trimmed, doc.title, folder ?? '')
    if (localScore === null && !remote) continue
    const remoteBoost = remote
      ? remote.matchedInTitle
        ? Math.max(remote.score, 260)
        : Math.min(remote.score, 190)
      : 0
    const score =
      localScore !== null
        ? Math.max(localScore + 120, remoteBoost)
        : remoteBoost
    pageMatches.push({
      id: `page:${doc.id}`,
      kind: 'page',
      category: 'pages',
      doc,
      title: doc.title,
      subtitle: folder,
      snippet: remote?.snippet ?? null,
      highlightTerms: remote?.highlightTerms,
      score,
      section: null,
      property: null,
    })
  }
  pageMatches.sort(
    (left, right) =>
      right.score - left.score || left.title.localeCompare(right.title),
  )

  const buckets = new Map<
    Exclude<ReferenceSearchCategory, 'all'>,
    ReferenceSearchItem[]
  >()
  if (pageMatches.length > 0) buckets.set('pages', pageMatches)

  if (!documentOnly) {
    const seenIds = new Set<string>()
    for (const doc of docById.values()) {
      const details = input.detailsByDocId?.get(doc.id) ?? null
      const candidates = extractDocumentReferenceItems(doc, details, {
        allowViewBlocks: input.allowViewBlocks,
        currentDocumentId: input.currentDocumentId,
      })
      for (const candidate of candidates) {
        if (seenIds.has(candidate.id)) continue
        const secondary = [
          candidate.snippet ?? '',
          candidate.badge ?? '',
          candidate.property ?? '',
          candidate.kind === 'cell' ? (candidate.subtitle ?? '') : '',
        ]
          .filter(Boolean)
          .join(' ')
        const score = scoreReferenceItem(
          trimmed,
          tokens,
          candidate.title,
          secondary,
          doc.title,
          candidate.kind === 'cell',
        )
        if (score === null) continue
        seenIds.add(candidate.id)
        const list = buckets.get(candidate.category) ?? []
        list.push({ ...candidate, score })
        buckets.set(candidate.category, list)
      }
    }
    for (const [key, list] of buckets) {
      if (key === 'pages') continue
      list.sort(
        (left, right) =>
          right.score - left.score || left.title.localeCompare(right.title),
      )
    }
  }

  const presentCategories = CATEGORY_ORDER.filter(
    (key) => (buckets.get(key)?.length ?? 0) > 0,
  )
  const availableCategories: ReferenceSearchCategoryOption[] =
    presentCategories.length > 1 ||
    (category !== 'all' && presentCategories.length > 0)
      ? [
          { id: 'all', label: CATEGORY_LABELS.all },
          ...CATEGORY_ORDER.filter(
            (key) => (buckets.get(key)?.length ?? 0) > 0 || key === category,
          ).map((key) => ({ id: key, label: CATEGORY_LABELS[key] })),
        ]
      : []

  const perGroupLimit = category === 'all' ? 8 : 30
  const rawGroups: Array<{
    key: Exclude<ReferenceSearchCategory, 'all'>
    label: string
    topScore: number
    items: ReferenceSearchItem[]
  }> = []

  for (const key of CATEGORY_ORDER) {
    if (category !== 'all' && category !== key) continue
    const list = buckets.get(key)
    if (!list || list.length === 0) continue
    const limit = key === 'pages' && category === 'all' ? 10 : perGroupLimit
    const sliced = list.slice(0, limit)
    rawGroups.push({
      key,
      label: GROUP_LABELS[key],
      topScore: sliced[0]?.score ?? 0,
      items: sliced,
    })
  }

  if (category === 'all' && rawGroups.length > 1) {
    rawGroups.sort((left, right) => {
      if (right.topScore !== left.topScore) {
        return right.topScore - left.topScore
      }
      if (left.key === 'pages') return -1
      if (right.key === 'pages') return 1
      return CATEGORY_ORDER.indexOf(left.key) - CATEGORY_ORDER.indexOf(right.key)
    })
  }

  const groups: ReferenceSearchGroup[] = rawGroups.map(
    ({ key, label, items }) => ({
      key,
      label,
      items,
    }),
  )
  const items = groups.flatMap((group) => group.items)
  return { groups, items, availableCategories }
}
