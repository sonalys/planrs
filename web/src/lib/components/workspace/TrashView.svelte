<script lang="ts">
  import "@/styles/folder-view.css";
  import { tick } from 'svelte'
  import ColumnFilterMenu from '@/lib/components/common/ColumnFilterMenu.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SortableHeaderButton from '@/lib/components/common/SortableHeaderButton.svelte'
  import ViewLayout from '@/lib/components/common/ViewLayout.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import CollectionRuleBuilder from './CollectionRuleBuilder.svelte'
  import { formatTime } from '@/lib/utils/format'
  import { isImeEnter } from '@/lib/utils/keyboard'
  import { isTextEntryTarget } from '@/lib/navigation/focusNavigation'
  import { isColorValue, normalizeColor } from '@/lib/models/page/properties'
  import type { DocumentId } from '@/lib/models/ids'
  import { fuzzyMatch } from '@/lib/models/workspace/globalSearch'
  import {
    BUILTIN_COLLECTION_PROPERTIES,
    dateBucket,
    DELETED_AT_COLLECTION_PROPERTY,
    discoverWorkspaceProperties,
    documentNameGroup,
    isCompleteFilterRule,
    MAX_COLLECTION_RULES,
    matchesFilterRules,
    nextDefaultFilterProperty,
    normalizeSortName,
    operatorLabel,
    operatorNeedsValue,
    operatorsForPropertyKind,
    type DocumentGroup,
  } from '@/lib/models/workspace/collectionRules'
  import type {
    CollectionFilterRule,
    DocumentSummary,
    SortDirection,
    ViewMode,
  } from '@/lib/models/types'

  type TrashSortBy = 'deleted_at' | 'name' | 'folder' | 'updated_at' | 'created_at'
  type TrashGroupBy =
    | 'none'
    | 'deleted_at'
    | 'folder'
    | 'name'
    | 'updated_at'
    | 'created_at'

  interface TrashViewPreference {
    viewMode: ViewMode
    sortBy: TrashSortBy
    sortDir: SortDirection
    groupBy: TrashGroupBy
  }

  const CLIENT_PAGE_LIMIT = 100
  const TRASH_VIEW_STORAGE_KEY = 'planrs:trash:view'
  const NAME_COLLATOR = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: 'base',
  })

  const SYSTEM_PROPERTY_KEYS = new Set([
    'content_type',
    'folder',
    'parent',
    'title',
    'source',
    'path',
    'width',
    'created_at',
    'updated_at',
  ])

  const ALL_BUILTIN_PROPERTIES = [
    ...BUILTIN_COLLECTION_PROPERTIES,
    DELETED_AT_COLLECTION_PROPERTY,
  ]

  const VIEW_MODES = new Set<string>(['table', 'grid', 'card'])
  const SORT_BY_VALUES = new Set<string>([
    'deleted_at',
    'name',
    'folder',
    'updated_at',
    'created_at',
  ])
  const GROUP_BY_VALUES = new Set<string>([
    'none',
    'deleted_at',
    'folder',
    'name',
    'updated_at',
    'created_at',
  ])
  const SORT_DIRS = new Set<string>(['asc', 'desc'])

  function readTrashViewPreference(): TrashViewPreference {
    const fallback: TrashViewPreference = {
      viewMode: 'table',
      sortBy: 'deleted_at',
      sortDir: 'desc',
      groupBy: 'none',
    }
    try {
      const raw = localStorage.getItem(TRASH_VIEW_STORAGE_KEY)
      if (!raw) return fallback
      const parsed = JSON.parse(raw) as Record<string, unknown>
      return {
        viewMode: VIEW_MODES.has(String(parsed.viewMode))
          ? (parsed.viewMode as ViewMode)
          : fallback.viewMode,
        sortBy: SORT_BY_VALUES.has(String(parsed.sortBy))
          ? (parsed.sortBy as TrashSortBy)
          : fallback.sortBy,
        sortDir: SORT_DIRS.has(String(parsed.sortDir))
          ? (parsed.sortDir as SortDirection)
          : fallback.sortDir,
        groupBy: GROUP_BY_VALUES.has(String(parsed.groupBy))
          ? (parsed.groupBy as TrashGroupBy)
          : fallback.groupBy,
      }
    } catch {
      return fallback
    }
  }

  function writeTrashViewPreference(pref: TrashViewPreference): void {
    try {
      localStorage.setItem(TRASH_VIEW_STORAGE_KEY, JSON.stringify(pref))
    } catch {}
  }

  interface Props {
    documents: readonly DocumentSummary[]
    loading: boolean
    error: string
    restorableIds?: ReadonlySet<DocumentId>
    isAdmin: boolean
    canWriteReference: (id: DocumentId | null | undefined) => boolean
    networkOnline: boolean
    retentionDays: number
    documentTitle: (doc: DocumentSummary) => string
    folderLabel: (folderKey: string | null | undefined) => string
    folderOptions: ReadonlyArray<{ key: string; label: string }>
    userOptions: ReadonlyArray<{ id: string; username: string }>
    documentOptions: ReadonlyArray<{ id: string; title: string }>
    onOpenPage: (doc: DocumentSummary) => Promise<void> | void
    onRestorePage: (id: DocumentId) => Promise<void>
    onkeydown: (event: KeyboardEvent, index: number) => void
  }

  let {
    documents,
    loading,
    error,
    restorableIds,
    isAdmin,
    canWriteReference,
    networkOnline,
    retentionDays,
    documentTitle,
    folderLabel,
    folderOptions,
    userOptions,
    documentOptions,
    onOpenPage,
    onRestorePage,
    onkeydown,
  }: Props = $props()

  const componentId = $props.id()
  const docsHeadingId = `${componentId}-trash-documents-heading`
  const searchInputId = `${componentId}-trash-search-input`
  const quickFiltersPanelId = `${componentId}-trash-filters`

  let searchInputEl = $state<HTMLInputElement | null>(null)
  let statusAnnouncement = $state('')
  let pref = $state<TrashViewPreference>(readTrashViewPreference())
  let searchQuery = $state('')
  let filterRules = $state<CollectionFilterRule[]>([])
  let filterPanelOpen = $state(false)
  let clientVisibleLimit = $state(CLIENT_PAGE_LIMIT)
  let restoringIds = $state<Record<string, boolean>>({})
  let slashResetTimer: ReturnType<typeof setTimeout> | null = null
  let justFocusedBySlash = false

  const VIEW_MODE_OPTIONS: readonly SegmentedOption<ViewMode>[] = [
    { value: 'table', label: 'Table', icon: 'view-table' },
    { value: 'grid', label: 'Grid', icon: 'view-grid' },
    { value: 'card', label: 'Card', icon: 'view-card' },
  ]

  const SORT_OPTIONS: SelectOption[] = [
    { value: 'deleted_at', label: 'Deleted' },
    { value: 'name', label: 'Name' },
    { value: 'folder', label: 'Folder' },
    { value: 'updated_at', label: 'Updated' },
    { value: 'created_at', label: 'Created' },
  ]

  const GROUP_OPTIONS: SelectOption[] = [
    { value: 'none', label: 'None' },
    { value: 'deleted_at', label: 'Deleted' },
    { value: 'folder', label: 'Folder' },
    { value: 'name', label: 'Name' },
    { value: 'updated_at', label: 'Updated' },
    { value: 'created_at', label: 'Created' },
  ]

  function docFolderKey(doc: DocumentSummary): string {
    return typeof doc.properties?.folder === 'string' &&
      doc.properties.folder.trim() !== ''
      ? doc.properties.folder.trim()
      : ''
  }

  function docFolderDisplay(doc: DocumentSummary): string {
    const key = docFolderKey(doc)
    return folderLabel(key || 'root')
  }

  function canRestoreDocument(doc: DocumentSummary): boolean {
    if (restorableIds) return restorableIds.has(doc.id)
    return isAdmin || canWriteReference(doc.id)
  }

  async function handleRestore(doc: DocumentSummary): Promise<void> {
    if (!networkOnline || restoringIds[doc.id]) return
    restoringIds = { ...restoringIds, [doc.id]: true }
    try {
      await onRestorePage(doc.id)
      statusAnnouncement = `Restored ${documentTitle(doc)}.`
    } finally {
      const next = { ...restoringIds }
      delete next[doc.id]
      restoringIds = next
    }
  }

  const discoveredProperties = $derived(
    discoverWorkspaceProperties(documents, true),
  )

  const mergedFolderOptions = $derived.by(() => {
    const byKey = new Map<string, string>()
    for (const option of folderOptions) {
      byKey.set(option.key, option.label)
    }
    for (const doc of documents) {
      const key = docFolderKey(doc)
      if (!key || byKey.has(key)) continue
      byKey.set(key, folderLabel(key))
    }
    return [...byKey.entries()]
      .map(([key, label]) => ({ key, label }))
      .sort((left, right) => NAME_COLLATOR.compare(left.label, right.label))
  })

  const resolvedDocumentOptions = $derived.by(() => {
    if (documentOptions.length > 0) return documentOptions
    return documents.map((doc) => ({ id: doc.id, title: documentTitle(doc) }))
  })

  const activeCompleteFilterRules = $derived(
    filterRules.filter(isCompleteFilterRule),
  )

  const trimmedSearch = $derived(searchQuery.trim())

  const hasActiveSearchOrFilter = $derived(
    trimmedSearch !== '' || activeCompleteFilterRules.length > 0,
  )

  function formatFilterPropertyLabel(propertyName: string): string {
    const lower = propertyName.trim().toLowerCase()
    const builtin = ALL_BUILTIN_PROPERTIES.find((prop) => prop.key === lower)
    return builtin ? builtin.label : propertyName
  }

  function describeFilterRule(rule: CollectionFilterRule): {
    propertyLabel: string
    operatorText: string
    valueText: string
    colorSwatch: string | null
  } {
    const propertyLabel = formatFilterPropertyLabel(rule.property)
    const operatorText = operatorLabel(rule.operator)
    if (!operatorNeedsValue(rule.operator)) {
      return { propertyLabel, operatorText, valueText: '', colorSwatch: null }
    }
    const raw = (rule.value ?? '').trim()
    const lower = rule.property.trim().toLowerCase()
    const prop = discoveredProperties.find(
      (entry) => entry.name.toLowerCase() === lower,
    )
    const kind =
      ALL_BUILTIN_PROPERTIES.find((entry) => entry.key === lower)?.kind ??
      prop?.kind ??
      'string'
    const effectiveType =
      kind === 'list' &&
      (rule.operator === 'includes' || rule.operator === 'not_includes')
        ? (prop?.itemType ?? 'string')
        : kind
    let valueText = raw
    let colorSwatch: string | null = null
    if (effectiveType === 'folder') {
      valueText =
        mergedFolderOptions.find((f) => f.key === raw)?.label ??
        folderLabel(raw)
    } else if (effectiveType === 'boolean') {
      valueText = raw === 'true' ? 'True' : raw === 'false' ? 'False' : raw
    } else if (effectiveType === 'user') {
      const user = userOptions.find((u) => u.id === raw)
      valueText = user ? `@${user.username}` : raw
    } else if (effectiveType === 'reference') {
      const target = resolvedDocumentOptions.find((doc) => doc.id === raw)
      valueText = target ? target.title : raw
    } else if (effectiveType === 'color') {
      const normalized = normalizeColor(raw)
      if (isColorValue(normalized)) {
        colorSwatch = normalized
        valueText = normalized
      }
    }
    return { propertyLabel, operatorText, valueText, colorSwatch }
  }

  const activeCompleteFilterEntries = $derived.by(() => {
    const out: Array<{
      ruleIndex: number
      rule: CollectionFilterRule
      propertyLabel: string
      operatorText: string
      valueText: string
      colorSwatch: string | null
    }> = []
    for (let index = 0; index < filterRules.length; index += 1) {
      const rule = filterRules[index]
      if (!isCompleteFilterRule(rule)) continue
      out.push({
        ruleIndex: index,
        rule,
        ...describeFilterRule(rule),
      })
    }
    return out
  })

  function parseTimestamp(iso: string | null | undefined): number {
    if (!iso) return 0
    const parsed = Date.parse(iso)
    return Number.isNaN(parsed) ? 0 : parsed
  }

  function compareDocuments(
    left: DocumentSummary,
    right: DocumentSummary,
    sortBy: TrashSortBy,
    sortDir: SortDirection,
  ): number {
    const dir = sortDir === 'asc' ? 1 : -1
    if (sortBy === 'name') {
      const cmp = NAME_COLLATOR.compare(
        normalizeSortName(documentTitle(left)),
        normalizeSortName(documentTitle(right)),
      )
      if (cmp !== 0) return cmp * dir
    } else if (sortBy === 'folder') {
      const cmp = NAME_COLLATOR.compare(
        docFolderDisplay(left),
        docFolderDisplay(right),
      )
      if (cmp !== 0) return cmp * dir
      const titleCmp = NAME_COLLATOR.compare(
        normalizeSortName(documentTitle(left)),
        normalizeSortName(documentTitle(right)),
      )
      if (titleCmp !== 0) return titleCmp
    } else if (sortBy === 'deleted_at') {
      const diff =
        parseTimestamp(left.deleted_at) - parseTimestamp(right.deleted_at)
      if (diff !== 0) return diff * dir
    } else if (sortBy === 'created_at') {
      const diff =
        parseTimestamp(left.created_at) - parseTimestamp(right.created_at)
      if (diff !== 0) return diff * dir
    } else {
      const diff =
        parseTimestamp(left.updated_at) - parseTimestamp(right.updated_at)
      if (diff !== 0) return diff * dir
    }
    return left.id < right.id ? -dir : left.id > right.id ? dir : 0
  }

  const filteredDocuments = $derived.by((): readonly DocumentSummary[] => {
    const q = trimmedSearch
    const rules = activeCompleteFilterRules
    const matched =
      q === '' && rules.length === 0
        ? [...documents]
        : documents.filter((doc) => {
            const title = documentTitle(doc)
            if (q !== '') {
              const folderText = docFolderDisplay(doc)
              if (!fuzzyMatch(q, title) && !fuzzyMatch(q, folderText)) {
                return false
              }
            }
            if (rules.length > 0 && !matchesFilterRules(doc, rules, title)) {
              return false
            }
            return true
          })
    return matched.sort((left, right) =>
      compareDocuments(left, right, pref.sortBy, pref.sortDir),
    )
  })

  $effect(() => {
    void searchQuery
    void activeCompleteFilterRules.length
    void pref.sortBy
    void pref.sortDir
    void pref.groupBy
    clientVisibleLimit = CLIENT_PAGE_LIMIT
  })

  $effect(() => {
    return () => {
      if (slashResetTimer !== null) {
        clearTimeout(slashResetTimer)
        slashResetTimer = null
      }
    }
  })

  const hasClientMoreDocuments = $derived(
    filteredDocuments.length > clientVisibleLimit,
  )

  const pagedDocuments = $derived(
    hasClientMoreDocuments
      ? filteredDocuments.slice(0, clientVisibleLimit)
      : filteredDocuments,
  )

  const documentGroups = $derived.by((): DocumentGroup[] => {
    if (pref.groupBy === 'none') {
      return [{ key: 'all', label: 'All deleted documents', items: [...pagedDocuments] }]
    }
    const now = new Date()
    const groups: DocumentGroup[] = []
    const byKey = new Map<string, DocumentGroup>()
    for (const doc of pagedDocuments) {
      let key: string
      let label: string
      if (pref.groupBy === 'folder') {
        const folderKey = docFolderKey(doc) || 'root'
        key = `folder:${folderKey}`
        label = docFolderDisplay(doc)
      } else if (pref.groupBy === 'name') {
        const bucket = documentNameGroup(documentTitle(doc))
        key = `name:${bucket}`
        label = bucket
      } else {
        const iso =
          pref.groupBy === 'deleted_at'
            ? (doc.deleted_at ?? '')
            : pref.groupBy === 'created_at'
              ? doc.created_at
              : doc.updated_at
        const bucket = dateBucket(iso, now)
        key = `${pref.groupBy}:${bucket.key}`
        label = bucket.label
      }
      let group = byKey.get(key)
      if (!group) {
        group = { key, label, items: [] }
        byKey.set(key, group)
        groups.push(group)
      }
      group.items.push(doc)
    }
    if (pref.groupBy === 'folder') {
      groups.sort((left, right) => NAME_COLLATOR.compare(left.label, right.label))
    } else if (pref.groupBy === 'name') {
      groups.sort((left, right) => NAME_COLLATOR.compare(left.label, right.label))
    }
    return groups
  })

  const documentIndexById = $derived.by(() => {
    const map = new Map<DocumentId, number>()
    for (let index = 0; index < pagedDocuments.length; index += 1) {
      map.set(pagedDocuments[index].id, index)
    }
    return map
  })

  const subtitleText = $derived.by(() => {
    const count = filteredDocuments.length
    const noun = count === 1 ? 'deleted document' : 'deleted documents'
    const countLabel = hasActiveSearchOrFilter
      ? `${count} matching ${noun}`
      : `${count} ${noun}`
    return `${countLabel} · Permanently removed after ${retentionDays} days`
  })

  function updatePref(
    patch: Partial<TrashViewPreference>,
    announcement: string,
  ): void {
    pref = { ...pref, ...patch }
    writeTrashViewPreference(pref)
    statusAnnouncement = announcement
  }

  function sortLabel(sortBy: TrashSortBy): string {
    switch (sortBy) {
      case 'deleted_at':
        return 'Deleted'
      case 'name':
        return 'Name'
      case 'folder':
        return 'Folder'
      case 'updated_at':
        return 'Updated'
      case 'created_at':
        return 'Created'
    }
  }

  function groupLabel(groupBy: TrashGroupBy): string {
    switch (groupBy) {
      case 'none':
        return 'None'
      case 'deleted_at':
        return 'Deleted'
      case 'folder':
        return 'Folder'
      case 'name':
        return 'Name'
      case 'updated_at':
        return 'Updated'
      case 'created_at':
        return 'Created'
    }
  }

  function setViewMode(mode: ViewMode): void {
    if (pref.viewMode === mode) return
    const labels: Record<ViewMode, string> = {
      table: 'Table',
      grid: 'Grid',
      card: 'Card',
    }
    updatePref({ viewMode: mode }, `Switched to ${labels[mode]} view.`)
  }

  function setSortBy(nextSort: TrashSortBy): void {
    const defaultDir: SortDirection =
      nextSort === 'name' || nextSort === 'folder' ? 'asc' : 'desc'
    updatePref(
      { sortBy: nextSort, sortDir: defaultDir },
      `Sorted by ${sortLabel(nextSort)}, ${defaultDir === 'asc' ? 'ascending' : 'descending'}.`,
    )
  }

  function toggleSortDirection(): void {
    const nextDir: SortDirection = pref.sortDir === 'asc' ? 'desc' : 'asc'
    updatePref(
      { sortDir: nextDir },
      `Sorted by ${sortLabel(pref.sortBy)}, ${nextDir === 'asc' ? 'ascending' : 'descending'}.`,
    )
  }

  function toggleColumnSort(column: TrashSortBy): void {
    const nextDir: SortDirection =
      pref.sortBy === column
        ? pref.sortDir === 'asc'
          ? 'desc'
          : 'asc'
        : column === 'name' || column === 'folder'
          ? 'asc'
          : 'desc'
    updatePref(
      { sortBy: column, sortDir: nextDir },
      `Sorted by ${sortLabel(column)}, ${nextDir === 'asc' ? 'ascending' : 'descending'}.`,
    )
  }

  function setGroupBy(nextGroup: TrashGroupBy): void {
    updatePref(
      { groupBy: nextGroup },
      nextGroup === 'none'
        ? 'Grouping cleared.'
        : `Grouped by ${groupLabel(nextGroup)}.`,
    )
  }

  function ariaSortFor(
    column: TrashSortBy,
  ): 'ascending' | 'descending' | undefined {
    if (pref.sortBy !== column) return undefined
    return pref.sortDir === 'asc' ? 'ascending' : 'descending'
  }

  async function toggleFilterPanel(): Promise<void> {
    const nextOpen = !filterPanelOpen
    if (nextOpen && filterRules.length === 0) {
      const defaultProperty =
        discoveredProperties.length > 0
          ? nextDefaultFilterProperty(discoveredProperties, [])
          : 'folder'
      const matched = discoveredProperties.find(
        (prop) => prop.name.toLowerCase() === defaultProperty.toLowerCase(),
      )
      const defaultOp = matched
        ? (operatorsForPropertyKind(matched.kind)[0] ?? 'equals')
        : 'equals'
      filterRules = [
        {
          property: defaultProperty,
          operator: defaultOp,
          ...(operatorNeedsValue(defaultOp) ? { value: '' } : {}),
        },
      ]
    }
    filterPanelOpen = nextOpen
    if (nextOpen) {
      await tick()
      const panel = document.getElementById(quickFiltersPanelId)
      const valueControl = panel?.querySelector<HTMLElement>(
        '.collection-rule-value select, .collection-rule-value input, .collection-rule-value button',
      )
      const fallbackControl = panel?.querySelector<HTMLElement>(
        '.collection-rule-property select, .collection-rule-property',
      )
      ;(valueControl ?? fallbackControl)?.focus()
    }
  }

  function removeFilterRuleAt(ruleIndex: number): void {
    const removed = filterRules[ruleIndex]
    const next = filterRules.filter((_, idx) => idx !== ruleIndex)
    const cleaned =
      !filterPanelOpen && !next.some(isCompleteFilterRule) ? [] : next
    filterRules = cleaned
    if (cleaned.length === 0) {
      filterPanelOpen = false
    }
    if (removed) {
      statusAnnouncement = `Removed filter for ${formatFilterPropertyLabel(removed.property)}.`
    }
  }

  function clearSearchOnly(): void {
    searchQuery = ''
    statusAnnouncement = 'Search cleared.'
    searchInputEl?.focus()
  }

  function clearQuickFilters(): void {
    filterRules = []
    statusAnnouncement = 'Filters cleared.'
  }

  function clearAllSearchAndFilters(): void {
    searchQuery = ''
    filterRules = []
    filterPanelOpen = false
    statusAnnouncement = 'Search and filters cleared.'
    searchInputEl?.focus()
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.key !== '/' ||
      isImeEnter(event)
    ) {
      return
    }
    if (isTextEntryTarget(event.target)) return
    if (document.querySelector('dialog[open]')) return
    if (!searchInputEl) return
    event.preventDefault()
    justFocusedBySlash = true
    if (slashResetTimer !== null) clearTimeout(slashResetTimer)
    slashResetTimer = setTimeout(() => {
      slashResetTimer = null
      justFocusedBySlash = false
    }, 150)
    searchInputEl.focus()
    searchInputEl.select()
  }

  function handleWindowKeyup(event: KeyboardEvent): void {
    if (event.key === '/' && justFocusedBySlash) {
      justFocusedBySlash = false
      if (slashResetTimer !== null) {
        clearTimeout(slashResetTimer)
        slashResetTimer = null
      }
    }
  }

  function cardPropertyBadges(
    doc: DocumentSummary,
  ): Array<{ name: string; display: string }> {
    const badges: Array<{ name: string; display: string }> = []
    for (const [key, raw] of Object.entries(doc.properties ?? {})) {
      if (SYSTEM_PROPERTY_KEYS.has(key)) continue
      let inner: unknown = raw
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as Record<string, unknown>
        if ('type' in obj && 'value' in obj) inner = obj.value
      }
      if (inner === null || inner === undefined) continue
      let display = ''
      if (typeof inner === 'string') {
        display = inner.trim()
      } else if (typeof inner === 'number') {
        display = String(inner)
      } else if (typeof inner === 'boolean') {
        display = inner ? 'Yes' : 'No'
      } else if (Array.isArray(inner)) {
        const items = inner
          .map((item) =>
            typeof item === 'string'
              ? item.trim()
              : typeof item === 'number' || typeof item === 'boolean'
                ? String(item)
                : '',
          )
          .filter(Boolean)
        display = items.slice(0, 3).join(', ')
      } else if (typeof inner === 'object') {
        const obj = inner as Record<string, unknown>
        if (typeof obj.href === 'string') display = obj.href
        else if (typeof obj.lat === 'number' && typeof obj.lng === 'number') {
          display = `${obj.lat}, ${obj.lng}`
        } else if (typeof obj.$user === 'string') {
          const user = userOptions.find((u) => u.id === obj.$user)
          display = user ? `@${user.username}` : ''
        }
      }
      if (display === '') continue
      badges.push({ name: key, display })
      if (badges.length >= 4) break
    }
    return badges
  }

  function toolbarFocusgroup(node: HTMLElement) {
    node.setAttribute('focusgroup', 'toolbar wrap')
    if ('focusGroup' in HTMLElement.prototype) return {}

    const getItems = () =>
      [
        ...node.querySelectorAll<HTMLElement>(
          'button:not(:disabled), select:not(:disabled)',
        ),
      ].filter((el) => el.offsetParent !== null || el.getClientRects().length > 0)

    const syncTabIndex = (activeEl?: HTMLElement | null) => {
      const items = getItems()
      if (items.length === 0) return
      const current =
        activeEl && items.includes(activeEl)
          ? activeEl
          : (items.find((el) => el.tabIndex === 0) ?? items[0])
      for (const el of items) {
        el.tabIndex = el === current ? 0 : -1
      }
    }

    syncTabIndex()

    const onKeydown = (event: KeyboardEvent) => {
      if (
        event.key !== 'ArrowRight' &&
        event.key !== 'ArrowLeft' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return
      }
      const target = event.target as HTMLElement | null
      if (!target) return
      const items = getItems()
      const idx = items.indexOf(target)
      if (idx < 0) return
      event.preventDefault()
      let nextIdx = idx
      if (event.key === 'ArrowRight') nextIdx = (idx + 1) % items.length
      else if (event.key === 'ArrowLeft')
        nextIdx = (idx - 1 + items.length) % items.length
      else if (event.key === 'Home') nextIdx = 0
      else if (event.key === 'End') nextIdx = items.length - 1
      const next = items[nextIdx]
      syncTabIndex(next)
      next.focus()
    }

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null
      if (target) syncTabIndex(target)
    }

    node.addEventListener('keydown', onKeydown)
    node.addEventListener('focusin', onFocusIn)
    return {
      destroy() {
        node.removeEventListener('keydown', onKeydown)
        node.removeEventListener('focusin', onFocusIn)
      },
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} onkeyup={handleWindowKeyup} />

