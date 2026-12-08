<script lang="ts">
  import Topbar from '@/lib/components/navigation/Topbar.svelte'
  import { accessState } from '@/lib/app/core/access.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { openAutomations } from '@/lib/app/automations/automations.svelte'
  import { dialogsState, openContextMenu } from '@/lib/app/core/dialogs.svelte'
  import { documentsState } from '@/lib/app/core/documents.svelte'
  import { layoutState } from '@/lib/app/core/layout.svelte'
  import { offlineState } from '@/lib/app/core/offline.svelte'
  import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
  import {
    copyFolderLink,
    copyPageLink,
    openUserProfile,
    routingState,
  } from '@/lib/app/core/routing.svelte'
  import { settingsState } from '@/lib/app/workspace/settings.svelte'
  import {
    canSharePage,
    shareCurrentPage,
    shareFolder,
  } from '@/lib/app/workspace/share.svelte'
  import {
    confirmDeleteFolder,
    sidebarActionsState,
  } from '@/lib/app/workspace/sidebarActions.svelte'
  import {
    navigateBreadcrumb,
    openBreadcrumbPage,
  } from '@/lib/app/workspace/sidebarSelection.svelte'
  import { trashCurrentPage } from '@/lib/app/workspace/trash.svelte'
  import { workspaceTreeState } from '@/lib/app/workspace/workspaceTree.svelte'
</script>

<Topbar
  mobileSidebarOpen={layoutState.mobileSidebarOpen}
  breadcrumbItems={routingState.breadcrumbItems}
  awarenessUsers={pageDocumentState.awarenessUsers}
  selectedId={routingState.selectedId}
  profileUserId={routingState.profileUserId}
  settingsOpen={settingsState.settingsOpen}
  canSharePage={routingState.selectedId ? canSharePage(routingState.selectedId) : false}
  selectedDeletedAt={documentsState.selectedDeletedAt}
  selectedOffline={offlineState.selectedOffline}
  selectedOfflineLabel={offlineState.selectedOfflineLabel}
  selectedOfflineStatus={offlineState.selectedOfflineStatus}
  offlineMenuOpen={dialogsState.contextMenu?.target.kind === 'offline-page'}
  session={authState.session}
  pageCanWrite={accessState.pageCanWrite}
  bulkBusy={sidebarActionsState.bulkBusy}
  folder={workspaceTreeState.selectedFolder ?? null}
  isAdmin={authState.isAdmin}
  onmobiletoggle={() => (layoutState.mobileSidebarOpen = !layoutState.mobileSidebarOpen)}
  onnavigatebreadcrumb={navigateBreadcrumb}
  onopenbreadcrumbpage={openBreadcrumbPage}
  onopenuserprofile={openUserProfile}
  onsharepage={shareCurrentPage}
  onopenautomations={openAutomations}
  oncopypagelink={copyPageLink}
  onopenofflinemenu={(event) => {
    if (!routingState.selectedId) return
    openContextMenu(event, { kind: 'offline-page', pageId: routingState.selectedId })
  }}
  ontrashpage={trashCurrentPage}
  onsharefolder={shareFolder}
  oncopyfolderlink={copyFolderLink}
  ondeletefolder={confirmDeleteFolder}
/>
