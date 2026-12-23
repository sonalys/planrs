<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import InlineForm from '@/lib/components/forms/InlineForm.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import { handleFolderArrowKey } from './sidebarKeyboard'
  import type { DocumentId } from '@/lib/models/ids'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'
  import { isCollectionNode } from '@/lib/models/workspace/indexTree'

  interface Props {
    folder: ResolvedFolder
    compactFolders?: readonly ResolvedFolder[]
    indentStyle: string
    expanded: boolean
    renaming: boolean
    selected: boolean
    current?: boolean
    checked: boolean
    dragging: boolean
    dropPosition: 'inside' | 'before' | 'after' | null
    selectedFolderId?: string | null
    selectedFolderIds?: readonly string[]
    selectedId?: DocumentId | null
    draggingFolderIds?: readonly string[]
    dropTargetId?: string | null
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
    compactFolders,
    indentStyle,
    expanded,
    renaming,
    selected,
    current = false,
    checked,
    dragging,
    dropPosition,
    selectedFolderId = null,
    selectedFolderIds = [],
    selectedId = null,
    draggingFolderIds = [],
    dropTargetId = null,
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
  const segments = $derived(
    compactFolders && compactFolders.length > 1 ? compactFolders : null,
  )
  const rowSelected = $derived(
    selected ||
      Boolean(segments?.some((segment) => segment.id === selectedFolderId)),
  )
  const rowCurrent = $derived(
    current ||
      (selectedId === null &&
        Boolean(segments?.some((segment) => segment.id === selectedFolderId))),
  )
  const rowChecked = $derived(
    checked ||
      Boolean(
        segments?.some((segment) => selectedFolderIds.includes(segment.id)),
      ),
  )
  const rowDragging = $derived(
    dragging ||
      Boolean(
        segments?.some((segment) => draggingFolderIds.includes(segment.id)),
      ),
  )
  const rowDropPosition = $derived(
    dropPosition !== null
      ? dropPosition
      : segments?.some((segment) => segment.id === dropTargetId)
        ? 'inside'
        : null,
  )
  const groupAriaLabel = $derived(
    segments
      ? `${kindLabel} ${segments.map((segment) => segment.name).join(' / ')}`
      : `${kindLabel} ${folder.name}`,
  )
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
    class:compact-folder-row={Boolean(segments)}
    class:drop-target={rowDropPosition === 'inside'}
    class:drop-before={rowDropPosition === 'before'}
    class:drop-after={rowDropPosition === 'after'}
    class:selected-folder={rowSelected}
    class:current-folder={rowCurrent}
    class:checked={rowChecked}
    class:dragging={rowDragging}
    class:collapsed={!expanded}
    style={indentStyle}
    role="group"
    aria-label={groupAriaLabel}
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
        <Icon name="chevron-right" size={13} class="folder-toggle-chevron" />
      </button>
    {:else}
      <span class="folder-toggle-spacer" aria-hidden="true"></span>
    {/if}
    {#if segments}
      <div class="compact-folder-segments">
        {#each segments as segment, segIndex (segment.id)}
          {@const isLeaf = segIndex === segments.length - 1}
          {@const segCurrent =
            selectedId === null && segment.id === selectedFolderId}
          {@const segChecked = selectedFolderIds.includes(segment.id)}
          {#if segIndex > 0}
            <span class="compact-folder-sep" aria-hidden="true">/</span>
          {/if}
          <button
            type="button"
            class="compact-folder-segment"
            class:page-list-item={isLeaf}
            class:folder-main={isLeaf}
            class:compact-folder-leaf={isLeaf}
            class:segment-current={segCurrent}
            class:segment-checked={segChecked}
            data-sidebar-folder-id={segment.id}
            aria-label={`Folder ${segment.name}`}
            aria-current={segCurrent ? 'page' : undefined}
            draggable={isAdmin}
            ondragstart={(event) => {
              event.stopPropagation()
              onDragStart(event, segment.id)
            }}
            ondragover={(event) => {
              event.stopPropagation()
              onDragOver(event, segment.id)
            }}
            ondrop={(event) => {
              event.stopPropagation()
              onDrop(event, segment)
            }}
            oncontextmenu={(event) => {
              event.stopPropagation()
              onOpenContextMenu(event, segment.id)
            }}
            onclick={(event) => onClick(event, segment)}
            ondblclick={() => {
              if (isAdmin) onStartRename(segment)
            }}
            onkeydown={(event) => {
              if (isLeaf) {
                handleFolderArrowKey(event, folder, expanded, onToggleCollapsed)
              }
            }}
          >
            <span class="compact-folder-label">{segment.name}</span>
            {#if isLeaf && rowChecked}
              <span class="selection-check" aria-hidden="true">✓</span>
            {/if}
          </button>
        {/each}
      </div>
    {:else}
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
        {#if isCollection}
          <span
            class="sidebar-kind-icon sidebar-collection-icon"
            aria-hidden="true"
          >
            <Icon name="collection" size={13} />
          </span>
        {/if}
        <span class="page-list-title">
          {folder.name}
        </span>
        {#if checked}
          <span class="selection-check" aria-hidden="true">✓</span>
        {/if}
      </button>
    {/if}
    {#if menuVisible}
      <SidebarMenuButton
        label={`${kindLabel} menu for ${folder.name}`}
        title={`${kindLabel} menu`}
        onopen={(event) => onOpenContextMenu(event, folder.id)}
      />
    {/if}
  </div>
{/if}
