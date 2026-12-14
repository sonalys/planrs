<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import ViewLayout from '@/lib/components/common/ViewLayout.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import CollectionRuleBuilder from './CollectionRuleBuilder.svelte'
  import { formatTime } from '@/lib/utils/format'
  import { splitTitleEmoji } from '@/lib/models/page/pageModel'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'
  import type { DocumentId } from '@/lib/models/ids'
  import { isCollectionNode } from '@/lib/models/workspace/indexTree'
  import {
    defaultCollectionFilter,
    groupDocuments,
    normalizeSortName,
    type DiscoveredProperty,
  } from '@/lib/models/workspace/collectionRules'
  import {
    collectionScopeKey,
    defaultViewPreference,
    folderScopeKey,
    sanitizeViewPreference,
  } from '@/lib/models/workspace/viewPreferences'
  import type {
    CollectionFilterGroup,
    DocumentGroupBy,
    DocumentSortBy,
    DocumentSummary,
    SortDirection,
    UserViewPreference,
    ViewMode,
  } from '@/lib/models/types'

  const SYSTEM_PROPERTY_KEYS = new Set([
    'content_type',
    'folder',
    'parent',
    'title',
    'source',
    'path',
  ])

  interface Props {
    folder: ResolvedFolder | null
    showNewPage: boolean
    creatingPage: boolean
    canCreatePage: boolean
    canEditFolder?: boolean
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
    loadingDocuments?: boolean
    loadingMoreDocuments?: boolean
    hasMoreDocuments?: boolean
    queryError?: string
    onLoadMore?: () => void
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
    onSaveCollectionFilter?: (
      folder: ResolvedFolder,
      filter: CollectionFilterGroup,
    ) => void
  }

  let {
    folder,
    showNewPage,
    creatingPage,
    canCreatePage,
    canEditFolder = false,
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
    loadingDocuments = false,
    loadingMoreDocuments = false,
    hasMoreDocuments = false,
    queryError = '',
    onLoadMore,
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
    onSaveCollectionFilter,
  }: Props = $props()

  const componentId = $props.id()
  const docsHeadingId = `${componentId}-documents-heading`

  let headingEl = $state<HTMLHeadingElement | null>(null)
  let statusAnnouncement = $state('')

  const isCollection = $derived(isCollectionNode(folder))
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
  let lastLocalScope = ''

  $effect(() => {
    if (scopeKey !== lastLocalScope) {
      lastLocalScope = scopeKey
      localPref = defaultViewPreference(scopeKey, isCollection)
    }
  })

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

  function toggleSortDirection(): void {
    if (activePref.sort_by === 'manual') return
    const nextDir: SortDirection = activePref.sort_dir === 'asc' ? 'desc' : 'asc'
    applyPreferencePatch(
      { sort_dir: nextDir },
      `Sorted by ${sortLabel(activePref.sort_by)}, ${nextDir === 'asc' ? 'ascending' : 'descending'}.`,
    )
  }

  function toggleColumnSort(column: 'name' | 'updated_at' | 'created_at'): void {
    const nextDir: SortDirection =
      activePref.sort_by === column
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

  function ariaSortFor(
    column: 'name' | 'updated_at' | 'created_at',
  ): 'ascending' | 'descending' | undefined {
    if (activePref.sort_by !== column) return undefined
    return activePref.sort_dir === 'asc' ? 'ascending' : 'descending'
  }

  const displayDocuments = $derived.by((): readonly DocumentSummary[] => {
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

  const VIEW_MODE_OPTIONS: readonly SegmentedOption<ViewMode>[] = [
    { value: 'table', label: 'Table', icon: 'view-table' },
    { value: 'grid', label: 'Grid', icon: 'view-grid' },
    { value: 'card', label: 'Card', icon: 'view-card' },
  ]

  const GROUP_OPTIONS: SelectOption[] = [
    { value: 'none', label: 'None' },
    { value: 'updated_at', label: 'Updated' },
    { value: 'created_at', label: 'Created' },
    { value: 'name', label: 'Name' },
  ]

  const sortOptions = $derived<SelectOption[]>([
    ...(!isCollection ? [{ value: 'manual', label: 'Custom order' }] : []),
    { value: 'updated_at', label: 'Updated' },
    { value: 'created_at', label: 'Created' },
    { value: 'name', label: 'Name' },
  ])

  const documentGroups = $derived(
    groupDocuments(
      displayDocuments,
      activePref.group_by,
      new Date(),
      activePref.sort_by,
      activePref.sort_dir,
      (doc) => pageTitle(doc.id),
    ),
  )

  const documentIndexById = $derived.by(() => {
    const map = new Map<DocumentId, number>()
    for (let index = 0; index < displayDocuments.length; index += 1) {
      map.set(displayDocuments[index].id, index)
    }
    return map
  })

  const collectionHasNoRules = $derived(
    isCollection && (folder?.collectionFilter?.rules.length ?? 0) === 0,
  )

  const subtitleText = $derived.by(() => {
    const count = displayDocuments.length
    const countLabel = `${count}${hasMoreDocuments ? '+' : ''} ${count === 1 && !hasMoreDocuments ? 'document' : 'documents'}`
    return isCollection ? `Dynamic collection · ${countLabel}` : countLabel
  })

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

  function documentFolderLabel(doc: DocumentSummary): string | null {
    const key =
      typeof doc.properties?.folder === 'string' ? doc.properties.folder : null
    if (!key) return null
    return folderNameByKey?.(key) ?? null
  }

  function sortableHeaderAction(node: HTMLElement) {
    node.setAttribute('aria-description', 'Sortable')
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

{#snippet folderTopbarActions()}
  {#if folder}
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
    {#if !isCollection && canEditFolder && onsharefolder}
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
  {/if}
{/snippet}

{#snippet renderDocumentsCollection(
  items: readonly DocumentSummary[],
  regionLabelledBy: string,
)}
  {#if activePref.view_mode === 'table'}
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
              <button
                type="button"
                class="folder-sort-header"
                use:sortableHeaderAction
                onclick={() => toggleColumnSort('name')}
              >
                <span>Name</span>
                <span class="folder-sort-indicator" aria-hidden="true"></span>
              </button>
            </th>
            {#if isCollection}
              <th scope="col">Folder</th>
            {/if}
            <th scope="col" aria-sort={ariaSortFor('updated_at')}>
              <button
                type="button"
                class="folder-sort-header"
                use:sortableHeaderAction
                onclick={() => toggleColumnSort('updated_at')}
              >
                <span>Updated</span>
                <span class="folder-sort-indicator" aria-hidden="true"></span>
              </button>
            </th>
            <th scope="col" aria-sort={ariaSortFor('created_at')}>
              <button
                type="button"
                class="folder-sort-header"
                use:sortableHeaderAction
                onclick={() => toggleColumnSort('created_at')}
              >
                <span>Created</span>
                <span class="folder-sort-indicator" aria-hidden="true"></span>
              </button>
            </th>
            {#if canFavorite && onTogglePageFavorite}
              <th scope="col" class="folder-col-action">
                <span class="visually-hidden">Favorite</span>
              </th>
            {/if}
          </tr>
        </thead>
        <tbody>
          {#each items as page (page.id)}
            {@const globalIndex = documentIndexById.get(page.id) ?? 0}
            {@const title = pageTitle(page.id)}
            {@const favorited = isPageFavorited?.(page.id) ?? false}
            {@const folderLabel = isCollection ? documentFolderLabel(page) : null}
            <tr>
              <th scope="row" data-label="Name">
                <button
                  type="button"
                  class="folder-document folder-table-title-btn"
                  data-page-id={page.id}
                  onclick={() => onopenpage(page.id)}
                  onkeydown={(event) => onkeydown(event, globalIndex)}
                >
                  <span class="folder-document-title">{title}</span>
                </button>
              </th>
              {#if isCollection}
                <td data-label="Folder" class="folder-table-meta">
                  {folderLabel ?? '—'}
                </td>
              {/if}
              <td data-label="Updated" class="folder-table-meta folder-table-date">
                <time datetime={page.updated_at}
                  >{formatTime(page.updated_at)}</time
                >
              </td>
              <td data-label="Created" class="folder-table-meta folder-table-date">
                <time datetime={page.created_at}
                  >{formatTime(page.created_at)}</time
                >
              </td>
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
                <span class="folder-doc-prop-val">{badge.display}</span>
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
    bind:headingEl
    titleLabel={canEditFolder && folderParts.emoji && onopenfoldericonpicker
      ? folder.name
      : undefined}
    subtitle={subtitleText}
    topbarActions={onsharefolder ||
    oncopyfolderlink ||
    ondeletefolder ||
    (canFavorite && onToggleFolderFavorite)
      ? folderTopbarActions
      : undefined}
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

    {#snippet headerActions()}
      {#if !isCollection && showNewPage && canCreatePage}
        <button
          type="button"
          class="folder-view-new"
          onclick={onnewpage}
          disabled={creatingPage}
        >
          + New page
        </button>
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
          onchange={(next) => onSaveCollectionFilter?.(targetCollection, next)}
        />
      {/key}
    {/if}

    {#if !isCollection && folder.children.length > 0}
      {@const hasChildCollections = folder.children.some((c) => isCollectionNode(c))}
      {@const hasChildFolders = folder.children.some((c) => !isCollectionNode(c))}
      {@const childSectionHeading =
        hasChildCollections && !hasChildFolders
          ? 'Collections'
          : hasChildCollections
            ? 'Subfolders & collections'
            : 'Subfolders'}
      <section class="folder-section">
        <h2 class="folder-section-title">{childSectionHeading}</h2>
        <div class="folder-card-grid">
          {#each folder.children as child (child.id)}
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
      </section>
    {/if}

    <section class="folder-section">
      <div class="folder-documents-bar">
        <h2 id={docsHeadingId} class="folder-section-title">Documents</h2>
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
            role="separator"
            aria-orientation="vertical"
          ></span>

          <div class="folder-toolbar-group" role="group" aria-label="Sort">
            <div class="folder-toolbar-field">
              <span class="folder-toolbar-label" aria-hidden="true">Sort</span>
              <div class="folder-toolbar-select-wrap">
                <Select
                  ariaLabel="Sort documents by"
                  value={activePref.sort_by}
                  options={sortOptions}
                  onchange={(next) => setSortBy(next as DocumentSortBy)}
                />
              </div>
            </div>
            {#if activePref.sort_by !== 'manual'}
              <button
                type="button"
                class="folder-toolbar-icon-btn"
                title={activePref.sort_dir === 'asc'
                  ? 'Sort descending'
                  : 'Sort ascending'}
                aria-label={activePref.sort_dir === 'asc'
                  ? 'Sort descending'
                  : 'Sort ascending'}
                onclick={toggleSortDirection}
              >
                <Icon
                  name={activePref.sort_dir === 'asc'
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
                  value={activePref.group_by}
                  options={GROUP_OPTIONS}
                  onchange={(next) => setGroupBy(next as DocumentGroupBy)}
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

      {#if loadingDocuments && displayDocuments.length === 0}
        <p class="folder-view-empty muted">Loading documents…</p>
      {:else if collectionHasNoRules}
        <p class="folder-view-empty muted">
          {canEditFolder
            ? 'Add a property filter rule above to dynamically include matching documents.'
            : 'This collection has no filter rules configured yet.'}
        </p>
      {:else if displayDocuments.length === 0}
        <p class="folder-view-empty muted">
          {isCollection
            ? 'No readable documents match these filter rules.'
            : 'No documents in this folder yet.'}
        </p>
      {:else if activePref.group_by === 'none'}
        {@render renderDocumentsCollection(displayDocuments, docsHeadingId)}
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
