<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import InlineForm from '@/lib/components/forms/InlineForm.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import { handleFolderArrowKey } from './sidebarKeyboard'
  import { splitTitleEmoji } from '@/lib/models/page/pageModel'
  import type { ResolvedFolder } from '@/lib/models/workspace/folders'

  interface Props {
    folder: ResolvedFolder
    indentStyle: string
    expanded: boolean
    renaming: boolean
    selected: boolean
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
    onOpenIconPicker: (
      event: Event,
      folderId: string,
      fallbackOpener?: HTMLElement | null,
    ) => void
    onOpenContextMenu: (event: MouseEvent, folderId: string) => void
  }

  let {
    folder,
    indentStyle,
    expanded,
    renaming,
    selected,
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
    onOpenIconPicker,
    onOpenContextMenu,
  }: Props = $props()

  const hasRows = $derived(folder.pages.length > 0 || folder.children.length > 0)
  const parts = $derived(splitTitleEmoji(folder.name))
  const canPickEmoji = $derived(isAdmin && parts.emoji !== null)
  let mainButton = $state<HTMLButtonElement | null>(null)
</script>

{#if renaming}
  <InlineForm
    initialValue={folder.name}
    ariaLabel="Folder name"
    confirmLabel="Save rename"
    cancelLabel="Cancel rename"
    onsubmit={(name) => void onSaveRename(name)}
    oncancel={onCancelEdit}
  />
{:else}
  <div
    class="folder-row"
    class:has-emoji-trigger={canPickEmoji}
    class:drop-target={dropPosition === 'inside'}
    class:drop-before={dropPosition === 'before'}
    class:drop-after={dropPosition === 'after'}
    class:selected-folder={selected}
    class:checked
    class:dragging
    class:collapsed={!expanded}
    style={indentStyle}
    role="group"
    aria-label={`Folder ${folder.name}`}
    ondragover={(event) => onDragOver(event, folder.id)}
    ondrop={(event) => onDrop(event, folder)}
    oncontextmenu={(event) => onOpenContextMenu(event, folder.id)}
  >
    {#if hasRows}
      <button
        type="button"
        class="folder-toggle"
        title={expanded ? 'Collapse folder' : 'Expand folder'}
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
    {#if canPickEmoji && parts.emoji}
      <button
        type="button"
        class="sidebar-emoji-btn"
        title="Change folder emoji"
        aria-label={`Change emoji for ${folder.name}`}
        onclick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          onOpenIconPicker(event, folder.id, mainButton)
        }}
        ondblclick={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        {parts.emoji}
      </button>
    {/if}
    <button
      bind:this={mainButton}
      type="button"
      class="page-list-item folder-main"
      data-sidebar-folder-id={folder.id}
      aria-label={`Folder ${folder.name}`}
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
      <span class="page-list-title">
        {canPickEmoji ? parts.text : folder.name}
      </span>
      {#if checked}
        <span class="selection-check" aria-hidden="true">✓</span>
      {/if}
    </button>
    {#if menuVisible}
      <SidebarMenuButton
        label={`Folder menu for ${folder.name}`}
        title="Folder menu"
        onopen={(event) => onOpenContextMenu(event, folder.id)}
      />
    {/if}
  </div>
{/if}
