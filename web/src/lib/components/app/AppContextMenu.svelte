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
  import {
    findFolderById,
    findNodeByBlockId,
    type ResolvedFolder,
  } from '@/lib/models/workspace/folders'
  import { isDocumentId, type DocumentId } from '@/lib/models/ids'
  import {
    isCollectionNode,
    type IndexTree,
  } from '@/lib/models/workspace/indexTree'
  import type { UserFavoriteTargetType } from '@/lib/models/types'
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
    signedIn?: boolean
    creatingPage: boolean
    renamingPageId: DocumentId | null
    renamingFolderId: string | null
    creatingFolderParentId: string | null
    creatingCollectionParentId?: string | null
    canCreateFolderKey: (key: string | null | undefined) => boolean
    canCreateInPageFolder: (pageId: DocumentId) => boolean
    canWriteReference: (id: DocumentId | null | undefined) => boolean
    canSharePage: (id: DocumentId) => boolean
    isFavorited?: (
      targetType: UserFavoriteTargetType,
      targetId: string,
    ) => boolean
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
    onStartCreateCollection?: (parentId: string) => void
    onShareFolder: (folder: ResolvedFolder) => void
    onConfirmDeleteFolder: (folder: ResolvedFolder) => void
    onToggleFavorite?: (
      targetType: UserFavoriteTargetType,
      targetId: string,
    ) => void
    onOpenFavoriteDocument?: (id: DocumentId) => void
    onOpenFavoriteFolder?: (folder: ResolvedFolder) => void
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
    signedIn = false,
    creatingPage,
    renamingPageId,
    renamingFolderId,
    creatingFolderParentId,
    creatingCollectionParentId = null,
    canCreateFolderKey,
    canCreateInPageFolder,
    canWriteReference,
    canSharePage,
    isFavorited,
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
    onStartCreateCollection,
    onShareFolder,
    onConfirmDeleteFolder,
    onToggleFavorite,
    onOpenFavoriteDocument,
    onOpenFavoriteFolder,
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
      !isCollectionNode(pageFolder) &&
      canCreateFolderKey(pageFolder.filter.folder) &&
      !creatingPage}
    {@const pageFavorited = isFavorited?.('document', target.pageId) ?? false}
    {#if signedIn && onToggleFavorite}
      <button
        role="menuitem"
        onclick={() => {
          const pageId = target.pageId
          onClose()
          onToggleFavorite('document', pageId)
        }}
      >
        <Icon name={pageFavorited ? 'star-filled' : 'star'} />
        {pageFavorited ? 'Remove from Favorites' : 'Add to Favorites'}
      </button>
    {/if}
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
    {@const resolvedTargets = target.folderIds
      .map((id) => findFolderById(pageTree, id))
      .filter((node): node is ResolvedFolder => node !== null)}
    {@const allCollections =
      resolvedTargets.length > 0 &&
      resolvedTargets.every((node) => isCollectionNode(node))}
    {@const anyCollections = resolvedTargets.some((node) =>
      isCollectionNode(node),
    )}
    {@const pluralLabel = allCollections
      ? 'collections'
      : anyCollections
        ? 'items'
        : 'folders'}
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
        Duplicate {target.folderIds.length} {pluralLabel}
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
      Delete {target.folderIds.length} {pluralLabel}
    </button>
  {:else if menu.target.kind === 'favorite'}
    {@const target = menu.target}
    {@const targetNode =
      target.targetType === 'document'
        ? null
        : findNodeByBlockId(pageTree, target.targetId)}
    <button
      role="menuitem"
      onclick={() => {
        onClose()
        if (target.targetType === 'document' && isDocumentId(target.targetId)) {
          onOpenFavoriteDocument?.(target.targetId)
        } else if (targetNode) {
          onOpenFavoriteFolder?.(targetNode)
        }
      }}
    >
      <Icon
        name={target.targetType === 'collection'
          ? 'collection'
          : target.targetType === 'folder'
            ? 'folder'
            : 'page'}
      />
      Open
    </button>
    {#if onToggleFavorite}
      <button
        role="menuitem"
        onclick={() => {
          const { targetType, targetId } = target
          onClose()
          onToggleFavorite(targetType, targetId)
        }}
      >
        <Icon name="star-filled" />
        Remove from Favorites
      </button>
    {/if}
  {:else if menu.target.kind === 'folder'}
    {@const target = menu.target as {
      kind: 'folder'
      folderId: string
    }}
    {@const folder = findFolderById(pageTree, target.folderId)}
    {@const isCollection = isCollectionNode(folder)}
    {@const itemKindLabel = isCollection ? 'collection' : 'folder'}
    {@const favoriteType = isCollection ? 'collection' : 'folder'}
    {@const folderFavorited = folder
      ? (isFavorited?.(favoriteType, folder.blockId) ?? false)
      : false}
    {@const topLevelFolderCount = indexTree.nodes.filter(
      (n) => !isCollectionNode(n),
    ).length}
    {@const canNewPage =
      !!folder &&
      !isCollection &&
      canCreateFolderKey(folder.filter.folder) &&
      !creatingPage}
    {@const canNewSubfolder =
      isAdmin &&
      !!folder &&
      !isCollection &&
      creatingFolderParentId !== target.folderId}
    {@const canNewChildCollection =
      isAdmin &&
      !!folder &&
      !isCollection &&
      Boolean(onStartCreateCollection) &&
      creatingCollectionParentId !== target.folderId}
    {@const canRenameFolder =
      isAdmin && !!folder && renamingFolderId !== target.folderId}
    {@const canDeleteFolder =
      isAdmin &&
      !!folder &&
      !creatingPage &&
      (isCollection || target.folderId.includes('.') || topLevelFolderCount > 1)}
    {#if signedIn && folder && onToggleFavorite}
      <button
        role="menuitem"
        onclick={() => {
          const blockId = folder.blockId
          onClose()
          onToggleFavorite(favoriteType, blockId)
        }}
      >
        <Icon name={folderFavorited ? 'star-filled' : 'star'} />
        {folderFavorited ? 'Remove from Favorites' : 'Add to Favorites'}
      </button>
    {/if}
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
        Rename {itemKindLabel}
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
    {#if canNewChildCollection && onStartCreateCollection}
      <button
        role="menuitem"
        onclick={() => {
          const folderId = target.folderId
          onClose()
          onStartCreateCollection(folderId)
        }}
      >
        <Icon name="collection" />
        New collection
      </button>
    {/if}
    {#if (isAdmin && !isCollection) || canDeleteFolder}
      <hr />
    {/if}
    {#if isAdmin && !isCollection}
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
        Delete {itemKindLabel}
      </button>
    {/if}
  {:else}
    {@const canNewPage =
      !!selectedFolder &&
      !isCollectionNode(selectedFolder) &&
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
      {#if onStartCreateCollection}
        <button
          role="menuitem"
          onclick={() => {
            onClose()
            onStartCreateCollection('root')
          }}
        >
          <Icon name="collection" />
          New collection
        </button>
      {/if}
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
