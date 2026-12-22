<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import InlineForm from '@/lib/components/forms/InlineForm.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import { handleFolderArrowKey } from './sidebarKeyboard'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'
  import { isCollectionNode } from '@/lib/models/workspace/indexTree'

  interface Props {
    folder: ResolvedFolder
    indentStyle: string
    expanded: boolean
    renaming: boolean
    selected: boolean
    current?: boolean
    checked: boolean
    dragging: boolean
    dropPosition: 'inside' | 'before' | 'after' | null
    isAdmin: boolean
    menuVisible: boolean
    onDragStart: (event: DragEvent, folderId: string) => void
    onDragOver: (event: DragEvent, folderId: string) => void
    onDrop: (event: DragEvent, folder: ResolvedFolder) => void
    onClick: (event: MouseEvent | KeyboardEvent, folder: ResolvedFolder) => void
    onStartRename: (folder: ResolvedFolder) => void
    onSaveRename: (draftName: string) => Promise<void>
    onCancelEdit: () => void
    onToggleCollapsed: (folderId: string) => void
    onOpenContextMenu: (event: MouseEvent, folderId: string) => void
  }

  let {
    folder,
    indentStyle,
    expanded,
    renaming,
    selected,
    current = false,
    checked,
    dragging,
    dropPosition,
    isAdmin,
    menuVisible,
    onDragStart,
    onDragOver,
    onDrop,
    onClick,
    onStartRename,
    onSaveRename,
    onCancelEdit,
    onToggleCollapsed,
    onOpenContextMenu,
  }: Props = $props()

  const isCollection = $derived(isCollectionNode(folder))
  const kindLabel = $derived(isCollection ? 'Collection' : 'Folder')
  const kindLower = $derived(isCollection ? 'collection' : 'folder')
  const hasRows = $derived(folder.pages.length > 0 || folder.children.length > 0)
</script>

{#if renaming}
  <InlineForm
    initialValue={folder.name}
    ariaLabel={`${kindLabel} name`}
    confirmLabel="Save rename"
    cancelLabel="Cancel rename"
    onsubmit={(name) => void onSaveRename(name)}
    oncancel={onCancelEdit}
  />
{:else}
  <div
    class="folder-row"
    class:collection-row={isCollection}
    class:drop-target={dropPosition === 'inside'}
    class:drop-before={dropPosition === 'before'}
    class:drop-after={dropPosition === 'after'}
    class:selected-folder={selected}
    class:current-folder={current}
    class:checked
    class:dragging
    class:collapsed={!expanded}
    style={indentStyle}
    role="group"
    aria-label={`${kindLabel} ${folder.name}`}
    ondragover={(event) => onDragOver(event, folder.id)}
    ondrop={(event) => onDrop(event, folder)}
    oncontextmenu={(event) => onOpenContextMenu(event, folder.id)}
  >
    {#if hasRows}
      <button
        type="button"
        class="folder-toggle"
        title={expanded ? `Collapse ${kindLower}` : `Expand ${kindLower}`}
        aria-label={`${expanded ? 'Collapse' : 'Expand'} ${folder.name}`}
        aria-expanded={expanded}
        onclick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          onToggleCollapsed(folder.id)
        }}
        ondblclick={(event) => {
          event.preventDefault()
          event.stopPropagation()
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
      data-sidebar-folder-id={folder.id}
      aria-label={`${kindLabel} ${folder.name}`}
      aria-current={current ? 'page' : undefined}
      draggable={isAdmin}
      ondragstart={(event) => onDragStart(event, folder.id)}
      onclick={(event) => onClick(event, folder)}
      ondblclick={() => {
        if (isAdmin) onStartRename(folder)
      }}
      onkeydown={(event) => {
        handleFolderArrowKey(event, folder, expanded, onToggleCollapsed)
      }}
    >
      <span class="sidebar-kind-icon" aria-hidden="true">
        <Icon
          name={isCollection
            ? 'collection-filled'
            : hasRows
              ? 'folder-filled'
              : 'folder'}
          size={13}
        />
      </span>
      <span class="page-list-title">
        {folder.name}
      </span>
      {#if checked}
        <span class="selection-check" aria-hidden="true">✓</span>
      {/if}
    </button>
    {#if menuVisible}
      <SidebarMenuButton
        label={`${kindLabel} menu for ${folder.name}`}
        title={`${kindLabel} menu`}
        onopen={(event) => onOpenContextMenu(event, folder.id)}
      />
    {/if}
  </div>
{/if}
