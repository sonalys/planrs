<script lang="ts">
  /*
   * Generic shell top bar (DR-0109, FR-NAV-005, FR-NAV-025): renders the
   * mobile sidebar toggle, Breadcrumb, and active view's topbar presence and
   * right-side actions contributed via `ViewChrome` context (or direct snippet
   * props in isolated tests).
   */
  import type { Snippet } from 'svelte'
  import Breadcrumb, { type BreadcrumbItem } from './Breadcrumb.svelte'
  import { getViewChrome } from './viewChrome.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { DocumentId } from '@/lib/models/ids'

  interface Props {
    mobileSidebarOpen: boolean
    breadcrumbItems: BreadcrumbItem[]
    onmobiletoggle: () => void
    onnavigatebreadcrumb?: (item: BreadcrumbItem) => void
    onopenbreadcrumbpage: (pageId: DocumentId) => void
    /** Optional direct presence snippet (overrides `ViewChrome.topbarPresence`). */
    presence?: Snippet
    /** Optional direct actions snippet (overrides `ViewChrome.topbarActions`). */
    actions?: Snippet
  }

  let {
    mobileSidebarOpen,
    breadcrumbItems,
    onmobiletoggle,
    onnavigatebreadcrumb,
    onopenbreadcrumbpage,
    presence,
    actions,
  }: Props = $props()

  const viewChrome = getViewChrome()
  const activePresence = $derived(presence ?? viewChrome?.topbarPresence ?? null)
  const activeActions = $derived(actions ?? viewChrome?.topbarActions ?? null)
</script>

<header class="topbar">
  <div class="topbar-left">
    <button
      type="button"
      class="icon-button mobile-sidebar-toggle"
      aria-label={mobileSidebarOpen ? 'Close sidebar' : 'Open sidebar'}
      aria-expanded={mobileSidebarOpen}
      aria-controls="primary-sidebar"
      aria-keyshortcuts="Control+["
      title={`${mobileSidebarOpen ? 'Close sidebar' : 'Open sidebar'} (Ctrl+[)`}
      onclick={onmobiletoggle}
    >
      <Icon name="menu" />
    </button>
    <Breadcrumb
      items={breadcrumbItems}
      onselect={onnavigatebreadcrumb}
      onopenpage={onopenbreadcrumbpage}
    />
    {#if activePresence}
      {@render activePresence()}
    {/if}
  </div>
  <div class="topbar-actions">
    {#if activeActions}
      {@render activeActions()}
    {/if}
  </div>
</header>
