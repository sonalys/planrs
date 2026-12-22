<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import type { DocumentId } from '@/lib/models/ids'
  import type { UserFavoriteTargetType } from '@/lib/models/types'
  import {
    buildSidebarRows,
    buildTreeBackdropGradient,
    computeTreeContinuations,
    SIDEBAR_ENTRY_LIMIT,
    type FolderViewSort,
    type ResolvedFolder,
    type SidebarRow,
    type TreeContainerKind,
  } from '@/lib/models/workspace/folders'
  import { isCollectionNode } from '@/lib/models/workspace/indexTree'

  export interface SidebarFavoriteItem {
    key: string
    targetType: UserFavoriteTargetType
    targetId: string
    label: string
    documentId?: DocumentId
    folder?: ResolvedFolder
  }

  interface Props {
    items: readonly SidebarFavoriteItem[]
    collapsed: boolean
    expandedKeys?: readonly string[]
    externalDragging?: boolean
    selectedId: DocumentId | null
    selectedFolderId: string | null
    pageTitle?: (id: DocumentId) => string
    folderViewSort?: (folder: ResolvedFolder) => FolderViewSort | null | undefined
    onToggleCollapsed: () => void
    onToggleItemExpanded?: (key: string) => void
    onOpenDocument: (id: DocumentId) => void
    onOpenFolder: (folder: ResolvedFolder) => void
    onShowMoreFolder?: (folder: ResolvedFolder) => void
    onReorder: (fromKey: string, toKey: string, after: boolean) => void
    onDragOverExternal?: () => void
    onDropExternal?: (insertAt?: { targetKey: string; after: boolean }) => void
    onOpenContextMenu: (event: MouseEvent, item: SidebarFavoriteItem) => void
    onOpenSubPageContextMenu?: (
      event: MouseEvent,
      pageId: DocumentId,
      folderId: string,
    ) => void
    onOpenSubFolderContextMenu?: (event: MouseEvent, folderId: string) => void
    onCloseContextMenu?: () => void
    onKeydown: (event: KeyboardEvent) => void
  }

  let {
    items,
    collapsed,
    expandedKeys,
    externalDragging = false,
    selectedId,
    selectedFolderId,
    pageTitle,
    folderViewSort,
    onToggleCollapsed,
    onToggleItemExpanded,
    onOpenDocument,
    onOpenFolder,
    onShowMoreFolder,
    onReorder,
    onDragOverExternal,
    onDropExternal,
    onOpenContextMenu,
    onOpenSubPageContextMenu,
    onOpenSubFolderContextMenu,
    onCloseContextMenu,
    onKeydown,
  }: Props = $props()

  let localExpandedKeys = $state<string[]>([])
  let draggingKey = $state<string | null>(null)
  let dropTargetKey = $state<string | null>(null)
  let dropAfter = $state(false)
  let sectionDropActive = $state(false)

  const activeExpandedKeys = $derived(
    expandedKeys !== undefined ? expandedKeys : localExpandedKeys,
  )

  const expandedKeySet = $derived(new Set(activeExpandedKeys))

  function toggleExpandedKey(key: string): void {
    if (onToggleItemExpanded) {
      onToggleItemExpanded(key)
      return
    }
    localExpandedKeys = localExpandedKeys.includes(key)
      ? localExpandedKeys.filter((entry) => entry !== key)
      : [...localExpandedKeys, key]
  }

  function folderHasSubEntries(folder: ResolvedFolder | undefined): boolean {
    return Boolean(
      folder && (folder.pages.length > 0 || folder.children.length > 0),
    )
  }

  function nestedExpandKey(rootKey: string, folderId: string): string {
    return `${rootKey}::${folderId}`
  }

  function collectNestedCollapsedIds(
    rootKey: string,
    children: readonly ResolvedFolder[],
    out: Set<string>,
  ): void {
    for (const child of children) {
      if (!expandedKeySet.has(nestedExpandKey(rootKey, child.id))) {
        out.add(child.id)
      }
      if (child.children.length > 0) {
        collectNestedCollapsedIds(rootKey, child.children, out)
      }
    }
  }

  function subRowsFor(item: SidebarFavoriteItem): SidebarRow[] {
    const folder = item.folder
    if (!folder || !expandedKeySet.has(item.key)) return []
    const nestedCollapsed = new Set<string>()
    collectNestedCollapsedIds(item.key, folder.children, nestedCollapsed)
    const rows = buildSidebarRows(
      [folder],
      null,
      false,
      nestedCollapsed,
      false,
      null,
      {
        sortBy: 'manual',
        sortDir: 'asc',
        titleOf: pageTitle,
        viewSortOf: folderViewSort,
      },
      SIDEBAR_ENTRY_LIMIT,
    )
    return rows.slice(1)
  }

  function subBackdrop(
    row: SidebarRow,
    rootKind: TreeContainerKind,
    relativeDepth: number,
    continues: readonly boolean[] | undefined,
    endsAtBottom: boolean,
  ): string {
    const ancestors =
      row.ancestors && row.ancestors.length > 0
        ? row.ancestors
        : Array.from<TreeContainerKind>({ length: relativeDepth }).fill(
            rootKind,
          )
    const bg = buildTreeBackdropGradient(ancestors, continues, endsAtBottom)
    return bg ? `; --tree-guides: ${bg}` : ''
  }

  function subFolderStyle(
    rootDepth: number,
    rootKind: TreeContainerKind,
    row: Extract<SidebarRow, { kind: 'folder' }>,
    continues: readonly boolean[] | undefined,
  ): string {
    const relativeDepth = Math.max(1, row.depth - rootDepth)
    const inset = 13 + (relativeDepth - 1) * 20
    return `padding-left: ${6 + relativeDepth * 20}px; --row-inset: ${inset}px${subBackdrop(row, rootKind, relativeDepth, continues, true)}`
  }

  function subLeafStyle(
    rootDepth: number,
    rootKind: TreeContainerKind,
    row: SidebarRow,
    continues: readonly boolean[] | undefined,
  ): string {
    const relativeDepth = Math.max(1, row.depth - rootDepth)
    const inset = 13 + (relativeDepth - 1) * 20
    return `padding-left: ${4 + relativeDepth * 20}px; --row-inset: ${inset}px${subBackdrop(row, rootKind, relativeDepth, continues, false)}`
  }

  function subPageTitle(row: Extract<SidebarRow, { kind: 'page' }>): string {
    if (pageTitle) return pageTitle(row.page.id)
    const raw = row.page.properties?.title
    return typeof raw === 'string' && raw.trim() !== '' ? raw : 'Untitled'
  }

  $effect(() => {
    if (!externalDragging && !draggingKey) {
      sectionDropActive = false
      dropTargetKey = null
    }
  })

  function isSelected(item: SidebarFavoriteItem): boolean {
    if (item.targetType === 'document') {
      return item.documentId !== undefined && item.documentId === selectedId
    }
    return (
      selectedId === null &&
      item.folder !== undefined &&
      item.folder.id === selectedFolderId
    )
  }

  function isActiveFolder(item: SidebarFavoriteItem): boolean {
    return (
      selectedId !== null &&
      item.targetType !== 'document' &&
      item.folder !== undefined &&
      item.folder.id === selectedFolderId
    )
  }

  function handleActivate(item: SidebarFavoriteItem): void {
    if (item.targetType === 'document' && item.documentId) {
      onOpenDocument(item.documentId)
    } else if (item.folder) {
      onOpenFolder(item.folder)
    }
  }

  function handleExpandArrowKey(
    event: KeyboardEvent,
    expandKey: string,
    canExpand: boolean,
    expanded: boolean,
  ): boolean {
    if (!canExpand) return false
    if (
      (event.key === 'ArrowRight' && !expanded) ||
      (event.key === 'ArrowLeft' && expanded)
    ) {
      event.preventDefault()
      toggleExpandedKey(expandKey)
      return true
    }
    return false
  }

  function handleDragStart(event: DragEvent, key: string): void {
    draggingKey = key
    dropTargetKey = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', `favorite:${key}`)
    }
  }

  function handleDragOver(event: DragEvent, key: string): void {
    const internal = draggingKey !== null && draggingKey !== key
    const external = draggingKey === null && externalDragging && Boolean(onDropExternal)
    if (!internal && !external) return
    event.preventDefault()
    event.stopPropagation()
    const el = event.currentTarget as HTMLElement | null
    const rect = el?.getBoundingClientRect()
    sectionDropActive = false
    dropTargetKey = key
    dropAfter =
      rect && rect.height > 0
        ? (event.clientY - rect.top) / rect.height >= 0.5
        : false
    if (external) onDragOverExternal?.()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function handleDrop(event: DragEvent, key: string): void {
    if (draggingKey && draggingKey !== key) {
      event.preventDefault()
      event.stopPropagation()
      const from = draggingKey
      const after = dropAfter
      draggingKey = null
      dropTargetKey = null
      sectionDropActive = false
      onReorder(from, key, after)
      return
    }
    if (!draggingKey && externalDragging && onDropExternal) {
      event.preventDefault()
      event.stopPropagation()
      const after = dropAfter
      dropTargetKey = null
      sectionDropActive = false
      onDropExternal({ targetKey: key, after })
    }
  }

  function handleSectionDragOver(event: DragEvent): void {
    if (draggingKey || !externalDragging || !onDropExternal) return
    event.preventDefault()
    sectionDropActive = true
    dropTargetKey = null
    onDragOverExternal?.()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function handleSectionDrop(event: DragEvent): void {
    if (draggingKey || !externalDragging || !onDropExternal) return
    event.preventDefault()
    sectionDropActive = false
    dropTargetKey = null
    onDropExternal()
  }

  function handleDragEnd(): void {
    draggingKey = null
    dropTargetKey = null
    sectionDropActive = false
  }

  function handleSectionDragLeave(event: DragEvent): void {
    const current = event.currentTarget as HTMLElement | null
    const related = event.relatedTarget as Node | null
    if (!current || !related || !current.contains(related)) {
      dropTargetKey = null
      sectionDropActive = false
    }
  }
</script>

{#if items.length > 0 || (externalDragging && Boolean(onDropExternal))}
  <section
    class="sidebar-favorites"
    class:drop-target-favorites={sectionDropActive}
    aria-label="Favorites"
    ondragenter={handleSectionDragOver}
    ondragover={handleSectionDragOver}
    ondrop={handleSectionDrop}
    ondragleave={handleSectionDragLeave}
  >
    <div class="sidebar-section-header sidebar-favorites-header">
      <button
        type="button"
        class="sidebar-favorites-toggle"
        aria-expanded={!collapsed}
        aria-label={collapsed ? 'Expand Favorites' : 'Collapse Favorites'}
        onclick={onToggleCollapsed}
      >
        <Icon
          name="chevron-right"
          class={collapsed
            ? 'folder-toggle-chevron collapsed'
            : 'folder-toggle-chevron expanded'}
        />
        <span class="sidebar-section-label">
          {sectionDropActive ? 'Drop to favorite' : 'Favorites'}
        </span>
      </button>
    </div>
    {#if items.length === 0}
      <div class="favorites-drop-hint">Drop here to add to Favorites</div>
    {:else if !collapsed}
      <nav
        class="favorites-list"
        aria-label="Favorite items"
        onscroll={onCloseContextMenu}
      >
        {#each items as item (item.key)}
          {@const active = isSelected(item)}
          {@const activeFolder = isActiveFolder(item)}
          {@const canExpand = folderHasSubEntries(item.folder)}
          {@const expanded = canExpand && expandedKeySet.has(item.key)}
          {@const subRows = expanded ? subRowsFor(item) : []}
          {@const rootDepth = item.folder?.depth ?? 0}
          {@const subContinuations =
            subRows.length > 0
              ? computeTreeContinuations(subRows, rootDepth)
              : []}
          {@const rootKind = item.targetType === 'collection' ? 'collection' : 'folder'}
          <div
            class="favorite-row"
            class:kind-document={item.targetType === 'document'}
            class:kind-folder={item.targetType === 'folder'}
            class:kind-collection={item.targetType === 'collection'}
            class:selected={active}
            class:active-folder={activeFolder}
            class:collapsed={!expanded}
            class:dragging={draggingKey === item.key}
            class:drop-before={dropTargetKey === item.key && !dropAfter}
            class:drop-after={dropTargetKey === item.key && dropAfter}
            role="group"
            aria-label={item.label}
            ondragenter={(event) => handleDragOver(event, item.key)}
            ondragover={(event) => handleDragOver(event, item.key)}
            ondrop={(event) => handleDrop(event, item.key)}
            oncontextmenu={(event) => onOpenContextMenu(event, item)}
          >
            {#if item.targetType !== 'document'}
              {#if canExpand}
                <button
                  type="button"
                  class="folder-toggle"
                  title={expanded ? `Collapse ${item.label}` : `Expand ${item.label}`}
                  aria-label={`${expanded ? 'Collapse' : 'Expand'} ${item.label}`}
                  aria-expanded={expanded}
                  onclick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    toggleExpandedKey(item.key)
                  }}
                >
                  <Icon name="chevron-right" class="folder-toggle-chevron" />
                </button>
              {:else}
                <span class="folder-toggle-spacer" aria-hidden="true"></span>
              {/if}
            {/if}
            <button
              type="button"
              class="page-list-item favorite-main"
              aria-current={active ? 'page' : undefined}
              draggable="true"
              ondragstart={(event) => handleDragStart(event, item.key)}
              ondragend={handleDragEnd}
              onkeydown={(event) => {
                if (handleExpandArrowKey(event, item.key, canExpand, expanded)) {
                  return
                }
                onKeydown(event)
              }}
              onclick={() => handleActivate(item)}
            >
              <span class="favorite-kind-icon" aria-hidden="true">
                {#if item.targetType === 'collection'}
                  <Icon name="collection-filled" size={13} />
                {:else if item.targetType === 'folder'}
                  <Icon name={canExpand ? 'folder-filled' : 'folder'} size={13} />
                {:else}
                  <Icon name="page-filled" size={13} />
                {/if}
              </span>
              <span class="page-list-title">{item.label}</span>
            </button>
            <SidebarMenuButton
              label={`Favorite menu for ${item.label}`}
              title="Favorite options"
              onopen={(event) => onOpenContextMenu(event, item)}
            />
          </div>
          {#each subRows as row, subIndex (`${item.key}:${row.id}`)}
            {#if row.kind === 'folder'}
              {@const subCollection = isCollectionNode(row.folder)}
              {@const subCanExpand = folderHasSubEntries(row.folder)}
              {@const subKey = nestedExpandKey(item.key, row.folder.id)}
              {@const subExpanded = subCanExpand && expandedKeySet.has(subKey)}
              {@const subCurrent =
                selectedId === null && row.folder.id === selectedFolderId}
              {@const subSelectedFolder = row.folder.id === selectedFolderId}
              <div
                class="favorite-sub-row"
                class:kind-folder={!subCollection}
                class:kind-collection={subCollection}
                class:collapsed={!subExpanded}
                class:selected-folder={subSelectedFolder}
                class:current-folder={subCurrent}
                style={subFolderStyle(
                  rootDepth,
                  rootKind,
                  row,
                  subContinuations[subIndex],
                )}
                role="group"
                aria-label={row.folder.name}
                oncontextmenu={(event) =>
                  onOpenSubFolderContextMenu?.(event, row.folder.id)}
              >
                {#if subCanExpand}
                  <button
                    type="button"
                    class="folder-toggle"
                    title={subExpanded
                      ? `Collapse ${row.folder.name}`
                      : `Expand ${row.folder.name}`}
                    aria-label={`${subExpanded ? 'Collapse' : 'Expand'} ${row.folder.name}`}
                    aria-expanded={subExpanded}
                    onclick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      toggleExpandedKey(subKey)
                    }}
                  >
                    <Icon name="chevron-right" class="folder-toggle-chevron" />
                  </button>
                {:else}
                  <span class="folder-toggle-spacer" aria-hidden="true"></span>
                {/if}
                <button
                  type="button"
                  class="page-list-item folder-main"
                  aria-current={subCurrent ? 'page' : undefined}
                  onkeydown={(event) => {
                    if (
                      handleExpandArrowKey(
                        event,
                        subKey,
                        subCanExpand,
                        subExpanded,
                      )
                    ) {
                      return
                    }
                    onKeydown(event)
                  }}
                  onclick={() => onOpenFolder(row.folder)}
                >
                  <span class="sidebar-kind-icon" aria-hidden="true">
                    <Icon
                      name={subCollection
                        ? 'collection-filled'
                        : subCanExpand
                          ? 'folder-filled'
                          : 'folder'}
                      size={13}
                    />
                  </span>
                  <span class="page-list-title">{row.folder.name}</span>
                </button>
              </div>
            {:else if row.kind === 'show-more'}
              <div
                class="sidebar-show-more-row"
                style={subLeafStyle(
                  rootDepth,
                  rootKind,
                  row,
                  subContinuations[subIndex],
                )}
              >
                <button
                  type="button"
                  class="page-list-item more-pages"
                  aria-label={`Show more in ${row.folder.name} (${row.remaining} more)`}
                  onkeydown={onKeydown}
                  onclick={() => {
                    if (onShowMoreFolder) onShowMoreFolder(row.folder)
                    else onOpenFolder(row.folder)
                  }}
                >
                  <span class="more-pages-label">Show more</span>
                  <span class="more-pages-count">+{row.remaining}</span>
                </button>
              </div>
            {:else if row.kind === 'page'}
              {@const title = subPageTitle(row)}
              {@const pageSelected = row.page.id === selectedId}
              <div
                class="favorite-sub-row kind-document"
                class:selected={pageSelected}
                style={subLeafStyle(
                  rootDepth,
                  rootKind,
                  row,
                  subContinuations[subIndex],
                )}
                role="group"
                aria-label={title}
                oncontextmenu={(event) =>
                  onOpenSubPageContextMenu?.(event, row.page.id, row.folderId)}
              >
                <button
                  type="button"
                  class="page-list-item page-main"
                  aria-current={pageSelected ? 'page' : undefined}
                  onkeydown={onKeydown}
                  onclick={() => onOpenDocument(row.page.id)}
                >
                  <span class="sidebar-kind-icon" aria-hidden="true">
                    <Icon name="page-filled" size={13} />
                  </span>
                  <span class="page-list-title">{title}</span>
                </button>
              </div>
            {/if}
          {/each}
        {/each}
      </nav>
    {/if}
  </section>
{/if}
