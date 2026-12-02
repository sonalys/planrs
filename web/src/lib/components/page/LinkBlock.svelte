<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    linkBlockLayout,
    linkHost,
    parseLinkValue,
    type LinkCardLayout,
  } from '@/lib/models/link'
  import type { LinkBlockConfig } from '@/lib/models/types'
  import LinkPreviewCard from './LinkPreviewCard.svelte'

  interface Props {
    /** The block's link, stored preview, and card layout (DR-0047, DR-0048). */
    link: LinkBlockConfig | null | undefined
    /** The writer who asked is waiting for the preview (FR-LINK-005). */
    loading?: boolean
    /** The member can change the block here (FR-LINK-014). */
    canWrite?: boolean
    /** The browser is online, so a preview can be asked for (FR-LINK-022). */
    online?: boolean
    /** FR-LINK-020: turn the block back into a link in the text. */
    onShowAsLink?: () => void
    /** FR-LINK-022: ask again for the preview of a block without one. */
    onLoadPreview?: () => void
    /** FR-LINK-040: store the card's layout. */
    onLayoutChange?: (layout: LinkCardLayout) => void
  }

  let {
    link,
    loading = false,
    canWrite = false,
    online = true,
    onShowAsLink,
    onLoadPreview,
    onLayoutChange,
  }: Props = $props()

  // The block's value comes from the page, which any writer can change: only
  // an `http` or `https` link with a valid preview is shown (DR-0047), and
  // any layout but stacked is side (FR-LINK-041).
  const value = $derived(parseLinkValue(link))
  const layout = $derived(linkBlockLayout(link))
  // The same buttons stand on every link block of a page; their names say
  // which link they change.
  const name = $derived(value ? (value.preview?.title ?? linkHost(value.href)) : '')

  // FR-LINK-040: every card has a layout to choose; one without an image
  // keeps it until it has one (FR-LINK-018).
  const canChooseLayout = $derived(Boolean(onLayoutChange && value))
  const canLoadPreview = $derived(
    Boolean(onLoadPreview && value && !value.preview && !loading && online),
  )
  // FR-LINK-014: a reader gets no actions.
  const hasActions = $derived(
    canWrite && (Boolean(onShowAsLink) || canLoadPreview || canChooseLayout),
  )

  const LAYOUTS: ReadonlyArray<{
    layout: LinkCardLayout
    icon: 'layout-side' | 'layout-stacked'
    label: string
  }> = [
    { layout: 'side', icon: 'layout-side', label: 'Image beside text' },
    { layout: 'stacked', icon: 'layout-stacked', label: 'Image on top' },
  ]

  function choose(next: LinkCardLayout): void {
    if (next !== layout) onLayoutChange?.(next)
  }
</script>

<!-- FR-LINK-024: the actions are inside the card, in its top corner. -->
{#snippet actions()}
  {#if canChooseLayout}
    <div class="link-card-layouts" role="group" aria-label={`Layout: ${name}`}>
      {#each LAYOUTS as option (option.layout)}
        <button
          type="button"
          aria-label={option.label}
          aria-pressed={layout === option.layout}
          title={option.label}
          onclick={() => choose(option.layout)}
        >
          <Icon name={option.icon} />
        </button>
      {/each}
    </div>
  {/if}
  {#if onShowAsLink}
    <button
      type="button"
      aria-label={`Show as link: ${name}`}
      onclick={onShowAsLink}>Show as link</button
    >
  {/if}
  {#if canLoadPreview}
    <button
      type="button"
      aria-label={`Load preview: ${name}`}
      onclick={onLoadPreview}>Load preview</button
    >
  {/if}
{/snippet}

<div class="link-section">
  {#if value}
    <LinkPreviewCard
      link={value}
      {loading}
      {layout}
      actions={hasActions ? actions : undefined}
    />
  {:else}
    <p class="link-section-unavailable">Link unavailable</p>
  {/if}
</div>
