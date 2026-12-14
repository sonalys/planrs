<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import type { DocumentId } from '@/lib/models/ids'
  import type { UserFavoriteTargetType } from '@/lib/models/types'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'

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
    selectedId: DocumentId | null
    selectedFolderId: string | null
    onToggleCollapsed: () => void
    onOpenDocument: (id: DocumentId) => void
    onOpenFolder: (folder: ResolvedFolder) => void
    onReorder: (fromKey: string, toKey: string, after: boolean) => void
    onOpenContextMenu: (event: MouseEvent, item: SidebarFavoriteItem) => void
    onKeydown: (event: KeyboardEvent) => void
  }

  let {
    items,
    collapsed,
    selectedId,
    selectedFolderId,
    onToggleCollapsed,
    onOpenDocument,
    onOpenFolder,
    onReorder,
    onOpenContextMenu,
    onKeydown,
  }: Props = $props()

  let draggingKey = $state<string | null>(null)
  let dropTargetKey = $state<string | null>(null)
  let dropAfter = $state(false)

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

  function handleActivate(item: SidebarFavoriteItem): void {
    if (item.targetType === 'document' && item.documentId) {
      onOpenDocument(item.documentId)
    } else if (item.folder) {
      onOpenFolder(item.folder)
    }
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
    if (!draggingKey || draggingKey === key) return
    event.preventDefault()
    const el = event.currentTarget as HTMLElement | null
    const rect = el?.getBoundingClientRect()
    dropTargetKey = key
    dropAfter =
      rect && rect.height > 0
        ? (event.clientY - rect.top) / rect.height >= 0.5
        : false
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function handleDrop(event: DragEvent, key: string): void {
    if (!draggingKey || draggingKey === key) return
    event.preventDefault()
    const from = draggingKey
    const after = dropAfter
    draggingKey = null
    dropTargetKey = null
    onReorder(from, key, after)
  }

  function handleDragEnd(): void {
    draggingKey = null
    dropTargetKey = null
  }

  function handleListDragLeave(event: DragEvent): void {
    const current = event.currentTarget as HTMLElement | null
    const related = event.relatedTarget as Node | null
    if (!current || !related || !current.contains(related)) {
      dropTargetKey = null
    }
  }
</script>

{#if items.length > 0}
  <section class="sidebar-favorites" aria-label="Favorites">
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
        <span class="sidebar-section-label">Favorites</span>
      </button>
    </div>
    {#if !collapsed}
      <nav
        class="favorites-list"
        aria-label="Favorite items"
        ondragleave={handleListDragLeave}
      >
        {#each items as item (item.key)}
          {@const active = isSelected(item)}
          <div
            class="favorite-row"
            class:selected={active}
            class:dragging={draggingKey === item.key}
            class:drop-before={dropTargetKey === item.key && !dropAfter}
            class:drop-after={dropTargetKey === item.key && dropAfter}
            role="group"
            aria-label={item.label}
            ondragover={(event) => handleDragOver(event, item.key)}
            ondrop={(event) => handleDrop(event, item.key)}
            oncontextmenu={(event) => onOpenContextMenu(event, item)}
          >
            <button
              type="button"
              class="page-list-item favorite-main"
              aria-current={active ? 'page' : undefined}
              draggable="true"
              ondragstart={(event) => handleDragStart(event, item.key)}
              ondragend={handleDragEnd}
              onkeydown={onKeydown}
              onclick={() => handleActivate(item)}
            >
              <span class="favorite-kind-icon" aria-hidden="true">
                {#if item.targetType === 'collection'}
                  <Icon name="collection" size={13} />
                {:else if item.targetType === 'folder'}
                  <Icon name="folder" size={13} />
                {:else}
                  <Icon name="page" size={13} />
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
        {/each}
      </nav>
    {/if}
  </section>
{/if}
