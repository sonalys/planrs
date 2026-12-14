<script lang="ts">
  import Topbar from '@/lib/components/navigation/Topbar.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { layoutState } from '@/lib/app/core/layout.svelte'
  import { routingState } from '@/lib/app/core/routing.svelte'
  import { openGlobalSearch } from '@/lib/app/workspace/globalSearch.svelte'
  import { openBreadcrumbPage } from '@/lib/app/workspace/sidebarSelection.svelte'
</script>

<Topbar
  mobileSidebarOpen={layoutState.mobileSidebarOpen}
  breadcrumbItems={routingState.breadcrumbItems}
  onmobiletoggle={() =>
    (layoutState.mobileSidebarOpen = !layoutState.mobileSidebarOpen)}
  onopenbreadcrumbpage={openBreadcrumbPage}
  onopensearch={authState.session !== null || authState.publicMode
    ? openGlobalSearch
    : undefined}
/>
