<script lang="ts">
  import ContextMenu from '@/lib/components/common/ContextMenu.svelte'
  import {
    getContextMenuAnchor,
    getContextMenuEnter,
  } from '@/lib/app/core/dialogs.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { ContextTarget } from '@/lib/models/workspace/contextTarget'
  import type { EmojiTarget } from '@/lib/app/core/emojiDrawer.svelte'
  import { leadingEmoji } from '@/lib/models/page/pageModel'
  import { findFolderById, type ResolvedFolder } from '@/lib/models/workspace/folders'
  import type { DocumentId } from '@/lib/models/ids'
  import type { IndexTree } from '@/lib/models/workspace/indexTree'
  import type { OfflinePagePolicy } from '@/lib/storage/jsonCache'
  import type { SettingsTab } from '@/lib/navigation/router'

  interface Props {
    menu: { x: number; y: number; right?: number; target: ContextTarget }
    title: string
    pageTree: ResolvedFolder[]
    indexTree: IndexTree
    selectedFolder: ResolvedFolder | null
    indexId: DocumentId | null
    indexReady: boolean
    sidebarRowCount: number
    treeResolving: boolean
    isAdmin: boolean
    creatingPage: boolean
    renamingPageId: DocumentId | null
    renamingFolderId: string | null
    creatingFolderParentId: string | null
    canCreateFolderKey: (key: string | null | undefined) => boolean
    canCreateInPageFolder: (pageId: DocumentId) => boolean
    canWriteReference: (id: DocumentId | null | undefined) => boolean
    canSharePage: (id: DocumentId) => boolean
    offlinePolicyFor: (id: DocumentId) => OfflinePagePolicy
    pageTitle: (id: DocumentId) => string
    onClose: () => void
    onStartPageRename: (id: DocumentId) => void
    onOpenIconPicker: (
      x: number,
      y: number,
      target: EmojiTarget,
    ) => void
    onNewPageInFolder: (folderId: string) => void
    onOpenSettings: (tab: SettingsTab) => void
    onSetOfflinePolicy: (pageId: string, value: string) => void
    onSharePage: (id: DocumentId) => void
    onConfirmTrashPage: (id: DocumentId) => void
    onDuplicatePages: (ids: DocumentId[]) => void
    onConfirmTrashPages: (ids: DocumentId[]) => void
    onClearSelection: () => void
    onDuplicateFolders: (ids: string[]) => void
    onConfirmDeleteFolders: (ids: string[]) => void
    onStartFolderRename: (folder: ResolvedFolder) => void
    onStartCreateFolder: (parentId: string) => void
    onShareFolder: (folder: ResolvedFolder) => void
    onConfirmDeleteFolder: (folder: ResolvedFolder) => void
    onNewPage: () => void
    onSelectAllItems: () => void
    onRefreshWorkspace: () => void
  }

  let {
    menu,
    title,
    pageTree,
    indexTree,
    selectedFolder,
    indexId,
    indexReady,
    sidebarRowCount,
    treeResolving,
    isAdmin,
    creatingPage,
    renamingPageId,
    renamingFolderId,
    creatingFolderParentId,
    canCreateFolderKey,
    canCreateInPageFolder,
    canWriteReference,
    canSharePage,
    offlinePolicyFor,
    pageTitle,
    onClose,
    onStartPageRename,
    onOpenIconPicker,
    onNewPageInFolder,
    onOpenSettings,
    onSetOfflinePolicy,
    onSharePage,
    onConfirmTrashPage,
    onDuplicatePages,
    onConfirmTrashPages,
    onClearSelection,
    onDuplicateFolders,
    onConfirmDeleteFolders,
    onStartFolderRename,
    onStartCreateFolder,
    onShareFolder,
    onConfirmDeleteFolder,
    onNewPage,
    onSelectAllItems,
    onRefreshWorkspace,
  }: Props = $props()
</script>

