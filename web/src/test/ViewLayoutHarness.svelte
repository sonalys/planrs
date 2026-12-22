<script lang="ts">
  import TabList from '@/lib/components/common/TabList.svelte'
  import ViewLayout, {
    type ViewLayoutHeaderAlign,
    type ViewLayoutMode,
    type ViewLayoutWidth,
  } from '@/lib/components/common/ViewLayout.svelte'
  import Topbar from '@/lib/components/navigation/Topbar.svelte'
  import {
    createViewChrome,
    setViewChrome,
    type ViewBackAction,
  } from '@/lib/components/navigation/viewChrome.svelte'
  import ViewBackChildHarness from './ViewBackChildHarness.svelte'

  interface Props {
    activeView?: 'first' | 'second' | 'none'
    layout?: ViewLayoutMode
    width?: ViewLayoutWidth
    headerAlign?: ViewLayoutHeaderAlign
    showHeaderActions?: boolean
    showTabs?: boolean
    showFooter?: boolean
    focusHeading?: boolean
    focusKey?: string
    back?: ViewBackAction | null
    nestedBackActive?: boolean
    onNestedBack?: () => void
    onTopbarAction?: () => void
    onBodyAction?: () => void
  }

  let {
    activeView = 'first',
    layout = 'standard',
    width = 'standard',
    headerAlign = 'start',
    showHeaderActions = false,
    showTabs = false,
    showFooter = false,
    focusHeading = false,
    focusKey = 'initial',
    back = null,
    nestedBackActive = false,
    onNestedBack = () => {},
    onTopbarAction = () => {},
    onBodyAction = () => {},
  }: Props = $props()

  const viewChrome = createViewChrome()
  setViewChrome(viewChrome)

  export function triggerEscape(): boolean {
    return viewChrome.handleEscape()
  }
</script>

<Topbar
  mobileSidebarOpen={false}
  breadcrumbItems={[{ id: 'root', label: 'Workspace' }]}
  onmobiletoggle={() => {}}
  onopenbreadcrumbpage={() => {}}
/>

{#snippet firstTopbarActions()}
  <button type="button" onclick={onTopbarAction}>First action</button>
{/snippet}

{#snippet firstTopbarPresence()}
  <span data-testid="presence-badge">Alice online</span>
{/snippet}

{#snippet secondTopbarActions()}
  <button type="button" onclick={onTopbarAction}>Second action</button>
{/snippet}

{#snippet demoTabs()}
  <TabList
    value="one"
    items={[
      { value: 'one', label: 'One' },
      { value: 'two', label: 'Two' },
    ]}
    ariaLabel="Demo tabs"
    onchange={() => {}}
  />
{/snippet}

{#snippet demoFooter()}
  <span>Footer note</span>
{/snippet}

{#snippet demoHeaderActions()}
  <button type="button" class="icon-button borderless" aria-label="Share">S</button>
  <button type="button" class="icon-button borderless" aria-label="Copy">C</button>
{/snippet}

{#if activeView === 'first'}
  <ViewLayout
    {layout}
    {width}
    {headerAlign}
    title="Primary view"
    subtitle="Standardized subtitle"
    {focusHeading}
    {focusKey}
    {back}
    headerActions={showHeaderActions ? demoHeaderActions : undefined}
    topbarActions={firstTopbarActions}
    topbarPresence={firstTopbarPresence}
    tabs={showTabs ? demoTabs : undefined}
    footer={showFooter ? demoFooter : undefined}
  >
    {#if layout === 'centered'}
      <h1>Empty state</h1>
      <p>Nothing here yet.</p>
    {:else if layout === 'full-bleed'}
      <div data-testid="full-bleed-canvas">Canvas</div>
    {:else}
      <p>Body content</p>
      <button type="button" class="body-action" onclick={onBodyAction}>
        Body action
      </button>
      {#if nestedBackActive}
        <ViewBackChildHarness
          active={nestedBackActive}
          onback={onNestedBack}
        />
      {/if}
    {/if}
  </ViewLayout>
{:else if activeView === 'second'}
  <ViewLayout
    width="narrow"
    title="Second view"
    topbarActions={secondTopbarActions}
  >
    <p>Second body</p>
  </ViewLayout>
{/if}
