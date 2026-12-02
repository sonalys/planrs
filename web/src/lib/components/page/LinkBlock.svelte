<script lang="ts">
  import {
    linkBlockLayout,
    linkHost,
    parseLinkValue,
    type LinkCardLayout,
    type LinkShownAs,
  } from '@/lib/models/link'
  import type { LinkBlockConfig } from '@/lib/models/types'
  import {
    PAGE_CLIPBOARD_MIME,
    serializePageClipboard,
  } from '@/lib/editor/pageClipboard'
  import Icon from '@/lib/components/common/Icon.svelte'
  import CopyLinkButton from './CopyLinkButton.svelte'
  import LinkActionSheet from './LinkActionSheet.svelte'
  import LinkLayoutChoice from './LinkLayoutChoice.svelte'
  import LinkPreviewCard from './LinkPreviewCard.svelte'
  import { watchLongPress } from './longPress'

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
  // any layout but stacked is side (FR-LINK-045).
  const value = $derived(parseLinkValue(link))
  const layout = $derived(linkBlockLayout(link))
  // The same controls stand on every link block of a page; their names say
  // which link they change.
  const name = $derived(value ? (value.preview?.title ?? linkHost(value.href)) : '')

  // FR-LINK-042: the ways this block can be shown. Every card has a layout
  // to choose; one without an image keeps it until it has one (FR-LINK-044).
  const choices = $derived<LinkShownAs[]>([
    ...(onShowAsLink ? (['link'] as const) : []),
    ...(onLayoutChange ? (['side', 'stacked'] as const) : []),
  ])
  const canLoadPreview = $derived(
    Boolean(onLoadPreview && value && !value.preview && !loading && online),
  )
  // FR-LINK-049: copying is for everyone who sees the card; changing it
  // only for a writer (FR-LINK-014).
  const canChange = $derived(
    canWrite && (choices.length > 0 || canLoadPreview),
  )
  // FR-LINK-049, FR-LINK-031: the block as the app copies it, so a paste in
  // the app makes the same card without asking for its preview again.
  const copiedBlock = $derived<Record<string, string>>(
    value
      ? {
          [PAGE_CLIPBOARD_MIME]: serializePageClipboard([
            {
              type: 'link',
              link: {
                href: value.href,
                ...(value.preview ? { preview: value.preview } : {}),
                ...(layout === 'stacked' ? { layout } : {}),
              },
            },
          ]),
        }
      : {},
  )

  function choose(choice: LinkShownAs): void {
    // FR-LINK-020: the link choice is Show as link.
    if (choice === 'link') onShowAsLink?.()
    else onLayoutChange?.(choice)
  }

  // FR-LINK-050, FR-LINK-026: the action sheet, opened by holding the card
  // or with More where nothing can hover.
  let sheetOpen = $state(false)

  /** FR-LINK-050: a finger held on the card, outside its buttons. */
  function holdCard(node: HTMLElement): { destroy: () => void } {
    const stop = watchLongPress(node, {
      accept: (target) =>
        value && target.closest('article.link-card') && !target.closest('button')
          ? true
          : null,
      onLongPress: () => {
        sheetOpen = true
      },
    })
    return { destroy: stop }
  }
</script>

<!-- FR-LINK-024, FR-LINK-026: the actions are inside the card. Where
     nothing can hover only More shows, and the others are in the sheet. -->
{#snippet actions()}
  {#if value}
    <button
      type="button"
      class="link-card-more"
      aria-label={`More actions: ${name}`}
      aria-haspopup="dialog"
      onclick={() => (sheetOpen = true)}
    >
      <Icon name="more" size={20} />
    </button>
  {/if}
  {#if value}
    <CopyLinkButton href={value.href} formats={copiedBlock} />
  {/if}
  {#if canChange}
    <span class="link-actions-divider" aria-hidden="true"></span>
  {/if}
  {#if canWrite && choices.length > 0}
    <LinkLayoutChoice
      current={layout}
      {choices}
      label={`Show ${name} as`}
      onchoose={choose}
    />
  {/if}
  {#if canWrite && canLoadPreview}
    <button
      type="button"
      aria-label={`Load preview: ${name}`}
      onclick={onLoadPreview}>Load preview</button
    >
  {/if}
{/snippet}

<div class="link-section" use:holdCard>
  {#if value}
    <LinkPreviewCard
      link={value}
      {loading}
      {layout}
      {actions}
    />
  {:else}
    <p class="link-section-unavailable">Link unavailable</p>
  {/if}
</div>

{#if sheetOpen && value}
  <LinkActionSheet
    title={name}
    href={value.href}
    current={layout}
    choices={canWrite ? choices : []}
    canLoadPreview={canWrite && canLoadPreview}
    copyFormats={copiedBlock}
    onchoose={choose}
    onloadpreview={onLoadPreview}
    onclose={() => (sheetOpen = false)}
  />
{/if}
