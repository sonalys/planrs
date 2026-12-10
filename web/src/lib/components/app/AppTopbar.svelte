<script lang="ts">
  import Topbar from '@/lib/components/navigation/Topbar.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { layoutState, toggleContents } from '@/lib/app/core/layout.svelte'
  import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
  import {
    copyFolderLink,
    openUserProfile,
    routingState,
  } from '@/lib/app/core/routing.svelte'
  import { settingsState } from '@/lib/app/workspace/settings.svelte'
  import { shareFolder } from '@/lib/app/workspace/share.svelte'
  import { confirmDeleteFolder } from '@/lib/app/workspace/sidebarActions.svelte'
  import {
    navigateBreadcrumb,
    openBreadcrumbPage,
  } from '@/lib/app/workspace/sidebarSelection.svelte'
  import { workspaceTreeState } from '@/lib/app/workspace/workspaceTree.svelte'
</script>

<Topbar
  mobileSidebarOpen={layoutState.mobileSidebarOpen}
  breadcrumbItems={routingState.breadcrumbItems}
  awarenessUsers={pageDocumentState.awarenessUsers}
  selectedId={routingState.selectedId}
  profileUserId={routingState.profileUserId}
  settingsOpen={settingsState.settingsOpen}
  tocAvailable={layoutState.tocAvailable}
  tocOpen={layoutState.tocOpen}
  folder={workspaceTreeState.selectedFolder ?? null}
  isAdmin={authState.isAdmin}
  onmobiletoggle={() => (layoutState.mobileSidebarOpen = !layoutState.mobileSidebarOpen)}
  ontoggletoc={toggleContents}
  onnavigatebreadcrumb={navigateBreadcrumb}
  onopenbreadcrumbpage={openBreadcrumbPage}
  onopenuserprofile={openUserProfile}
  onsharefolder={shareFolder}
  oncopyfolderlink={copyFolderLink}
  ondeletefolder={confirmDeleteFolder}
/>
