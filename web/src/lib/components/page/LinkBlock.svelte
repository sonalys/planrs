<script lang="ts">
  import { linkHost, parseLinkValue } from '@/lib/models/link'
  import type { LinkBlockConfig } from '@/lib/models/types'
  import LinkPreviewCard from './LinkPreviewCard.svelte'

  interface Props {
    /** The block's link and stored preview (DR-0047). */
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
  }

  let {
    link,
    loading = false,
    canWrite = false,
    online = true,
    onShowAsLink,
    onLoadPreview,
  }: Props = $props()

  // The block's value comes from the page, which any writer can change: only
  // an `http` or `https` link with a valid preview is shown (DR-0047).
  const value = $derived(parseLinkValue(link))
  // The same buttons stand beside every link block of a page; their names say
  // which link they change.
  const name = $derived(value ? (value.preview?.title ?? linkHost(value.href)) : '')
</script>

<div class="link-section">
  {#if value}
    <LinkPreviewCard link={value} {loading} />
    {#if canWrite && (onShowAsLink || onLoadPreview)}
      <div class="link-section-actions">
        {#if onShowAsLink}
          <button
            type="button"
            aria-label={`Show as link: ${name}`}
            onclick={onShowAsLink}>Show as link</button
          >
        {/if}
        {#if onLoadPreview && !value.preview && !loading && online}
          <button
            type="button"
            aria-label={`Load preview: ${name}`}
            onclick={onLoadPreview}>Load preview</button
          >
        {/if}
      </div>
    {/if}
  {:else}
    <p class="link-section-unavailable">Link unavailable</p>
  {/if}
</div>
