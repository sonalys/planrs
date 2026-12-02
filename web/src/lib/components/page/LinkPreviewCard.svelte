<script lang="ts">
  import { blobUrl } from '@/lib/api/client'
  import { linkHost, linkImageBlob, type LinkValue } from '@/lib/models/link'

  interface Props {
    /** The link and the preview stored with it (DR-0045). */
    link: LinkValue
    /** The member who added the link is waiting for its preview (FR-LINK-005). */
    loading?: boolean
  }

  let { link, loading = false }: Props = $props()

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
     whole card; the image is decorative because the title says the same. -->
<article class="link-card" aria-busy={loading || undefined}>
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
</article>
