<script lang="ts">
  import Breadcrumb, { type BreadcrumbItem } from '@/lib/components/navigation/Breadcrumb.svelte'
  import GlobalSearchDialog from '@/lib/components/navigation/GlobalSearchDialog.svelte'
  import { closeAllFloatingMenus } from '@/lib/utils/floatingMenus'
  import type {
    GlobalSearchGroup,
    GlobalSearchItem,
  } from '@/lib/models/workspace/globalSearch'
  import type { DocumentId } from '@/lib/models/ids'

  interface Props {
    items: BreadcrumbItem[]
    searchGroups: GlobalSearchGroup[]
    onselect?: (item: GlobalSearchItem) => void
    onopenpage?: (id: DocumentId) => void
  }

  let { items, searchGroups, onselect, onopenpage }: Props = $props()

  let searchOpen = $state(false)
  let query = $state('')

  function openSearch(): void {
    closeAllFloatingMenus()
    searchOpen = true
    query = ''
  }

  function closeSearch(): void {
    searchOpen = false
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      openSearch()
    }
  }}
/>

<Breadcrumb {items} {onopenpage} />

{#if searchOpen}
  <GlobalSearchDialog
    {query}
    category="all"
    groups={searchGroups}
    loading={false}
    error=""
    networkOnline={true}
    signedIn={true}
    isAdmin={true}
    onQueryChange={(next) => {
      query = next
    }}
    onCategoryChange={() => {}}
    onSelect={(item) => {
      closeSearch()
      onselect?.(item)
    }}
    onClose={closeSearch}
  />
{/if}
