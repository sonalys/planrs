<script lang="ts">
  import type { DocumentId } from '@/lib/models/ids'
  import {
    linkBlockAlign,
    linkBlockLayout,
    linkHost,
    parseLinkValue,
    type LinkCardAlign,
    type LinkCardLayout,
    type LinkShownAs,
  } from '@/lib/models/page/link'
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
  import { watchLongPress } from '@/lib/utils/longPress'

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
    /**
     * FR-LINK-057, FR-LINK-058: store the card's alignment in the page
     * column. Only a link block in a page has one, so only it passes this.
     */
    onAlignChange?: (align: LinkCardAlign) => unknown
    /** Resolve a thumbnail blob id to its download URL. */
    blobUrl?: (id: DocumentId) => string
  }

  let {
    link,
    loading = false,
    canWrite = false,
    online = true,
    onShowAsLink,
    onLoadPreview,
    onLayoutChange,
    onAlignChange,
    blobUrl,
  }: Props = $props()

  /**
   * FR-LINK-057: the choices of the alignment panel, as an image's layout
   * panel has them (FR-IMAGE-046).
   */
  const ALIGNMENTS = [
    { value: 'left', label: 'Align left' },
    { value: 'center', label: 'Align centre' },
    { value: 'right', label: 'Align right' },
  ] as const satisfies ReadonlyArray<{ value: LinkCardAlign; label: string }>

  const uid = $props.id()

  // The block's value comes from the page, which any writer can change: only
  // an `http` or `https` link with a valid preview is shown (DR-0047), any
  // layout but stacked is side (FR-LINK-045), and any alignment but centre
  // or right is left (FR-LINK-059).
  const value = $derived(parseLinkValue(link))
  const layout = $derived(linkBlockLayout(link))
  const align = $derived(linkBlockAlign(link))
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
  // FR-LINK-057, FR-LINK-014: only a writer aligns the card.
  const canAlign = $derived(canWrite && value !== null && onAlignChange !== undefined)
  // FR-LINK-049: copying is for everyone who sees the card; changing it
  // only for a writer (FR-LINK-014).
  const canChange = $derived(
    canWrite && (choices.length > 0 || canLoadPreview || canAlign),
  )
  // FR-LINK-049, FR-LINK-031, FR-LINK-059: the block as the app copies it,
  // so a paste in the app makes the same card without asking for its
  // preview again.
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
                ...(align !== 'left' ? { align } : {}),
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

  /** FR-LINK-058: the alignment in force stores nothing. */
  function chooseAlign(next: LinkCardAlign): void {
    if (next !== align) void onAlignChange?.(next)
  }

  /**
   * FR-LINK-057: the alignment panel is open. It opens from its button, as
   * an image's layout panel does (FR-IMAGE-045), so it covers nothing until
   * asked for; it closes from its button, on Escape, on a press outside the
   * block, and when focus leaves the block.
   */
  let alignOpen = $state(false)
  let alignToggle = $state<HTMLButtonElement | null>(null)
  let alignPanel = $state<HTMLElement | null>(null)
  let section = $state<HTMLElement | null>(null)

  function toggleAlign(): void {
    alignOpen = !alignOpen
  }

  function alignFocusOut(event: FocusEvent): void {
    const to = event.relatedTarget
    if (!(to instanceof Node) || !section?.contains(to)) alignOpen = false
  }

  // Where a click does not focus a button (Safari, Firefox on macOS), focus
  // may never be in the block: a press outside it, or Escape anywhere,
  // closes the panel as well.
  $effect(() => {
    if (!alignOpen) return
    const press = (event: PointerEvent): void => {
      if (event.target instanceof Node && section?.contains(event.target)) return
      alignOpen = false
    }
    const key = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      alignOpen = false
    }
    document.addEventListener('pointerdown', press, true)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', press, true)
      document.removeEventListener('keydown', key)
    }
  })

  // The panel goes away with write access.
  $effect(() => {
    if (!canAlign && alignOpen) alignOpen = false
  })

  /** FR-LINK-057: Escape closes the panel, giving focus back to its button. */
  function alignKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !alignOpen) return
    event.preventDefault()
    event.stopPropagation()
    const inPanel =
      document.activeElement instanceof Node &&
      (alignPanel?.contains(document.activeElement) ?? false)
    alignOpen = false
    if (inPanel) alignToggle?.focus({ preventScroll: true })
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
  {#if canAlign}
    <!-- FR-LINK-057: the button draws the alignment in force and expands
         the panel above the actions, as an image's Layout button does
         (FR-IMAGE-045). -->
    <button
      type="button"
      class="link-align-toggle"
      bind:this={alignToggle}
      aria-label={`Alignment: ${name}`}
      title="Alignment"
      aria-expanded={alignOpen}
      aria-controls={`${uid}-align`}
      onclick={toggleAlign}
    >
      <span class="align-glyph" data-align={align} aria-hidden="true"></span>
    </button>
    <div
      class="link-align-panel"
      id={`${uid}-align`}
      bind:this={alignPanel}
      hidden={!alignOpen}
    >
      <span class="link-align-name" id={`${uid}-align-name`}>Align</span>
      <!-- One of the three is always pressed (FR-LINK-057). -->
      <div
        class="link-align-choices"
        role="group"
        aria-labelledby={`${uid}-align-name`}
      >
        {#each ALIGNMENTS as choice (choice.value)}
          <button
            type="button"
            class="link-align-choice"
            aria-pressed={align === choice.value}
            aria-label={choice.label}
            title={choice.label}
            onclick={() => chooseAlign(choice.value)}
          >
            <span class="align-glyph" data-align={choice.value} aria-hidden="true"
            ></span>
          </button>
        {/each}
      </div>
    </div>
  {/if}
  {#if canWrite && canLoadPreview}
    <button
      type="button"
      aria-label={`Load preview: ${name}`}
      onclick={onLoadPreview}>Load preview</button
    >
  {/if}
{/snippet}

<!-- FR-LINK-057: Escape and focus leaving the block close the alignment
     panel; the keys and focus belong to the buttons inside. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="link-section"
  bind:this={section}
  use:holdCard
  onfocusout={canAlign ? alignFocusOut : undefined}
  onkeydown={canAlign ? alignKeydown : undefined}
>
  {#if value}
    <LinkPreviewCard
      link={value}
      {loading}
      {layout}
      {actions}
      {blobUrl}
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
    {align}
    alignable={canAlign}
    onchoose={choose}
    onalign={chooseAlign}
    onloadpreview={onLoadPreview}
    onclose={() => (sheetOpen = false)}
  />
{/if}
