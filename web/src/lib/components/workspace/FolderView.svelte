<script lang="ts">
  import "@/styles/folder-view.css";
  import { tick } from 'svelte'
  import ColumnFilterMenu from '@/lib/components/common/ColumnFilterMenu.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SortIndicator from '@/lib/components/common/SortIndicator.svelte'
  import { syncTableHeaderWrap } from '@/lib/table/tableHeaderWrap'
  import ViewLayout from '@/lib/components/common/ViewLayout.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import CollectionRuleBuilder from './CollectionRuleBuilder.svelte'
  import FolderPropertySchema from './FolderPropertySchema.svelte'
  import { formatTime } from '@/lib/utils/format'
  import { isImeEnter } from '@/lib/utils/keyboard'
  import { isTextEntryTarget } from '@/lib/navigation/focusNavigation'
  import { splitTitleEmoji } from '@/lib/models/page/pageModel'
  import { isColorValue, normalizeColor } from '@/lib/models/page/properties'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'
  import type { DocumentId } from '@/lib/models/ids'
  import {
    fuzzyMatch,
    highlightQuerySegments,
  } from '@/lib/models/workspace/globalSearch'
  import { isCollectionNode } from '@/lib/models/workspace/indexTree'
  import {
    BUILTIN_COLLECTION_PROPERTIES,
    compareDocumentsByProperty,
    defaultCollectionFilter,
    folderFilterProperties,
    formatPropertyDisplayValue,
    groupDocuments,
    groupDocumentsByProperty,
    isCompleteFilterRule,
    MAX_COLLECTION_RULES,
    matchesFilterRules,
    nextDefaultFilterProperty,
    normalizeSortName,
    operatorLabel,
    operatorNeedsValue,
    operatorsForPropertyKind,
    rawDocumentProperty,
    type DiscoveredProperty,
  } from '@/lib/models/workspace/collectionRules'
  import { customEffectiveEntries } from '@/lib/models/workspace/propertySchemas'
  import {
    collectionScopeKey,
    defaultViewPreference,
    folderScopeKey,
    sanitizeViewPreference,
  } from '@/lib/models/workspace/viewPreferences'
  import type {
    CollectionFilterGroup,
    CollectionFilterRule,
    DocumentGroupBy,
    DocumentSortBy,
    DocumentSummary,
    EffectivePropertySchemaEntry,
    PropertySchemaEntry,
    ResolvedFolderPropertySchema,
    SortDirection,
    UserViewPreference,
    ViewMode,
  } from '@/lib/models/types'

  const CLIENT_PAGE_LIMIT = 100
  const SUBFOLDER_PAGE_LIMIT = 24
  const SEARCH_DEBOUNCE_MS = 180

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

  interface Props {
    folder: ResolvedFolder | null
    showNewPage: boolean
    creatingPage: boolean
    canCreatePage: boolean
    canEditFolder?: boolean
    canShareFolder?: boolean
    indexError: string
    treeError: string
    pageTitle: (id: DocumentId) => string
    onnewpage: () => void
    onopenfolder: (folder: ResolvedFolder) => void
    onopenfoldericonpicker?: (
      anchor: HTMLElement,
      folderId: string,
      fallbackOpener?: HTMLElement | null,
    ) => void
    onopenpage: (id: DocumentId) => void
    onsharefolder?: (folder: ResolvedFolder) => void
    oncopyfolderlink?: (folder: ResolvedFolder) => void
    ondeletefolder?: (folder: ResolvedFolder) => void
    onkeydown: (event: KeyboardEvent, index: number) => void
    documents?: readonly DocumentSummary[]
    serverFiltered?: boolean
    loadingDocuments?: boolean
    loadingMoreDocuments?: boolean
    hasMoreDocuments?: boolean
    queryError?: string
    onLoadMore?: () => void
    searchQuery?: string
    searchSnippets?: Readonly<Record<string, string>>
    networkOnline?: boolean
    onSearchQueryChange?: (query: string) => void
    filterRules?: readonly CollectionFilterRule[]
    onFilterRulesChange?: (rules: CollectionFilterRule[]) => void
    filterPanelOpen?: boolean
    onFilterPanelOpenChange?: (open: boolean) => void
    onClearSearchAndFilters?: () => void
    focusSearchTargetBlockId?: string | null
    focusSearchNonce?: number
    onSearchFocused?: (blockId: string) => void
    viewPreference?: UserViewPreference
    onChangeViewPreference?: (
      patch: Partial<Omit<UserViewPreference, 'scope_key'>>,
    ) => void
    canFavorite?: boolean
    folderFavorited?: boolean
    onToggleFolderFavorite?: (folder: ResolvedFolder) => void
    isPageFavorited?: (id: DocumentId) => boolean
    onTogglePageFavorite?: (id: DocumentId) => void
    indexReady?: boolean
    discoveredProperties?: readonly DiscoveredProperty[]
    folderOptions?: ReadonlyArray<{ key: string; label: string }>
    folderNameByKey?: (key: string | null | undefined) => string | null
    userOptions?: ReadonlyArray<{ id: string; username: string }>
    documentOptions?: ReadonlyArray<{ id: string; title: string }>
    onSaveCollectionFilter?: (
      folder: ResolvedFolder,
      filter: CollectionFilterGroup,
    ) => void
    folderPropertySchema?: ResolvedFolderPropertySchema | null
    savingPropertySchema?: boolean
    propertySchemaError?: string
    onSavePropertySchema?: (
      folderKey: string,
      entries: PropertySchemaEntry[],
    ) => Promise<void> | void
  }

  let {
    folder,
    showNewPage,
    creatingPage,
    canCreatePage,
    canEditFolder = false,
    canShareFolder,
    indexError,
    treeError,
    pageTitle,
    onnewpage,
    onopenfolder,
    onopenfoldericonpicker,
    onopenpage,
    onsharefolder,
    oncopyfolderlink,
    ondeletefolder,
    onkeydown,
    documents,
    serverFiltered = false,
    loadingDocuments = false,
    loadingMoreDocuments = false,
    hasMoreDocuments = false,
    queryError = '',
    onLoadMore,
    searchQuery,
    searchSnippets = {},
    networkOnline = true,
    onSearchQueryChange,
    filterRules,
    onFilterRulesChange,
    filterPanelOpen,
    onFilterPanelOpenChange,
    onClearSearchAndFilters,
    focusSearchTargetBlockId = null,
    focusSearchNonce = 0,
    onSearchFocused,
    viewPreference,
    onChangeViewPreference,
    canFavorite = false,
    folderFavorited = false,
    onToggleFolderFavorite,
    isPageFavorited,
    onTogglePageFavorite,
    indexReady = true,
    discoveredProperties = [],
    folderOptions = [],
    folderNameByKey,
    userOptions = [],
    documentOptions = [],
    onSaveCollectionFilter,
    folderPropertySchema = null,
    savingPropertySchema = false,
    propertySchemaError = '',
    onSavePropertySchema,
  }: Props = $props()

  const componentId = $props.id()
  const docsHeadingId = `${componentId}-documents-heading`
  const searchInputId = `${componentId}-search-input`
  const quickFiltersPanelId = `${componentId}-quick-filters`

  let headingEl = $state<HTMLHeadingElement | null>(null)
  let searchInputEl = $state<HTMLInputElement | null>(null)
  let statusAnnouncement = $state('')

  const isCollection = $derived(isCollectionNode(folder))
  const canShareCurrentFolder = $derived(canShareFolder ?? canEditFolder)
  const hasFolderActions = $derived(
    Boolean(
      folder &&
        ((canFavorite && onToggleFolderFavorite) ||
          oncopyfolderlink ||
          (!isCollection && canShareCurrentFolder && onsharefolder) ||
          (canEditFolder && ondeletefolder)),
    ),
  )
  function folderHasDocuments(node: ResolvedFolder): boolean {
    if (node.pages.length > 0) return true
    return node.children.some(
      (child) => !isCollectionNode(child) && folderHasDocuments(child),
    )
  }
  const folderSubtreeEmpty = $derived(
    !folder || isCollection ? true : !folderHasDocuments(folder),
  )
  const scopeKey = $derived(
    folder
      ? isCollection
        ? collectionScopeKey(folder.blockId)
        : folderScopeKey(folder.blockId)
      : 'folder:none',
  )

  let localPref = $state<UserViewPreference>(
    defaultViewPreference('folder:none', false),
  )
  let propertySort = $state<{ name: string; dir: SortDirection } | null>(null)
  let propertyGroup = $state<string | null>(null)
  let lastLocalScope = ''
  let localSearchQuery = $state('')
  let localFilterRules = $state<CollectionFilterRule[]>([])
  let localFilterPanelOpen = $state(false)
  let searchInputDraft = $state('')
  let clientVisibleLimit = $state(CLIENT_PAGE_LIMIT)
  let subfolderVisibleLimit = $state(SUBFOLDER_PAGE_LIMIT)
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let resultAnnouncementTimer: ReturnType<typeof setTimeout> | null = null
  let slashResetTimer: ReturnType<typeof setTimeout> | null = null
  let justFocusedBySlash = false
  let lastAnnouncedResult = ''

  const activeSearchQuery = $derived(
    searchQuery !== undefined ? searchQuery : localSearchQuery,
  )
  const activeFilterRules = $derived(
    filterRules !== undefined ? filterRules : localFilterRules,
  )
  const activeFilterPanelOpen = $derived(
    filterPanelOpen !== undefined ? filterPanelOpen : localFilterPanelOpen,
  )

  const schemaColumns = $derived<EffectivePropertySchemaEntry[]>(
    !isCollection && folderPropertySchema
      ? customEffectiveEntries(folderPropertySchema)
      : [],
  )

  const structuralTimestampKeys = $derived.by(() => {
    if (!folderPropertySchema || isCollection) {
      return { created: true, updated: true }
    }
    const structural = folderPropertySchema.inherited.filter(
      (entry) => entry.structural,
    )
    return {
      created: structural.some((entry) => entry.name === 'created_at'),
      updated: structural.some((entry) => entry.name === 'updated_at'),
    }
  })

  const propertyResolvers = $derived({
    userLabel: (id: string) => {
      const user = userOptions.find((entry) => entry.id === id)
      return user ? `@${user.username}` : id
    },
    documentTitle: (id: string) => {
      const target = resolvedDocumentOptions.find((doc) => doc.id === id)
      return target ? target.title : id
    },
  })

  const activePropertySortEntry = $derived.by(() => {
    const current = propertySort
    if (!current) return null
    const lower = current.name.toLowerCase()
    return (
      schemaColumns.find((entry) => entry.name.toLowerCase() === lower) ?? null
    )
  })

  const activePropertyGroupEntry = $derived.by(() => {
    const current = propertyGroup
    if (!current) return null
    const lower = current.toLowerCase()
    return (
      schemaColumns.find((entry) => entry.name.toLowerCase() === lower) ?? null
    )
  })

  const folderFilterTarget = $derived.by(() => {
    if (!folder || isCollection) {
      return { properties: [...discoveredProperties], hasSchema: false }
    }
    const folderDocs =
      documents && documents.length > 0
        ? [...folder.pages, ...documents]
        : folder.pages
    return folderFilterProperties(
      folderPropertySchema,
      folderDocs,
      discoveredProperties,
    )
  })

  const resolvedDocumentOptions = $derived.by(() => {
    if (documentOptions.length > 0) return documentOptions
    const seen = new Set<string>()
    const out: Array<{ id: string; title: string }> = []
    for (const doc of [...(documents ?? []), ...(folder?.pages ?? [])]) {
      if (seen.has(doc.id)) continue
      seen.add(doc.id)
      out.push({ id: doc.id, title: pageTitle(doc.id) })
    }
    return out
  })

  const hasSubfolders = $derived(
    !isCollection && (folder?.children.length ?? 0) > 0,
  )

  const searchPlaceholder = $derived(
    isCollection
      ? 'Search documents in collection…'
      : hasSubfolders
        ? 'Search documents and subfolders…'
        : 'Search documents…',
  )

  const searchAccessibleLabel = $derived(
    isCollection
      ? 'Search documents in collection'
      : hasSubfolders
        ? 'Search documents and subfolders'
        : 'Search documents',
  )

  $effect(() => {
    if (scopeKey !== lastLocalScope) {
      lastLocalScope = scopeKey
      localPref = defaultViewPreference(scopeKey, isCollection)
      propertySort = null
      propertyGroup = null
      localSearchQuery = ''
      localFilterRules = []
      localFilterPanelOpen = false
      clientVisibleLimit = CLIENT_PAGE_LIMIT
      subfolderVisibleLimit = SUBFOLDER_PAGE_LIMIT
      lastAnnouncedResult = ''
    }
  })

  $effect(() => {
    const incoming = activeSearchQuery
    if (searchDebounceTimer === null && searchInputDraft !== incoming) {
      searchInputDraft = incoming
    }
  })

  $effect(() => {
    return () => {
      if (searchDebounceTimer !== null) {
        clearTimeout(searchDebounceTimer)
        searchDebounceTimer = null
      }
      if (slashResetTimer !== null) {
        clearTimeout(slashResetTimer)
        slashResetTimer = null
      }
    }
  })

  $effect(() => {
    const currentId = folder?.blockId ?? null
    const targetId = focusSearchTargetBlockId
    const nonce = focusSearchNonce
    if (!currentId || !targetId || targetId !== currentId || nonce === 0) return
    void tick().then(() => {
      searchInputEl?.focus()
      onSearchFocused?.(currentId)
    })
  })

  function commitSearchQuery(next: string, immediate: boolean): void {
    searchInputDraft = next
    if (searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer)
      searchDebounceTimer = null
    }
    if (!onSearchQueryChange) {
      localSearchQuery = next
      return
    }
    if (immediate || next === '') {
      onSearchQueryChange(next)
      return
    }
    const callback = onSearchQueryChange
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null
      callback(next)
    }, SEARCH_DEBOUNCE_MS)
  }

  function updateFilterRules(next: CollectionFilterRule[]): void {
    if (onFilterRulesChange) {
      onFilterRulesChange(next)
    } else {
      localFilterRules = next
    }
  }

  function setFilterPanelOpen(open: boolean): void {
    if (onFilterPanelOpenChange) {
      onFilterPanelOpenChange(open)
    } else {
      localFilterPanelOpen = open
    }
  }

  async function toggleFilterPanel(): Promise<void> {
    const nextOpen = !activeFilterPanelOpen
    if (nextOpen && activeFilterRules.length === 0) {
      const targetProps = folderFilterTarget.properties
      const defaultProperty = nextDefaultFilterProperty(targetProps, [])
      const matched = targetProps.find(
        (prop) => prop.name.toLowerCase() === defaultProperty.toLowerCase(),
      )
      const defaultOp = matched
        ? (operatorsForPropertyKind(matched.kind)[0] ?? 'equals')
        : 'contains'
      updateFilterRules([
        {
          property: defaultProperty,
          operator: defaultOp,
          ...(operatorNeedsValue(defaultOp) ? { value: '' } : {}),
        },
      ])
    }
    setFilterPanelOpen(nextOpen)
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

  function formatFilterPropertyLabel(propertyName: string): string {
    const lower = propertyName.trim().toLowerCase()
    const builtin = BUILTIN_COLLECTION_PROPERTIES.find(
      (prop) => prop.key === lower,
    )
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
    const prop = folderFilterTarget.properties.find(
      (entry) => entry.name.toLowerCase() === lower,
    )
    const kind =
      BUILTIN_COLLECTION_PROPERTIES.find((entry) => entry.key === lower)
        ?.kind ??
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
      valueText = folderOptions.find((f) => f.key === raw)?.label ?? raw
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

  function removeFilterRuleAt(ruleIndex: number): void {
    const removed = activeFilterRules[ruleIndex]
    const next = activeFilterRules.filter((_, idx) => idx !== ruleIndex)
    const cleaned =
      !activeFilterPanelOpen && !next.some(isCompleteFilterRule) ? [] : next
    updateFilterRules(cleaned)
    if (cleaned.length === 0) {
      setFilterPanelOpen(false)
    }
    if (removed) {
      statusAnnouncement = `Removed filter for ${formatFilterPropertyLabel(removed.property)}.`
    }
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

  function clearSearchOnly(): void {
    commitSearchQuery('', true)
    statusAnnouncement = 'Search cleared.'
    searchInputEl?.focus()
  }

  function clearQuickFilters(): void {
    updateFilterRules([])
    statusAnnouncement = 'Filters cleared.'
  }

  function clearAllSearchAndFilters(): void {
    if (searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer)
      searchDebounceTimer = null
    }
    searchInputDraft = ''
    setFilterPanelOpen(false)
    if (onClearSearchAndFilters) {
      onClearSearchAndFilters()
    } else {
      localSearchQuery = ''
      localFilterRules = []
    }
    statusAnnouncement = 'Search and filters cleared.'
    searchInputEl?.focus()
  }

  const activePref = $derived(
    viewPreference
      ? sanitizeViewPreference(scopeKey, viewPreference, isCollection)
      : sanitizeViewPreference(scopeKey, localPref, isCollection),
  )

  function applyPreferencePatch(
    patch: Partial<Omit<UserViewPreference, 'scope_key'>>,
    announcement: string,
  ): void {
    const next = sanitizeViewPreference(
      scopeKey,
      { ...activePref, ...patch },
      isCollection,
    )
    if (onChangeViewPreference) {
      onChangeViewPreference(patch)
    } else {
      localPref = next
    }
    statusAnnouncement = announcement
  }

  function setViewMode(mode: ViewMode): void {
    if (activePref.view_mode === mode) return
    const labels: Record<ViewMode, string> = {
      table: 'Table',
      grid: 'Grid',
      card: 'Card',
    }
    applyPreferencePatch(
      { view_mode: mode },
      `Switched to ${labels[mode]} view.`,
    )
  }

  function sortLabel(sortBy: DocumentSortBy): string {
    switch (sortBy) {
      case 'manual':
        return 'Custom order'
      case 'updated_at':
        return 'Updated'
      case 'created_at':
        return 'Created'
      case 'name':
        return 'Name'
    }
  }

  function groupLabel(groupBy: DocumentGroupBy): string {
    switch (groupBy) {
      case 'none':
        return 'None'
      case 'updated_at':
        return 'Updated'
      case 'created_at':
        return 'Created'
      case 'name':
        return 'Name'
    }
  }

  function setSortBy(nextSort: DocumentSortBy): void {
    const defaultDir: SortDirection = nextSort === 'name' ? 'asc' : 'desc'
    applyPreferencePatch(
      { sort_by: nextSort, sort_dir: defaultDir },
      nextSort === 'manual'
        ? 'Sorted by Custom order.'
        : `Sorted by ${sortLabel(nextSort)}, ${defaultDir === 'asc' ? 'ascending' : 'descending'}.`,
    )
  }

  function defaultPropertySortDir(
    entry: EffectivePropertySchemaEntry,
  ): SortDirection {
    return entry.type === 'date' ||
      entry.type === 'integer' ||
      entry.type === 'float'
      ? 'desc'
      : 'asc'
  }

  function setSortSelection(nextSort: string): void {
    if (nextSort.startsWith('prop:')) {
      const name = nextSort.slice(5)
      const entry = schemaColumns.find((item) => item.name === name)
      if (!entry) return
      const dir = defaultPropertySortDir(entry)
      propertySort = { name: entry.name, dir }
      statusAnnouncement = `Sorted by ${entry.name}, ${dir === 'asc' ? 'ascending' : 'descending'}.`
      return
    }
    propertySort = null
    setSortBy(nextSort as DocumentSortBy)
  }

  function toggleSortDirection(): void {
    if (propertySort && activePropertySortEntry) {
      const nextDir: SortDirection = propertySort.dir === 'asc' ? 'desc' : 'asc'
      propertySort = { name: activePropertySortEntry.name, dir: nextDir }
      statusAnnouncement = `Sorted by ${activePropertySortEntry.name}, ${nextDir === 'asc' ? 'ascending' : 'descending'}.`
      return
    }
    if (activePref.sort_by === 'manual') return
    const nextDir: SortDirection = activePref.sort_dir === 'asc' ? 'desc' : 'asc'
    applyPreferencePatch(
      { sort_dir: nextDir },
      `Sorted by ${sortLabel(activePref.sort_by)}, ${nextDir === 'asc' ? 'ascending' : 'descending'}.`,
    )
  }

  function toggleColumnSort(column: 'name' | 'updated_at' | 'created_at'): void {
    const hadPropertySort = propertySort !== null
    propertySort = null
    const nextDir: SortDirection =
      !hadPropertySort && activePref.sort_by === column
        ? activePref.sort_dir === 'asc'
          ? 'desc'
          : 'asc'
        : column === 'name'
          ? 'asc'
          : 'desc'
    applyPreferencePatch(
      { sort_by: column, sort_dir: nextDir },
      `Sorted by ${sortLabel(column)}, ${nextDir === 'asc' ? 'ascending' : 'descending'}.`,
    )
  }

  function togglePropertyColumnSort(entry: EffectivePropertySchemaEntry): void {
    const current = propertySort
    const isSame =
      current !== null &&
      current.name.toLowerCase() === entry.name.toLowerCase()
    const nextDir: SortDirection = isSame
      ? current.dir === 'asc'
        ? 'desc'
        : 'asc'
      : defaultPropertySortDir(entry)
    propertySort = { name: entry.name, dir: nextDir }
    statusAnnouncement = `Sorted by ${entry.name}, ${nextDir === 'asc' ? 'ascending' : 'descending'}.`
  }

  function setGroupBy(nextGroup: DocumentGroupBy): void {
    const patch: Partial<Omit<UserViewPreference, 'scope_key'>> = {
      group_by: nextGroup,
    }
    if (
      nextGroup !== 'none' &&
      activePref.sort_by === 'manual' &&
      (nextGroup === 'created_at' ||
        nextGroup === 'updated_at' ||
        nextGroup === 'name')
    ) {
      patch.sort_by = nextGroup
      patch.sort_dir = nextGroup === 'name' ? 'asc' : 'desc'
    }
    applyPreferencePatch(
      patch,
      nextGroup === 'none'
        ? 'Grouping cleared.'
        : `Grouped by ${groupLabel(nextGroup)}.`,
    )
  }

  function setGroupSelection(nextGroup: string): void {
    if (nextGroup.startsWith('prop:')) {
      const name = nextGroup.slice(5)
      const entry = schemaColumns.find((item) => item.name === name)
      if (!entry) return
      propertyGroup = entry.name
      statusAnnouncement = `Grouped by ${entry.name}.`
      return
    }
    propertyGroup = null
    setGroupBy(nextGroup as DocumentGroupBy)
  }

  function ariaSortFor(
    column: 'name' | 'updated_at' | 'created_at',
  ): 'ascending' | 'descending' | undefined {
    if (activePropertySortEntry) return undefined
    if (activePref.sort_by !== column) return undefined
    return activePref.sort_dir === 'asc' ? 'ascending' : 'descending'
  }

  function ariaSortForProperty(
    entry: EffectivePropertySchemaEntry,
  ): 'ascending' | 'descending' | undefined {
    const current = propertySort
    if (
      !current ||
      !activePropertySortEntry ||
      activePropertySortEntry.name.toLowerCase() !== entry.name.toLowerCase()
    ) {
      return undefined
    }
    return current.dir === 'asc' ? 'ascending' : 'descending'
  }

  const activeSortValue = $derived(
    activePropertySortEntry
      ? `prop:${activePropertySortEntry.name}`
      : activePref.sort_by,
  )
  const activeSortDir = $derived(
    activePropertySortEntry && propertySort
      ? propertySort.dir
      : activePref.sort_dir,
  )
  const activeGroupValue = $derived(
    activePropertyGroupEntry
      ? `prop:${activePropertyGroupEntry.name}`
      : activePref.group_by,
  )

  const displayDocuments = $derived.by((): readonly DocumentSummary[] => {
    const currentSort = propertySort
    if (activePropertySortEntry && currentSort) {
      const source =
        !hasActiveSearchOrFilter &&
        folder &&
        folder.pages.length > (documents?.length ?? 0)
          ? folder.pages
          : (documents ?? folder?.pages ?? [])
      return [...source].sort((left, right) =>
        compareDocumentsByProperty(
          left,
          right,
          activePropertySortEntry,
          currentSort.dir,
          propertyResolvers,
        ),
      )
    }
    if (documents !== undefined) return documents
    const base = folder?.pages ?? []
    if (activePref.sort_by === 'manual') return base
    const dir = activePref.sort_dir === 'asc' ? 1 : -1
    return [...base].sort((left, right) => {
      if (activePref.sort_by === 'name') {
        const lt = normalizeSortName(pageTitle(left.id))
        const rt = normalizeSortName(pageTitle(right.id))
        if (lt !== rt) return lt < rt ? -dir : dir
      } else if (activePref.sort_by === 'created_at') {
        const diff = Date.parse(left.created_at) - Date.parse(right.created_at)
        if (diff !== 0) return diff * dir
      } else {
        const diff = Date.parse(left.updated_at) - Date.parse(right.updated_at)
        if (diff !== 0) return diff * dir
      }
      return left.id < right.id ? -dir : left.id > right.id ? dir : 0
    })
  })

  const activeCompleteFilterRules = $derived(
    activeFilterRules.filter(isCompleteFilterRule),
  )

  const activeCompleteFilterEntries = $derived.by(() => {
    const out: Array<{
      ruleIndex: number
      rule: CollectionFilterRule
      propertyLabel: string
      operatorText: string
      valueText: string
      colorSwatch: string | null
    }> = []
    for (let index = 0; index < activeFilterRules.length; index += 1) {
      const rule = activeFilterRules[index]
      if (!isCompleteFilterRule(rule)) continue
      out.push({
        ruleIndex: index,
        rule,
        ...describeFilterRule(rule),
      })
    }
    return out
  })

  const trimmedActiveSearch = $derived(activeSearchQuery.trim())

  const hasActiveSearchOrFilter = $derived(
    searchInputDraft.trim() !== '' ||
      trimmedActiveSearch !== '' ||
      activeCompleteFilterRules.length > 0,
  )

  const maxQuickFilterRules = $derived.by(() => {
    const savedCount = isCollection
      ? (folder?.collectionFilter?.rules.length ?? 0)
      : 0
    return Math.max(0, MAX_COLLECTION_RULES - savedCount)
  })

  const filteredDocuments = $derived.by((): readonly DocumentSummary[] => {
    if (serverFiltered) return displayDocuments
    const q = trimmedActiveSearch
    if (q === '' && activeCompleteFilterRules.length === 0) {
      return displayDocuments
    }
    return displayDocuments.filter((doc) => {
      const title = pageTitle(doc.id)
      if (q !== '' && !fuzzyMatch(q, title)) return false
      if (
        activeCompleteFilterRules.length > 0 &&
        !matchesFilterRules(doc, activeCompleteFilterRules, title)
      ) {
        return false
      }
      return true
    })
  })

  $effect(() => {
    void scopeKey
    void activeSearchQuery
    void activeCompleteFilterRules.length
    void activePref.sort_by
    void activePref.sort_dir
    void activePref.group_by
    clientVisibleLimit = CLIENT_PAGE_LIMIT
  })

  $effect(() => {
    void scopeKey
    void searchInputDraft
    subfolderVisibleLimit = SUBFOLDER_PAGE_LIMIT
  })

  $effect(() => {
    const active = hasActiveSearchOrFilter
    const busy = loadingDocuments
    const docCount = filteredDocuments.length
    const more = hasMoreDocuments
    const subCount = filteredChildren.length
    const searchingSubfolders = hasSubfolders && searchInputDraft.trim() !== ''
    if (resultAnnouncementTimer !== null) {
      clearTimeout(resultAnnouncementTimer)
      resultAnnouncementTimer = null
    }
    if (!active || busy) {
      if (!active) lastAnnouncedResult = ''
      return
    }
    const docPart =
      docCount === 0
        ? 'No matching documents'
        : `${docCount}${more ? '+' : ''} matching ${docCount === 1 && !more ? 'document' : 'documents'}`
    const subPart =
      searchingSubfolders && subCount > 0
        ? `, ${subCount} matching ${subCount === 1 ? 'subfolder' : 'subfolders'}`
        : ''
    const nextText = `${docPart}${subPart}.`
    if (nextText === lastAnnouncedResult) return
    resultAnnouncementTimer = setTimeout(() => {
      resultAnnouncementTimer = null
      lastAnnouncedResult = nextText
      statusAnnouncement = nextText
    }, 320)
    return () => {
      if (resultAnnouncementTimer !== null) {
        clearTimeout(resultAnnouncementTimer)
        resultAnnouncementTimer = null
      }
    }
  })

  const hasClientMoreDocuments = $derived(
    !hasMoreDocuments && filteredDocuments.length > clientVisibleLimit,
  )

  const pagedDocuments = $derived(
    hasClientMoreDocuments
      ? filteredDocuments.slice(0, clientVisibleLimit)
      : filteredDocuments,
  )

  const filteredChildren = $derived.by((): readonly ResolvedFolder[] => {
    if (!folder || isCollection) return []
    const q = searchInputDraft.trim()
    if (q === '') return folder.children
    return folder.children.filter((child) => fuzzyMatch(q, child.name))
  })

  const visibleChildren = $derived(
    filteredChildren.length > subfolderVisibleLimit
      ? filteredChildren.slice(0, subfolderVisibleLimit)
      : filteredChildren,
  )

  const hiddenSubfolderCount = $derived(
    Math.max(0, filteredChildren.length - visibleChildren.length),
  )

  const VIEW_MODE_OPTIONS: readonly SegmentedOption<ViewMode>[] = [
    { value: 'table', label: 'Table', icon: 'view-table' },
    { value: 'grid', label: 'Grid', icon: 'view-grid' },
    { value: 'card', label: 'Card', icon: 'view-card' },
  ]

  const groupOptions = $derived<SelectOption[]>([
    { value: 'none', label: 'None' },
    { value: 'updated_at', label: 'Updated' },
    { value: 'created_at', label: 'Created' },
    { value: 'name', label: 'Name' },
    ...schemaColumns.map((entry) => ({
      value: `prop:${entry.name}`,
      label: entry.name,
      group: 'Properties',
    })),
  ])

  const sortOptions = $derived<SelectOption[]>([
    ...(!isCollection ? [{ value: 'manual', label: 'Custom order' }] : []),
    { value: 'updated_at', label: 'Updated' },
    { value: 'created_at', label: 'Created' },
    { value: 'name', label: 'Name' },
    ...schemaColumns.map((entry) => ({
      value: `prop:${entry.name}`,
      label: entry.name,
      group: 'Properties',
    })),
  ])

  const documentGroups = $derived(
    activePropertyGroupEntry
      ? groupDocumentsByProperty(
          pagedDocuments,
          activePropertyGroupEntry,
          propertyResolvers,
        )
      : groupDocuments(
          pagedDocuments,
          activePref.group_by,
          new Date(),
          activePref.sort_by,
          activePref.sort_dir,
          (doc) => pageTitle(doc.id),
        ),
  )

  const documentIndexById = $derived.by(() => {
    const map = new Map<DocumentId, number>()
    for (let index = 0; index < pagedDocuments.length; index += 1) {
      map.set(pagedDocuments[index].id, index)
    }
    return map
  })

  const collectionHasNoRules = $derived(
    isCollection && (folder?.collectionFilter?.rules.length ?? 0) === 0,
  )

  const subtitleText = $derived.by(() => {
    const count = filteredDocuments.length
    const noun =
      count === 1 && !hasMoreDocuments ? 'document' : 'documents'
    const countLabel = hasActiveSearchOrFilter
      ? `${count}${hasMoreDocuments ? '+' : ''} matching ${noun}`
      : `${count}${hasMoreDocuments ? '+' : ''} ${noun}`
    return isCollection ? `Dynamic collection · ${countLabel}` : countLabel
  })

  function propertyCellDisplay(
    doc: DocumentSummary,
    entry: EffectivePropertySchemaEntry,
  ): { text: string; colorSwatch: string | null } | null {
    const raw = rawDocumentProperty(doc, entry.name)
    const text = formatPropertyDisplayValue(raw, entry, propertyResolvers)
    if (text === null) return null
    let colorSwatch: string | null = null
    if (entry.type === 'color') {
      const normalized = normalizeColor(text)
      if (isColorValue(normalized)) colorSwatch = normalized
    }
    return { text, colorSwatch }
  }

  function cardPropertyBadges(
    doc: DocumentSummary,
  ): Array<{ name: string; display: string; colorSwatch?: string | null }> {
    const badges: Array<{
      name: string
      display: string
      colorSwatch?: string | null
    }> = []
    const seen = new Set<string>()
    for (const entry of schemaColumns) {
      const lower = entry.name.toLowerCase()
      seen.add(lower)
      const cell = propertyCellDisplay(doc, entry)
      if (!cell) continue
      badges.push({
        name: entry.name,
        display: cell.text,
        colorSwatch: cell.colorSwatch,
      })
      if (badges.length >= 6) return badges
    }
    const maxTotal = schemaColumns.length > 0 ? 6 : 4
    for (const [key, raw] of Object.entries(doc.properties ?? {})) {
      if (SYSTEM_PROPERTY_KEYS.has(key) || seen.has(key.toLowerCase())) continue
      const display = formatPropertyDisplayValue(
        raw,
        undefined,
        propertyResolvers,
      )
      if (!display) continue
      badges.push({ name: key, display })
      if (badges.length >= maxTotal) break
    }
    return badges
  }

  function documentFolderLabel(doc: DocumentSummary): string | null {
    const key =
      typeof doc.properties?.folder === 'string' ? doc.properties.folder : null
    if (!key) return null
    return folderNameByKey?.(key) ?? null
  }

  function toolbarFocusgroup(node: HTMLElement) {
    node.setAttribute('focusgroup', 'toolbar wrap')
    const nativeFocusgroup = 'focusGroup' in HTMLElement.prototype
    if (nativeFocusgroup) return {}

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

    const observer = new MutationObserver(() => {
      syncTabIndex(document.activeElement as HTMLElement | null)
    })
    observer.observe(node, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled'],
    })

    node.addEventListener('keydown', onKeydown)
    node.addEventListener('focusin', onFocusIn)
    return {
      destroy() {
        observer.disconnect()
        node.removeEventListener('keydown', onKeydown)
        node.removeEventListener('focusin', onFocusIn)
      },
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} onkeyup={handleWindowKeyup} />

{#snippet folderHeaderActions()}
  {#if folder}
    <div
      class="folder-actions"
      role="group"
      aria-label={isCollection ? 'Collection actions' : 'Folder actions'}
    >
      {#if canFavorite && onToggleFolderFavorite}
        <button
          type="button"
          class="icon-button borderless"
          class:favorite-active={folderFavorited}
          aria-pressed={folderFavorited}
          title={folderFavorited ? 'Remove from Favorites' : 'Add to Favorites'}
          aria-label={folderFavorited
            ? 'Remove from Favorites'
            : 'Add to Favorites'}
          onclick={() => onToggleFolderFavorite(folder)}
        >
          <Icon name={folderFavorited ? 'star-filled' : 'star'} />
        </button>
      {/if}
      {#if oncopyfolderlink}
        <button
          type="button"
          class="icon-button borderless"
          title={isCollection ? 'Copy link to collection' : 'Copy link to folder'}
          aria-label={isCollection
            ? 'Copy link to collection'
            : 'Copy link to folder'}
          onmousedown={(event) => event.preventDefault()}
          onclick={() => oncopyfolderlink(folder)}
        >
          <Icon name="copy" />
        </button>
      {/if}
      {#if !isCollection && canShareCurrentFolder && onsharefolder}
        <button
          type="button"
          class="icon-button borderless"
          title="Share folder"
          aria-label="Share folder"
          onclick={() => onsharefolder(folder)}
        >
          <Icon name="share" />
        </button>
      {/if}
      {#if canEditFolder && ondeletefolder}
        <button
          type="button"
          class="icon-button danger"
          title={isCollection ? 'Delete collection' : 'Delete folder'}
          aria-label={isCollection ? 'Delete collection' : 'Delete folder'}
          onclick={() => ondeletefolder(folder)}
        >
          <Icon name="trash" />
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet renderSnippet(snippet: string | undefined)}
  {#if trimmedActiveSearch !== '' && snippet}
    <span class="folder-doc-snippet">
      {#each highlightQuerySegments(snippet, trimmedActiveSearch) as segment}
        {#if segment.match}<mark>{segment.text}</mark>{:else}{segment.text}{/if}
      {/each}
    </span>
  {/if}
{/snippet}

{#snippet folderHeaderCell(
  regionLabelledBy: string,
  propertyKey: string,
  label: string,
  kind: Parameters<typeof operatorsForPropertyKind>[0],
  options: readonly string[],
  ariaSort: 'ascending' | 'descending' | undefined,
  colspan: number | undefined,
  onSort: (() => void) | null,
)}
  {@const headerLabelId = `${regionLabelledBy}-col-${propertyKey}`}
  {@const sortButtonAttrs: Record<string, string> = {
    'aria-description': 'Sortable',
  }}
  <th
    scope="col"
    {colspan}
    aria-labelledby={headerLabelId}
    aria-sort={ariaSort}
  >
    <div class="table-column-cell">
      <div class="table-column-content" id={headerLabelId}>
        {#if onSort}
          <button
            type="button"
            class="table-column-button"
            {...sortButtonAttrs}
            onclick={onSort}
          >
            <span class="table-column-name">{label}</span>
          </button>
        {:else}
          <div class="table-column-button">
            <span class="table-column-name">{label}</span>
          </div>
        {/if}
      </div>
      <span class="table-column-actions">
        {#if onSort}
          <button
            type="button"
            class="table-column-sort"
            aria-label={`Sort by ${label}`}
            {...sortButtonAttrs}
            onclick={onSort}
          >
            <SortIndicator />
          </button>
        {/if}
        <ColumnFilterMenu
          {propertyKey}
          {label}
          {kind}
          {options}
          rules={activeFilterRules}
          {folderOptions}
          {userOptions}
          documentOptions={resolvedDocumentOptions}
          onUpdateRules={updateFilterRules}
        />
      </span>
    </div>
  </th>
{/snippet}

{#snippet renderDocumentsCollection(
  items: readonly DocumentSummary[],
  regionLabelledBy: string,
)}
  {@const hasFavoriteCol = Boolean(canFavorite && onTogglePageFavorite)}
  {@const lastHeaderKey = structuralTimestampKeys.created
    ? 'created_at'
    : structuralTimestampKeys.updated
      ? 'updated_at'
      : schemaColumns.length > 0
        ? `prop:${schemaColumns[schemaColumns.length - 1]!.name}`
        : isCollection
          ? 'folder'
          : 'name'}
  {#if activePref.view_mode === 'table'}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      tabindex="0"
      role="region"
      aria-labelledby={regionLabelledBy}
      class="folder-table-region"
    >
      <table class="folder-table" {@attach syncTableHeaderWrap}>
        <thead>
          <tr>
            {@render folderHeaderCell(
              regionLabelledBy,
              'title',
              'Name',
              'title',
              [],
              ariaSortFor('name'),
              hasFavoriteCol && lastHeaderKey === 'name' ? 2 : undefined,
              () => toggleColumnSort('name'),
            )}
            {#if isCollection}
              {@render folderHeaderCell(
                regionLabelledBy,
                'folder',
                'Folder',
                'folder',
                [],
                undefined,
                hasFavoriteCol && lastHeaderKey === 'folder' ? 2 : undefined,
                null,
              )}
            {/if}
            {#each schemaColumns as entry (entry.name)}
              {@const matchedProp = folderFilterTarget.properties.find(
                (prop) => prop.name.toLowerCase() === entry.name.toLowerCase(),
              )}
              {@render folderHeaderCell(
                regionLabelledBy,
                entry.name,
                entry.name,
                matchedProp?.kind ?? 'string',
                matchedProp?.options ?? [],
                ariaSortForProperty(entry),
                hasFavoriteCol && lastHeaderKey === `prop:${entry.name}`
                  ? 2
                  : undefined,
                () => togglePropertyColumnSort(entry),
              )}
            {/each}
            {#if structuralTimestampKeys.updated}
              {@render folderHeaderCell(
                regionLabelledBy,
                'updated_at',
                'Updated',
                'timestamp',
                [],
                ariaSortFor('updated_at'),
                hasFavoriteCol && lastHeaderKey === 'updated_at'
                  ? 2
                  : undefined,
                () => toggleColumnSort('updated_at'),
              )}
            {/if}
            {#if structuralTimestampKeys.created}
              {@render folderHeaderCell(
                regionLabelledBy,
                'created_at',
                'Created',
                'timestamp',
                [],
                ariaSortFor('created_at'),
                hasFavoriteCol && lastHeaderKey === 'created_at'
                  ? 2
                  : undefined,
                () => toggleColumnSort('created_at'),
              )}
            {/if}
          </tr>
        </thead>
        <tbody>
          {#each items as page (page.id)}
            {@const globalIndex = documentIndexById.get(page.id) ?? 0}
            {@const title = pageTitle(page.id)}
            {@const favorited = isPageFavorited?.(page.id) ?? false}
            {@const folderLabel = isCollection ? documentFolderLabel(page) : null}
            {@const snippet = searchSnippets[page.id]}
            <tr>
              <th scope="row" data-label="Name">
                <button
                  type="button"
                  class="folder-document folder-table-title-btn"
                  data-page-id={page.id}
                  onclick={() => onopenpage(page.id)}
                  onkeydown={(event) => onkeydown(event, globalIndex)}
                >
                  <span class="folder-doc-title-stack">
                    <span class="folder-document-title">{title}</span>
                    {@render renderSnippet(snippet)}
                  </span>
                </button>
              </th>
              {#if isCollection}
                <td data-label="Folder" class="folder-table-meta">
                  {folderLabel ?? '—'}
                </td>
              {/if}
              {#each schemaColumns as entry (entry.name)}
                {@const cell = propertyCellDisplay(page, entry)}
                <td
                  data-label={entry.name}
                  class="folder-table-meta folder-table-prop"
                  class:folder-table-num={entry.type === 'integer' ||
                    entry.type === 'float'}
                >
                  {#if cell}
                    {#if cell.colorSwatch}
                      <span
                        class="folder-active-chip-swatch"
                        style={`--chip-swatch: ${cell.colorSwatch}`}
                        aria-hidden="true"
                      ></span>
                    {/if}
                    <span>{cell.text}</span>
                  {:else}
                    —
                  {/if}
                </td>
              {/each}
              {#if structuralTimestampKeys.updated}
                <td data-label="Updated" class="folder-table-meta folder-table-date">
                  <time datetime={page.updated_at}
                    >{formatTime(page.updated_at)}</time
                  >
                </td>
              {/if}
              {#if structuralTimestampKeys.created}
                <td data-label="Created" class="folder-table-meta folder-table-date">
                  <time datetime={page.created_at}
                    >{formatTime(page.created_at)}</time
                  >
                </td>
              {/if}
              {#if canFavorite && onTogglePageFavorite}
                <td data-label="Favorite" class="folder-col-action">
                  <button
                    type="button"
                    class="icon-button borderless folder-fav-btn"
                    class:favorite-active={favorited}
                    aria-pressed={favorited}
                    title={favorited
                      ? `Remove ${title} from Favorites`
                      : `Add ${title} to Favorites`}
                    aria-label={favorited
                      ? `Remove ${title} from Favorites`
                      : `Add ${title} to Favorites`}
                    onclick={() => onTogglePageFavorite(page.id)}
                  >
                    <Icon name={favorited ? 'star-filled' : 'star'} size={14} />
                  </button>
                </td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if activePref.view_mode === 'grid'}
    <div class="folder-doc-grid">
      {#each items as page (page.id)}
        {@const globalIndex = documentIndexById.get(page.id) ?? 0}
        {@const title = pageTitle(page.id)}
        {@const favorited = isPageFavorited?.(page.id) ?? false}
        {@const folderLabel = isCollection ? documentFolderLabel(page) : null}
        {@const snippet = searchSnippets[page.id]}
        <article
          class="folder-doc-tile"
          class:folder-deferred={globalIndex >= 16}
        >
          <div class="folder-doc-tile-header">
            <button
              type="button"
              class="folder-document folder-card-link"
              data-page-id={page.id}
              onclick={() => onopenpage(page.id)}
              onkeydown={(event) => onkeydown(event, globalIndex)}
            >
              <span class="folder-doc-tile-title">{title}</span>
            </button>
            {#if canFavorite && onTogglePageFavorite}
              <button
                type="button"
                class="icon-button borderless folder-fav-btn folder-card-elevated"
                class:favorite-active={favorited}
                aria-pressed={favorited}
                title={favorited
                  ? `Remove ${title} from Favorites`
                  : `Add ${title} to Favorites`}
                aria-label={favorited
                  ? `Remove ${title} from Favorites`
                  : `Add ${title} to Favorites`}
                onclick={() => onTogglePageFavorite(page.id)}
              >
                <Icon name={favorited ? 'star-filled' : 'star'} size={14} />
              </button>
            {/if}
          </div>
          {@render renderSnippet(snippet)}
          <div class="folder-doc-tile-meta">
            {#if folderLabel}
              <span class="folder-doc-folder-tag">{folderLabel}</span>
            {/if}
            <time datetime={page.updated_at}>{formatTime(page.updated_at)}</time>
          </div>
        </article>
      {/each}
    </div>
  {:else}
    <div class="folder-doc-cards">
      {#each items as page (page.id)}
        {@const globalIndex = documentIndexById.get(page.id) ?? 0}
        {@const title = pageTitle(page.id)}
        {@const favorited = isPageFavorited?.(page.id) ?? false}
        {@const folderLabel = isCollection ? documentFolderLabel(page) : null}
        {@const badges = cardPropertyBadges(page)}
        {@const snippet = searchSnippets[page.id]}
        <article class="folder-doc-card">
          <div class="folder-doc-card-header">
            <button
              type="button"
              class="folder-document folder-card-link"
              data-page-id={page.id}
              onclick={() => onopenpage(page.id)}
              onkeydown={(event) => onkeydown(event, globalIndex)}
            >
              <span class="folder-doc-card-title">{title}</span>
            </button>
            {#if canFavorite && onTogglePageFavorite}
              <button
                type="button"
                class="icon-button borderless folder-fav-btn folder-card-elevated"
                class:favorite-active={favorited}
                aria-pressed={favorited}
                title={favorited
                  ? `Remove ${title} from Favorites`
                  : `Add ${title} to Favorites`}
                aria-label={favorited
                  ? `Remove ${title} from Favorites`
                  : `Add ${title} to Favorites`}
                onclick={() => onTogglePageFavorite(page.id)}
              >
                <Icon name={favorited ? 'star-filled' : 'star'} size={14} />
              </button>
            {/if}
          </div>
          {@render renderSnippet(snippet)}
          <div class="folder-doc-card-body">
            {#if folderLabel}
              <span class="folder-doc-prop-item folder-doc-prop-folder">
                <span class="folder-doc-prop-key">Folder</span>
                <span class="folder-doc-prop-val">{folderLabel}</span>
              </span>
            {/if}
            {#each badges as badge (badge.name)}
              <span class="folder-doc-prop-item">
                <span class="folder-doc-prop-key">{badge.name}</span>
                <span class="folder-doc-prop-val">
                  {#if badge.colorSwatch}
                    <span
                      class="folder-active-chip-swatch"
                      style={`--chip-swatch: ${badge.colorSwatch}`}
                      aria-hidden="true"
                    ></span>
                  {/if}
                  {badge.display}
                </span>
              </span>
            {/each}
          </div>
          <footer class="folder-doc-card-footer">
            <span>
              Updated <time datetime={page.updated_at}
                >{formatTime(page.updated_at)}</time
              >
            </span>
            <span>
              Created <time datetime={page.created_at}
                >{formatTime(page.created_at)}</time
              >
            </span>
          </footer>
        </article>
      {/each}
    </div>
  {/if}
{/snippet}

{#if folder}
  {@const folderParts = splitTitleEmoji(folder.name)}
  <ViewLayout
    width="wide"
    headerAlign="center"
    bind:headingEl
    titleLabel={canEditFolder && folderParts.emoji && onopenfoldericonpicker
      ? folder.name
      : undefined}
    subtitle={subtitleText}
    headerActions={hasFolderActions ? folderHeaderActions : undefined}
  >
    {#snippet titleContent()}
      {#if canEditFolder && folderParts.emoji && onopenfoldericonpicker}
        <button
          type="button"
          class="folder-view-emoji"
          aria-label={`Change emoji for ${folder.name}`}
          title={isCollection ? 'Change collection emoji' : 'Change folder emoji'}
          onclick={(event) =>
            onopenfoldericonpicker(
              event.currentTarget as HTMLElement,
              folder.id,
              headingEl,
            )}
        >{folderParts.emoji}</button><span class="folder-view-name"
          >{folderParts.separator}{folderParts.text}</span
        >
      {:else}
        <span class="folder-view-name">{folder.name}</span>
      {/if}
    {/snippet}

    {#if isCollection}
      {@const targetCollection = folder}
      {#key targetCollection.blockId}
        <CollectionRuleBuilder
          filter={targetCollection.collectionFilter ?? defaultCollectionFilter()}
          canEdit={canEditFolder}
          {discoveredProperties}
          {folderOptions}
          {userOptions}
          documentOptions={resolvedDocumentOptions}
          onchange={(next) => onSaveCollectionFilter?.(targetCollection, next)}
        />
      {/key}
    {:else if folder.filter.folder && folderPropertySchema}
      {@const targetFolderKey = folder.filter.folder}
      <FolderPropertySchema
        schema={folderPropertySchema}
        canEdit={canEditFolder}
        isEmpty={folderSubtreeEmpty}
        saving={savingPropertySchema}
        saveError={propertySchemaError}
        documents={resolvedDocumentOptions}
        users={userOptions}
        folderNameByKey={(key) => folderNameByKey?.(key) ?? null}
        onsave={(entries) => onSavePropertySchema?.(targetFolderKey, entries)}
      />
    {/if}

    <search
      class="folder-search-region"
      aria-label={isCollection
        ? 'Search and filter collection'
        : 'Search and filter folder'}
    >
      <div class="folder-search-bar">
        <label for={searchInputId} class="visually-hidden">
          {searchAccessibleLabel}
        </label>
        <div
          class="folder-search-input-wrap"
          class:has-value={searchInputDraft !== ''}
        >
          {#if loadingDocuments && hasActiveSearchOrFilter}
            <span class="folder-search-spinner" aria-hidden="true"></span>
          {:else}
            <Icon name="search" size={14} class="folder-search-icon" />
          {/if}
          <input
            bind:this={searchInputEl}
            id={searchInputId}
            name="q"
            type="search"
            class="folder-search-input"
            placeholder={searchPlaceholder}
            aria-keyshortcuts="/"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            enterkeyhint="search"
            value={searchInputDraft}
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
                  event.currentTarget.value = searchInputDraft
                  return
                }
              }
              commitSearchQuery(event.currentTarget.value, false)
            }}
            onkeydown={(event) => {
              if (justFocusedBySlash && event.key !== '/') {
                justFocusedBySlash = false
              }
              if (event.key === 'Enter') {
                if (isImeEnter(event)) return
                event.preventDefault()
                commitSearchQuery(event.currentTarget.value, true)
              } else if (event.key === 'Escape') {
                if (searchInputDraft !== '') {
                  event.preventDefault()
                  clearSearchOnly()
                } else if (activeFilterPanelOpen) {
                  event.preventDefault()
                  setFilterPanelOpen(false)
                }
              } else if (
                event.key === 'ArrowDown' &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey
              ) {
                const firstTarget = document.querySelector<HTMLElement>(
                  '.folder-section .folder-document, .folder-card-grid .folder-card',
                )
                if (firstTarget) {
                  event.preventDefault()
                  firstTarget.focus()
                }
              }
            }}
          />
          {#if searchInputDraft !== ''}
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
          class:folder-toolbar-filter-redundant={activePref.view_mode === 'table'}
          class:active={activeFilterPanelOpen ||
            activeCompleteFilterRules.length > 0}
          aria-expanded={activeFilterPanelOpen}
          aria-controls={quickFiltersPanelId}
          title={!isCollection && folderFilterTarget.hasSchema
            ? 'Filter by folder property schema'
            : 'Filter by property'}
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

      {#if !networkOnline && searchInputDraft.trim() !== ''}
        <p class="folder-search-offline-note">
          <Icon name="cloud-off" size={13} />
          <span>Offline · Searching saved pages only</span>
        </p>
      {/if}

      {#if !activeFilterPanelOpen && activeCompleteFilterEntries.length > 0}
        <ul class="folder-active-filters" aria-label="Active filters">
          {#each activeCompleteFilterEntries as item (item.ruleIndex)}
            <li class="folder-active-chip">
              <button
                type="button"
                class="folder-active-chip-edit"
                onclick={() => setFilterPanelOpen(true)}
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

      {#if activeFilterPanelOpen}
        <div id={quickFiltersPanelId} class="folder-quick-filters">
          {#key `${folder.blockId}-quick-filters`}
            <CollectionRuleBuilder
              filter={{ match: 'all', rules: [...activeFilterRules] }}
              canEdit={true}
              heading="Filters"
              ariaLabel={!isCollection && folderFilterTarget.hasSchema
                ? 'Property schema filters'
                : 'Quick property filters'}
              showMatchMode={false}
              propertyPickerMode={isCollection ? 'combobox' : 'select'}
              includeFolderProperty={isCollection}
              schemaTargeted={!isCollection && folderFilterTarget.hasSchema}
              embedded={true}
              maxRules={maxQuickFilterRules}
              discoveredProperties={folderFilterTarget.properties}
              {folderOptions}
              {userOptions}
              documentOptions={resolvedDocumentOptions}
              onclear={clearQuickFilters}
              onempty={() => setFilterPanelOpen(false)}
              onchange={(next) => updateFilterRules(next.rules)}
            />
          {/key}
        </div>
      {/if}
    </search>

    {#if !isCollection && filteredChildren.length > 0}
      {@const hasChildCollections = filteredChildren.some((c) => isCollectionNode(c))}
      {@const hasChildFolders = filteredChildren.some((c) => !isCollectionNode(c))}
      {@const childSectionHeading =
        hasChildCollections && !hasChildFolders
          ? 'Collections'
          : hasChildCollections
            ? 'Subfolders & collections'
            : 'Subfolders'}
      <section class="folder-section">
        <h2 class="folder-section-title">{childSectionHeading}</h2>
        <div class="folder-card-grid">
          {#each visibleChildren as child (child.id)}
            {@const childIsCollection = isCollectionNode(child)}
            <button
              type="button"
              class="folder-card"
              onclick={() => onopenfolder(child)}
            >
              {#if childIsCollection}
                <Icon name="collection" size={14} class="folder-card-kind-icon" />
              {/if}
              <span class="folder-card-body">
                <span class="folder-card-name">{child.name}</span>
                <span class="folder-card-count">
                  {#if childIsCollection}
                    Dynamic collection
                  {:else}
                    {child.pages.length}
                    {child.pages.length === 1 ? 'document' : 'documents'}
                  {/if}
                </span>
              </span>
            </button>
          {/each}
        </div>
        {#if hiddenSubfolderCount > 0}
          <div class="folder-subfolders-more">
            <button
              type="button"
              class="folder-view-new"
              onclick={() => {
                subfolderVisibleLimit += SUBFOLDER_PAGE_LIMIT * 2
              }}
            >
              Show more ({hiddenSubfolderCount} more)
            </button>
          </div>
        {/if}
      </section>
    {/if}

    <section
      class="folder-section"
      class:folder-results-updating={loadingDocuments && pagedDocuments.length > 0}
      aria-busy={loadingDocuments || undefined}
    >
      <div class="folder-documents-bar">
        <div class="folder-documents-heading-group">
          <h2 id={docsHeadingId} class="folder-section-title">Documents</h2>
          {#if hasActiveSearchOrFilter && !loadingDocuments}
            <span class="folder-match-count">
              {filteredDocuments.length}{hasMoreDocuments ? '+' : ''} matching
            </span>
          {/if}
          {#if !isCollection && showNewPage && canCreatePage}
            <button
              type="button"
              class="folder-view-new"
              onclick={onnewpage}
              disabled={creatingPage}
            >
              <Icon name="plus" size={12} />
              <span class="folder-view-new-label">New page</span>
            </button>
          {/if}
        </div>
        <div
          class="folder-toolbar"
          role="toolbar"
          aria-label="Document view controls"
          use:toolbarFocusgroup
        >
          <SegmentedControl
            ariaLabel="View mode"
            value={activePref.view_mode}
            options={VIEW_MODE_OPTIONS}
            onchange={setViewMode}
          />

          <span
            class="folder-toolbar-sep"
            class:folder-toolbar-sort-redundant={activePref.view_mode === 'table'}
            role="separator"
            aria-orientation="vertical"
          ></span>

          <div
            class="folder-toolbar-group"
            class:folder-toolbar-sort-redundant={activePref.view_mode === 'table'}
            role="group"
            aria-label="Sort"
          >
            <div class="folder-toolbar-field">
              <span class="folder-toolbar-label" aria-hidden="true">Sort</span>
              <div class="folder-toolbar-select-wrap">
                <Select
                  ariaLabel="Sort documents by"
                  value={activeSortValue}
                  options={sortOptions}
                  onchange={setSortSelection}
                />
              </div>
            </div>
            {#if activeSortValue !== 'manual'}
              <button
                type="button"
                class="folder-toolbar-icon-btn"
                title={activeSortDir === 'asc'
                  ? 'Sort descending'
                  : 'Sort ascending'}
                aria-label={activeSortDir === 'asc'
                  ? 'Sort descending'
                  : 'Sort ascending'}
                onclick={toggleSortDirection}
              >
                <Icon
                  name={activeSortDir === 'asc'
                    ? 'arrow-up'
                    : 'arrow-down'}
                  size={14}
                />
              </button>
            {/if}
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
                  ariaLabel="Group documents by"
                  value={activeGroupValue}
                  options={groupOptions}
                  onchange={setGroupSelection}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      <p role="status" class="visually-hidden">{statusAnnouncement}</p>

      {#if queryError}
        <p class="error">{queryError}</p>
      {/if}

      {#if loadingDocuments && pagedDocuments.length === 0}
        <p class="folder-view-empty muted">Loading documents…</p>
      {:else if collectionHasNoRules}
        <p class="folder-view-empty muted">
          {canEditFolder
            ? 'Add a property filter rule above to dynamically include matching documents.'
            : 'This collection has no filter rules configured yet.'}
        </p>
      {:else if pagedDocuments.length === 0}
        <div class="folder-view-empty-block">
          <p class="folder-view-empty muted">
            {hasActiveSearchOrFilter
              ? 'No documents match your search or filters.'
              : isCollection
                ? 'No readable documents match these filter rules.'
                : 'No documents in this folder yet.'}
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
      {:else if activeGroupValue === 'none'}
        {@render renderDocumentsCollection(pagedDocuments, docsHeadingId)}
      {:else}
        <div class="folder-groups">
          {#each documentGroups as group, groupIndex (group.key)}
            {@const groupHeadingId = `${componentId}-group-${groupIndex}`}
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

      {#if hasMoreDocuments && onLoadMore}
        <div class="folder-load-more">
          <button
            type="button"
            class="folder-view-new"
            disabled={loadingMoreDocuments}
            onclick={onLoadMore}
          >
            {loadingMoreDocuments ? 'Loading…' : 'Load more'}
          </button>
        </div>
      {:else if hasClientMoreDocuments}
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

    {#if indexError}
      <p class="error">{indexError}</p>
    {/if}
    {#if treeError}
      <p class="error">{treeError}</p>
    {/if}
  </ViewLayout>
{:else if !indexReady}
  <ViewLayout layout="centered" class="workspace-empty">
    <p class="muted">Loading workspace…</p>
  </ViewLayout>
{:else}
  <ViewLayout layout="centered" class="workspace-empty">
    <div class="empty-icon" aria-hidden="true">📁</div>
    <h1>No folders yet</h1>
    <p class="muted">
      The page index has no folders yet. Create a folder from the sidebar to get
      started.
    </p>
    {#if indexError}
      <p class="error">{indexError}</p>
    {/if}
    {#if treeError}
      <p class="error">{treeError}</p>
    {/if}
  </ViewLayout>
{/if}
