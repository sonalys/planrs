<script lang="ts">
  import Topbar from '@/lib/components/navigation/Topbar.svelte'
  import { accessState } from '@/lib/app/access.svelte'
  import { authState } from '@/lib/app/auth.svelte'
  import { openAutomations } from '@/lib/app/automations.svelte'
  import { dialogsState, openContextMenu } from '@/lib/app/dialogs.svelte'
  import { documentsState } from '@/lib/app/documents.svelte'
  import { layoutState } from '@/lib/app/layout.svelte'
  import { offlineState } from '@/lib/app/offline.svelte'
  import { pageDocumentState } from '@/lib/app/pageDocument.svelte'
  import {
    copyFolderLink,
    copyPageLink,
    openUserProfile,
    routingState,
  } from '@/lib/app/routing.svelte'
  import { settingsState } from '@/lib/app/settings.svelte'
  import {
    canSharePage,
    shareCurrentPage,
    shareFolder,
  } from '@/lib/app/share.svelte'
  import {
    confirmDeleteFolder,
    sidebarActionsState,
  } from '@/lib/app/sidebarActions.svelte'
  import {
    navigateBreadcrumb,
    openBreadcrumbPage,
  } from '@/lib/app/sidebarSelection.svelte'
  import { trashCurrentPage } from '@/lib/app/trash.svelte'
  import { workspaceTreeState } from '@/lib/app/workspaceTree.svelte'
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