{#snippet renderDocumentsCollection(
  items: readonly DocumentSummary[],
  regionLabelledBy: string,
)}
  {#if pref.viewMode === 'table'}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      tabindex="0"
      role="region"
      aria-labelledby={regionLabelledBy}
      class="folder-table-region"
    >
      <table class="folder-table">
        <thead>
          <tr>
            <th scope="col" aria-sort={ariaSortFor('name')}>
              <span class="folder-th-inner">
                <SortableHeaderButton
                  label="Name"
                  class="folder-sort-header"
                  onclick={() => toggleColumnSort('name')}
                />
                <ColumnFilterMenu
                  propertyKey="title"
                  label="Name"
                  kind="title"
                  rules={filterRules}
                  folderOptions={mergedFolderOptions}
                  {userOptions}
                  documentOptions={resolvedDocumentOptions}
                  onUpdateRules={(next) => {
                    filterRules = next
                  }}
                />
              </span>
            </th>
            <th scope="col" aria-sort={ariaSortFor('folder')}>
              <span class="folder-th-inner">
                <SortableHeaderButton
                  label="Folder"
                  class="folder-sort-header"
                  onclick={() => toggleColumnSort('folder')}
                />
                <ColumnFilterMenu
                  propertyKey="folder"
                  label="Folder"
                  kind="folder"
                  rules={filterRules}
                  folderOptions={mergedFolderOptions}
                  {userOptions}
                  documentOptions={resolvedDocumentOptions}
                  onUpdateRules={(next) => {
                    filterRules = next
                  }}
                />
              </span>
            </th>
            <th scope="col" aria-sort={ariaSortFor('deleted_at')}>
              <span class="folder-th-inner">
                <SortableHeaderButton
                  label="Deleted"
                  class="folder-sort-header"
                  onclick={() => toggleColumnSort('deleted_at')}
                />
                <ColumnFilterMenu
                  propertyKey="deleted_at"
                  label="Deleted"
                  kind="timestamp"
                  rules={filterRules}
                  folderOptions={mergedFolderOptions}
                  {userOptions}
                  documentOptions={resolvedDocumentOptions}
                  onUpdateRules={(next) => {
                    filterRules = next
                  }}
                />
              </span>
            </th>
            <th scope="col" aria-sort={ariaSortFor('updated_at')}>
              <span class="folder-th-inner">
                <SortableHeaderButton
                  label="Updated"
                  class="folder-sort-header"
                  onclick={() => toggleColumnSort('updated_at')}
                />
                <ColumnFilterMenu
                  propertyKey="updated_at"
                  label="Updated"
                  kind="timestamp"
                  rules={filterRules}
                  folderOptions={mergedFolderOptions}
                  {userOptions}
                  documentOptions={resolvedDocumentOptions}
                  onUpdateRules={(next) => {
                    filterRules = next
                  }}
                />
              </span>
            </th>
            <th scope="col" class="folder-col-action trash-col-action">
              <span class="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {#each items as page (page.id)}
            {@const globalIndex = documentIndexById.get(page.id) ?? 0}
            {@const title = documentTitle(page)}
            {@const folderText = docFolderDisplay(page)}
            {@const restorable = canRestoreDocument(page)}
            {@const busy = Boolean(restoringIds[page.id])}
            <tr>
              <th scope="row" data-label="Name">
                <button
                  type="button"
                  class="folder-document folder-table-title-btn"
                  data-page-id={page.id}
                  onclick={() => void onOpenPage(page)}
                  onkeydown={(event) => onkeydown(event, globalIndex)}
                >
                  <span class="folder-doc-title-stack">
                    <span class="folder-document-title">{title}</span>
                  </span>
                </button>
              </th>
              <td data-label="Folder" class="folder-table-meta">
                {folderText}
              </td>
              <td data-label="Deleted" class="folder-table-meta folder-table-date">
                {#if page.deleted_at}
                  <time datetime={page.deleted_at}
                    >{formatTime(page.deleted_at)}</time
                  >
                {:else}
                  —
                {/if}
              </td>
              <td data-label="Updated" class="folder-table-meta folder-table-date">
                <time datetime={page.updated_at}
                  >{formatTime(page.updated_at)}</time
                >
              </td>
              <td data-label="Actions" class="folder-col-action trash-col-action">
                {#if restorable}
                  <button
                    type="button"
                    class="trash-restore-btn"
                    title={`Restore ${title}`}
                    aria-label={`Restore ${title}`}
                    disabled={!networkOnline || busy}
                    onclick={() => void handleRestore(page)}
                  >
                    {busy ? 'Restoring…' : 'Restore'}
                  </button>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if pref.viewMode === 'grid'}
    <div class="folder-doc-grid">
      {#each items as page (page.id)}
        {@const globalIndex = documentIndexById.get(page.id) ?? 0}
        {@const title = documentTitle(page)}
        {@const folderText = docFolderDisplay(page)}
        {@const restorable = canRestoreDocument(page)}
        {@const busy = Boolean(restoringIds[page.id])}
        <article
          class="folder-doc-tile"
          class:folder-deferred={globalIndex >= 16}
        >
          <div class="folder-doc-tile-header">
            <button
              type="button"
              class="folder-document folder-card-link"
              data-page-id={page.id}
              onclick={() => void onOpenPage(page)}
              onkeydown={(event) => onkeydown(event, globalIndex)}
            >
              <span class="folder-doc-tile-title">{title}</span>
            </button>
            {#if restorable}
              <button
                type="button"
                class="trash-restore-btn folder-card-elevated"
                title={`Restore ${title}`}
                aria-label={`Restore ${title}`}
                disabled={!networkOnline || busy}
                onclick={() => void handleRestore(page)}
              >
                {busy ? 'Restoring…' : 'Restore'}
              </button>
            {/if}
          </div>
          <div class="folder-doc-tile-meta">
            <span class="folder-doc-folder-tag">{folderText}</span>
            {#if page.deleted_at}
              <time datetime={page.deleted_at}
                >Deleted {formatTime(page.deleted_at)}</time
              >
            {/if}
          </div>
        </article>
      {/each}
    </div>
  {:else}
    <div class="folder-doc-cards">
      {#each items as page (page.id)}
        {@const globalIndex = documentIndexById.get(page.id) ?? 0}
        {@const title = documentTitle(page)}
        {@const folderText = docFolderDisplay(page)}
        {@const restorable = canRestoreDocument(page)}
        {@const busy = Boolean(restoringIds[page.id])}
        {@const badges = cardPropertyBadges(page)}
        <article class="folder-doc-card">
          <div class="folder-doc-card-header">
            <button
              type="button"
              class="folder-document folder-card-link"
              data-page-id={page.id}
              onclick={() => void onOpenPage(page)}
              onkeydown={(event) => onkeydown(event, globalIndex)}
            >
              <span class="folder-doc-card-title">{title}</span>
            </button>
            {#if restorable}
              <button
                type="button"
                class="trash-restore-btn folder-card-elevated"
                title={`Restore ${title}`}
                aria-label={`Restore ${title}`}
                disabled={!networkOnline || busy}
                onclick={() => void handleRestore(page)}
              >
                {busy ? 'Restoring…' : 'Restore'}
              </button>
            {/if}
          </div>
          <div class="folder-doc-card-body">
            <span class="folder-doc-prop-item folder-doc-prop-folder">
              <span class="folder-doc-prop-key">Folder</span>
              <span class="folder-doc-prop-val">{folderText}</span>
            </span>
            {#each badges as badge (badge.name)}
              <span class="folder-doc-prop-item">
                <span class="folder-doc-prop-key">{badge.name}</span>
                <span class="folder-doc-prop-val">{badge.display}</span>
              </span>
            {/each}
          </div>
          <footer class="folder-doc-card-footer">
            {#if page.deleted_at}
              <span>
                Deleted <time datetime={page.deleted_at}
                  >{formatTime(page.deleted_at)}</time
                >
              </span>
            {/if}
            <span>
              Updated <time datetime={page.updated_at}
                >{formatTime(page.updated_at)}</time
              >
            </span>
          </footer>
        </article>
      {/each}
    </div>
  {/if}
{/snippet}

<ViewLayout width="wide" subtitle={subtitleText}>
  {#snippet titleContent()}
    <span class="trash-view-title">
      <Icon name="trash" size={22} />
      <span>Trash</span>
    </span>
  {/snippet}
  <search class="folder-search-region" aria-label="Search and filter trash">
    <div class="folder-search-bar">
      <label for={searchInputId} class="visually-hidden">
        Search deleted documents
      </label>
      <div
        class="folder-search-input-wrap"
        class:has-value={searchQuery !== ''}
      >
        <Icon name="search" size={14} class="folder-search-icon" />
        <input
          bind:this={searchInputEl}
          id={searchInputId}
          name="q"
          type="search"
          class="folder-search-input"
          placeholder="Search deleted documents…"
          aria-keyshortcuts="/"
          autocomplete="off"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          enterkeyhint="search"
          value={searchQuery}
          onbeforeinput={(event) => {
            if (justFocusedBySlash && event.data === '/') {
              justFocusedBySlash = false
              event.preventDefault()
            }
          }}
          oninput={(event) => {
            if (justFocusedBySlash) {
              justFocusedBySlash = false
              if (event.currentTarget.value === '/') {
                event.currentTarget.value = searchQuery
                return
              }
            }
            searchQuery = event.currentTarget.value
          }}
          onkeydown={(event) => {
            if (justFocusedBySlash && event.key !== '/') {
              justFocusedBySlash = false
            }
            if (event.key === 'Escape') {
              if (searchQuery !== '') {
                event.preventDefault()
                clearSearchOnly()
              } else if (filterPanelOpen) {
                event.preventDefault()
                filterPanelOpen = false
              }
            } else if (
              event.key === 'ArrowDown' &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.metaKey
            ) {
              const firstTarget = document.querySelector<HTMLElement>(
                '.folder-section .folder-document',
              )
              if (firstTarget) {
                event.preventDefault()
                firstTarget.focus()
              }
            }
          }}
        />
        {#if searchQuery !== ''}
          <button
            type="button"
            class="folder-search-clear"
            aria-label="Clear search"
            onclick={clearSearchOnly}
          >
            <Icon name="close" size={12} />
          </button>
        {:else}
          <kbd class="folder-search-kbd" aria-hidden="true">/</kbd>
        {/if}
      </div>
      <button
        type="button"
        class="folder-filter-toggle"
        class:folder-toolbar-filter-redundant={pref.viewMode === 'table'}
        class:active={filterPanelOpen || activeCompleteFilterRules.length > 0}
        aria-expanded={filterPanelOpen}
        aria-controls={quickFiltersPanelId}
        title="Filter deleted documents by property"
        onclick={() => void toggleFilterPanel()}
      >
        <Icon name="filter" size={14} />
        <span>Filter</span>
        {#if activeCompleteFilterRules.length > 0}
          <span class="folder-filter-badge">
            {activeCompleteFilterRules.length}
          </span>
        {/if}
      </button>
      {#if hasActiveSearchOrFilter}
        <button
          type="button"
          class="folder-filter-reset"
          onclick={clearAllSearchAndFilters}
        >
          Clear
        </button>
      {/if}
    </div>

    {#if !filterPanelOpen && activeCompleteFilterEntries.length > 0}
      <ul class="folder-active-filters" aria-label="Active filters">
        {#each activeCompleteFilterEntries as item (item.ruleIndex)}
          <li class="folder-active-chip">
            <button
              type="button"
              class="folder-active-chip-edit"
              onclick={() => {
                filterPanelOpen = true
              }}
            >
              <strong class="folder-active-chip-prop">
                {item.propertyLabel}
              </strong>
              <span class="folder-active-chip-op">{item.operatorText}</span>
              {#if item.colorSwatch}
                <span
                  class="folder-active-chip-swatch"
                  style={`--chip-swatch: ${item.colorSwatch}`}
                  aria-hidden="true"
                ></span>
              {/if}
              {#if item.valueText}
                <span class="folder-active-chip-val">{item.valueText}</span>
              {/if}
            </button>
            <button
              type="button"
              class="folder-active-chip-remove"
              aria-label={`Remove ${item.propertyLabel} filter`}
              onclick={() => removeFilterRuleAt(item.ruleIndex)}
            >
              <Icon name="close" size={11} />
            </button>
          </li>
        {/each}
      </ul>
    {/if}

    {#if filterPanelOpen}
      <div id={quickFiltersPanelId} class="folder-quick-filters">
        <CollectionRuleBuilder
          filter={{ match: 'all', rules: [...filterRules] }}
          canEdit={true}
          heading="Filters"
          ariaLabel="Trash property filters"
          showMatchMode={false}
          propertyPickerMode="select"
          includeFolderProperty={true}
          includeDeletedAtProperty={true}
          embedded={true}
          maxRules={MAX_COLLECTION_RULES}
          {discoveredProperties}
          folderOptions={mergedFolderOptions}
          {userOptions}
          documentOptions={resolvedDocumentOptions}
          onclear={clearQuickFilters}
          onempty={() => {
            filterPanelOpen = false
          }}
          onchange={(next) => {
            filterRules = next.rules
          }}
        />
      </div>
    {/if}
  </search>

  <section
    class="folder-section"
    class:folder-results-updating={loading && pagedDocuments.length > 0}
    aria-busy={loading || undefined}
  >
    <div class="folder-documents-bar">
      <div class="folder-documents-heading-group">
        <h2 id={docsHeadingId} class="folder-section-title">
          Deleted documents
        </h2>
        {#if hasActiveSearchOrFilter && !loading}
          <span class="folder-match-count">
            {filteredDocuments.length} matching
          </span>
        {/if}
      </div>
      <div
        class="folder-toolbar"
        role="toolbar"
        aria-label="Trash view controls"
        use:toolbarFocusgroup
      >
        <SegmentedControl
          ariaLabel="View mode"
          value={pref.viewMode}
          options={VIEW_MODE_OPTIONS}
          onchange={setViewMode}
        />

        <span
          class="folder-toolbar-sep"
          class:folder-toolbar-sort-redundant={pref.viewMode === 'table'}
          role="separator"
          aria-orientation="vertical"
        ></span>

        <div
          class="folder-toolbar-group"
          class:folder-toolbar-sort-redundant={pref.viewMode === 'table'}
          role="group"
          aria-label="Sort"
        >
          <div class="folder-toolbar-field">
            <span class="folder-toolbar-label" aria-hidden="true">Sort</span>
            <div class="folder-toolbar-select-wrap">
              <Select
                ariaLabel="Sort deleted documents by"
                value={pref.sortBy}
                options={SORT_OPTIONS}
                onchange={(next) => setSortBy(next as TrashSortBy)}
              />
            </div>
          </div>
          <button
            type="button"
            class="folder-toolbar-icon-btn"
            title={pref.sortDir === 'asc'
              ? 'Sort descending'
              : 'Sort ascending'}
            aria-label={pref.sortDir === 'asc'
              ? 'Sort descending'
              : 'Sort ascending'}
            onclick={toggleSortDirection}
          >
            <Icon
              name={pref.sortDir === 'asc' ? 'arrow-up' : 'arrow-down'}
              size={14}
            />
          </button>
        </div>

        <span
          class="folder-toolbar-sep"
          role="separator"
          aria-orientation="vertical"
        ></span>

        <div class="folder-toolbar-group" role="group" aria-label="Group">
          <div class="folder-toolbar-field">
            <span class="folder-toolbar-label" aria-hidden="true">Group</span>
            <div class="folder-toolbar-select-wrap">
              <Select
                ariaLabel="Group deleted documents by"
                value={pref.groupBy}
                options={GROUP_OPTIONS}
                onchange={(next) => setGroupBy(next as TrashGroupBy)}
              />
            </div>
          </div>
        </div>
      </div>
    </div>

    <p role="status" class="visually-hidden">{statusAnnouncement}</p>

    {#if error}
      <p class="error">{error}</p>
    {/if}

    {#if loading && pagedDocuments.length === 0}
      <p class="folder-view-empty muted">Loading trash…</p>
    {:else if pagedDocuments.length === 0}
      <div class="folder-view-empty-block">
        <p class="folder-view-empty muted">
          {hasActiveSearchOrFilter
            ? 'No deleted documents match your search or filters.'
            : `Trash is empty. Deleted pages are permanently removed after ${retentionDays} days.`}
        </p>
        {#if hasActiveSearchOrFilter}
          <button
            type="button"
            class="folder-view-new"
            onclick={clearAllSearchAndFilters}
          >
            Clear search and filters
          </button>
        {/if}
      </div>
    {:else if pref.groupBy === 'none'}
      {@render renderDocumentsCollection(pagedDocuments, docsHeadingId)}
    {:else}
      <div class="folder-groups">
        {#each documentGroups as group, groupIndex (group.key)}
          {@const groupHeadingId = `${componentId}-trash-group-${groupIndex}`}
          <details
            class="folder-group"
            class:folder-deferred={groupIndex >= 4}
            open
          >
            <summary id={groupHeadingId} class="folder-group-summary">
              <span class="folder-group-chevron" aria-hidden="true"></span>
              <span class="folder-group-label">{group.label}</span>
              <span class="folder-group-count">{group.items.length}</span>
            </summary>
            <div class="folder-group-body">
              {@render renderDocumentsCollection(group.items, groupHeadingId)}
            </div>
          </details>
        {/each}
      </div>
    {/if}

    {#if hasClientMoreDocuments}
      <div class="folder-load-more">
        <button
          type="button"
          class="folder-view-new"
          onclick={() => {
            clientVisibleLimit += CLIENT_PAGE_LIMIT
          }}
        >
          Load more ({pagedDocuments.length} of {filteredDocuments.length})
        </button>
      </div>
    {/if}
  </section>
</ViewLayout>