{#snippet offlinePolicyItems(pageId: DocumentId)}
  {@const policy = offlinePolicyFor(pageId)}
  {#if pageId === indexId}
    <div class="context-menu-title">The workspace index is always kept.</div>
  {:else}
  <button
    role="menuitemradio"
    aria-checked={policy === 'auto'}
    class="menu-radio"
    onclick={() => {
      onSetOfflinePolicy(pageId, 'auto')
      onClose()
    }}
  >
    <Icon name="clock" />
    <span class="context-menu-label">Rotate with recent pages</span>
    {#if policy === 'auto'}
      <span class="menu-check" aria-hidden="true">✓</span>
    {/if}
  </button>
  <button
    role="menuitemradio"
    aria-checked={policy === 'pinned'}
    class="menu-radio"
    onclick={() => {
      onSetOfflinePolicy(pageId, 'pinned')
      onClose()
    }}
  >
    <Icon name="pin" />
    <span class="context-menu-label">Always keep offline</span>
    {#if policy === 'pinned'}
      <span class="menu-check" aria-hidden="true">✓</span>
    {/if}
  </button>
  <button
    role="menuitemradio"
    aria-checked={policy === 'excluded'}
    class="menu-radio"
    onclick={() => {
      onSetOfflinePolicy(pageId, 'excluded')
      onClose()
    }}
  >
    <Icon name="cloud-off" />
    <span class="context-menu-label">Never cache offline</span>
    {#if policy === 'excluded'}
      <span class="menu-check" aria-hidden="true">✓</span>
    {/if}
  </button>
  {/if}
{/snippet}

<ContextMenu
  x={menu.x}
  y={menu.y}
  right={menu.right}
  anchor={getContextMenuAnchor()}
  enter={getContextMenuEnter()}
  title={title}
  onclose={onClose}
>
  {#if menu.target.kind === 'page'}
    {@const target = menu.target}
    {@const pageFolder = findFolderById(pageTree, target.folderId)}
    {@const pageWritable =
      isAdmin || canWriteReference(target.pageId)}
    {@const canRenamePage =
      pageWritable && renamingPageId !== target.pageId}
    {@const canCreatePageHere =
      !!pageFolder &&
      canCreateFolderKey(pageFolder.filter.folder) &&
      !creatingPage}
    {#if canRenamePage}
      <button
        role="menuitem"
        onclick={() => {
          const pageId = target.pageId
          onClose()
          onStartPageRename(pageId)
        }}
      >
        <Icon name="pencil" />
        Rename page
      </button>
    {/if}
    {#if pageWritable}
      {@const hasPageEmoji = leadingEmoji(pageTitle(target.pageId)) !== null}
      <button
        role="menuitem"
        onclick={() => {
          const pageId = target.pageId
          const x = menu.x
          const y = menu.y
          onClose()
          onOpenIconPicker(x, y, { kind: 'page', pageId })
        }}
      >
        <Icon name="palette" />
        {hasPageEmoji ? 'Change emoji' : 'Add emoji'}
      </button>
    {/if}
    {#if canCreatePageHere}
      <button
        role="menuitem"
        onclick={() => {
          const folderId = target.folderId
          onClose()
          onNewPageInFolder(folderId)
        }}
      >
        <Icon name="page" />
        New page
      </button>
    {/if}
    <hr />
    <div class="context-menu-title">Offline cache</div>
    {@render offlinePolicyItems(target.pageId)}
    {#if pageWritable || canSharePage(target.pageId)}
      <hr />
    {/if}
    {#if canSharePage(target.pageId)}
      <button
        role="menuitem"
        onclick={() => {
          const pageId = target.pageId
          onSharePage(pageId)
          setTimeout(onClose, 0)
        }}
      >
        <Icon name="share" />
        Share page
      </button>
    {/if}
    {#if pageWritable}
      <button
        role="menuitem"
        class="danger"
        onclick={() => {
          const pageId = target.pageId
          onClose()
          onConfirmTrashPage(pageId)
        }}
      >
        <Icon name="trash" />
        Move to trash
      </button>
    {/if}
  {:else if menu.target.kind === 'offline-page'}
    {@const target = menu.target}
    {@render offlinePolicyItems(target.pageId)}
    <hr />
    <button
      role="menuitem"
      onclick={() => {
        onClose()
        onOpenSettings('offline')
      }}
    >
      <Icon name="settings" />
      Manage offline storage
    </button>
  {:else if menu.target.kind === 'pages'}
    {@const target = menu.target}
    {@const pagesWritable =
      isAdmin ||
      target.pageIds.every((pageId) => canWriteReference(pageId))}
    {@const pagesDuplicatable =
      target.pageIds.every(canCreateInPageFolder)}
    {#if pagesWritable && pagesDuplicatable}
      <button
        role="menuitem"
        onclick={() => {
          const pageIds = [...target.pageIds]
          onClose()
          void onDuplicatePages(pageIds)
        }}
      >
        <Icon name="copy" />
        Duplicate {target.pageIds.length} pages
      </button>
    {/if}
    <button
      role="menuitem"
      onclick={() => {
        onClose()
        onClearSelection()
      }}
    >
      <Icon name="close" />
      Clear selection
    </button>
    {#if pagesWritable}
      <hr />
      <button
        role="menuitem"
        class="danger"
        onclick={() => {
          const pageIds = [...target.pageIds]
          onClose()
          onConfirmTrashPages(pageIds)
        }}
      >
        <Icon name="trash" />
        Move {target.pageIds.length} pages to trash
      </button>
    {/if}
  {:else if menu.target.kind === 'folders'}
    {@const target = menu.target as {
      kind: 'folders'
      folderIds: string[]
    }}
    {#if isAdmin}
      <button
        role="menuitem"
        onclick={() => {
          const folderIds = [...target.folderIds]
          onClose()
          void onDuplicateFolders(folderIds)
        }}
      >
        <Icon name="copy" />
        Duplicate {target.folderIds.length} folders
      </button>
    {/if}
    <button
      role="menuitem"
      onclick={() => {
        onClose()
        onClearSelection()
      }}
    >
      <Icon name="close" />
      Clear selection
    </button>
    <hr />
    <button
      role="menuitem"
      class="danger"
      onclick={() => {
        const folderIds = [...target.folderIds]
        onClose()
        onConfirmDeleteFolders(folderIds)
      }}
    >
      <Icon name="trash" />
      Delete {target.folderIds.length} folders
    </button>
  {:else if menu.target.kind === 'folder'}
    {@const target = menu.target as {
      kind: 'folder'
      folderId: string
    }}
    {@const folder = findFolderById(pageTree, target.folderId)}
    {@const canNewPage =
      !!folder &&
      canCreateFolderKey(folder.filter.folder) &&
      !creatingPage}
    {@const canNewSubfolder =
      isAdmin && !!folder &&
      creatingFolderParentId !== target.folderId}
    {@const canRenameFolder =
      isAdmin && !!folder && renamingFolderId !== target.folderId}
    {@const canDeleteFolder =
      isAdmin &&
      !!folder &&
      !creatingPage &&
      (target.folderId.includes('.') || indexTree.nodes.length > 1)}
    {#if canRenameFolder}
      <button
        role="menuitem"
        onclick={() => {
          if (!folder) return
          const selected = folder
          onClose()
          onStartFolderRename(selected)
        }}
      >
        <Icon name="pencil" />
        Rename folder
      </button>
    {/if}
    {#if isAdmin}
      {@const hasFolderEmoji = leadingEmoji(folder?.name ?? '') !== null}
      <button
        role="menuitem"
        onclick={() => {
          const folderId = target.folderId
          const x = menu.x
          const y = menu.y
          onClose()
          onOpenIconPicker(x, y, { kind: 'folder', folderId })
        }}
      >
        <Icon name="palette" />
        {hasFolderEmoji ? 'Change emoji' : 'Add emoji'}
      </button>
    {/if}
    {#if canNewPage}
      <button
        role="menuitem"
        onclick={() => {
          const folderId = target.folderId
          onClose()
          onNewPageInFolder(folderId)
        }}
      >
        <Icon name="page" />
        New page
      </button>
    {/if}
    {#if canNewSubfolder}
      <button
        role="menuitem"
        onclick={() => {
          const folderId = target.folderId
          onClose()
          onStartCreateFolder(folderId)
        }}
      >
        <Icon name="folder-plus" />
        New subfolder
      </button>
    {/if}
    {#if isAdmin || canDeleteFolder}
      <hr />
    {/if}
    {#if isAdmin}
      <button
        role="menuitem"
        onclick={() => {
          if (!folder) return
          const selected = folder
          onShareFolder(selected)
          setTimeout(onClose, 0)
        }}
      >
        <Icon name="share" />
        Share folder
      </button>
    {/if}
    {#if canDeleteFolder}
      <button
        role="menuitem"
        class="danger"
        onclick={() => {
          if (!folder) return
          const selected = folder
          onClose()
          onConfirmDeleteFolder(selected)
        }}
      >
        <Icon name="trash" />
        Delete folder
      </button>
    {/if}
  {:else}
    {@const canNewPage =
      !!selectedFolder &&
      canCreateFolderKey(selectedFolder.filter.folder) &&
      !creatingPage}
    {@const canNewFolder = isAdmin && indexReady}
    {@const canSelectAll = sidebarRowCount > 0}
    {@const canResolve = indexReady && !treeResolving}
    {#if canNewPage}
      <button
        role="menuitem"
        onclick={() => {
          onClose()
          onNewPage()
        }}
      >
        <Icon name="page" />
        New page
      </button>
    {/if}
    {#if canNewFolder}
      <button
        role="menuitem"
        onclick={() => {
          onClose()
          onStartCreateFolder('root')
        }}
      >
        <Icon name="folder-plus" />
        New folder
      </button>
    {/if}
    {#if canSelectAll}
      <button
        role="menuitem"
        onclick={() => {
          onClose()
          onSelectAllItems()
        }}
      >
        <Icon name="check" />
        Select all
      </button>
    {/if}
    {#if canResolve}
      <button
        role="menuitem"
        onclick={() => {
          onClose()
          onRefreshWorkspace()
        }}
      >
        <Icon name="refresh" />
        Resolve folders
      </button>
    {/if}
  {/if}
</ContextMenu>
