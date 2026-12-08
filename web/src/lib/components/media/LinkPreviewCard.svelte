<script lang="ts">
  import type { Snippet } from 'svelte'
  import type { DocumentId } from '@/lib/models/ids'
  import { defaultBlobUrl } from '@/lib/models/page/image'
  import {
    linkHost,
    linkImageBlob,
    type LinkCardLayout,
    type LinkValue,
  } from '@/lib/models/page/link'

  interface Props {
    /** The link and the preview stored with it (DR-0047). */
    link: LinkValue
    /** The member who added the link is waiting for its preview (FR-LINK-005). */
    loading?: boolean
    /**
     * Where the image goes (DR-0048): beside the text (FR-LINK-016), the
     * default and the only layout of a `url` value (FR-PROP-066), or on top
     * (FR-LINK-017).
     */
    layout?: LinkCardLayout
    /** FR-LINK-024–FR-LINK-026: a writer's actions. */
    actions?: Snippet
    /** Resolve a thumbnail blob id to its download URL. */
    blobUrl?: (id: DocumentId) => string
  }

  let {
    link,
    loading = false,
    layout = 'side',
    actions,
    blobUrl = defaultBlobUrl,
  }: Props = $props()

  const preview = $derived(link.preview)
  const host = $derived(linkHost(link.href))
  // FR-LINK-011: without a preview the host is the title and the full link
  // is shown below it.
  const title = $derived(preview?.title ?? host)
  const site = $derived(preview ? (preview.site ?? host) : link.href)
  const description = $derived(preview?.description)
  // FR-LINK-013: the only request a card makes is for its thumbnail blob.
  const imageBlob = $derived(linkImageBlob(link))
  const src = $derived(imageBlob ? blobUrl(imageBlob) : null)
  let failed = $state<string | null>(null)

  // FR-LINK-012: an image that could not be loaded is tried again once the
  // browser is back online.
  function retry(): void {
    if (failed !== null) failed = null
  }
</script>

<svelte:window ononline={retry} />

<!-- FR-LINK-010: one card, the title is the link and its hit area covers the
     whole card; the image is decorative because the title says the same.
     The actions come last and sit above that hit area (FR-LINK-027). -->
<article
  class="link-card"
  data-layout={layout}
  aria-busy={loading || undefined}
>
  {#if src && failed !== src}
    <img
      {src}
      alt=""
      loading="lazy"
      decoding="async"
      draggable="false"
      onerror={() => (failed = src)}
    />
  {/if}
  <p class="link-card-title">
    <a
      class="card-link"
      href={link.href}
      target="_blank"
      rel="noopener noreferrer"
      referrerpolicy="no-referrer">{title}</a
    >
  </p>
  {#if loading && !preview}
    <span class="skeleton link-card-skeleton" aria-hidden="true"></span>
  {:else if description}
    <p class="link-card-description">{description}</p>
  {/if}
  <p class="link-card-site">{site}</p>
  {#if actions}
    <footer class="link-card-actions">{@render actions()}</footer>
  {/if}
</article>
