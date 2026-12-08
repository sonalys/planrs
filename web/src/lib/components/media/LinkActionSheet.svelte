<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { IconName } from '@/lib/components/common/icons'
  import { modalDialog } from '@/lib/components/common/modalDialog'
  import { copyContent } from '@/lib/editor/clipboardCommands'
  import type { LinkCardAlign, LinkShownAs } from '@/lib/models/page/link'
  import { linkCopyContent } from './linkCopy'

  interface Props {
    /** The link's title, or its host without a preview; names the sheet. */
    title: string
    /** The link's address. */
    href: string
    /** How the link is shown now (FR-LINK-042). */
    current: LinkShownAs
    /** The ways to show it a writer may choose; none for a reader. */
    choices?: readonly LinkShownAs[]
    /** FR-LINK-022: offer Load preview. */
    canLoadPreview?: boolean
    /** The app's own formats Copy link adds (FR-LINK-049). */
    copyFormats?: Record<string, string>
    /** FR-LINK-060: the card's alignment in force. */
    align?: LinkCardAlign
    /** FR-LINK-060: offer the alignments; only a writer of a page's block. */
    alignable?: boolean
    onchoose?: (choice: LinkShownAs) => void
    onalign?: (align: LinkCardAlign) => void
    onloadpreview?: () => void
    onclose: () => void
  }

  let {
    title,
    href,
    current,
    choices = [],
    canLoadPreview = false,
    copyFormats = {},
    align = 'left',
    alignable = false,
    onchoose,
    onalign,
    onloadpreview,
    onclose,
  }: Props = $props()

  const id = $props.id()

  const CHOICES: Record<LinkShownAs, { icon: IconName; label: string }> = {
    link: { icon: 'link', label: 'Link' },
    side: { icon: 'layout-side', label: 'Image beside text' },
    stacked: { icon: 'layout-stacked', label: 'Image on top' },
  }

  /** FR-LINK-060: the alignments, as the card's panel names them. */
  const ALIGNMENTS = [
    { value: 'left', label: 'Align left' },
    { value: 'center', label: 'Align centre' },
    { value: 'right', label: 'Align right' },
  ] as const satisfies ReadonlyArray<{ value: LinkCardAlign; label: string }>

  let copied = $state<'copied' | 'failed' | null>(null)

  /** FR-LINK-053: open the link where a link of the card opens. */
  function open(): void {
    window.open(href, '_blank', 'noopener,noreferrer')
    onclose()
  }

  /** FR-LINK-053: copy, say how it went, then close. */
  async function copy(): Promise<void> {
    const done = await copyContent(linkCopyContent(href, copyFormats))
    copied = done ? 'copied' : 'failed'
    setTimeout(onclose, 700)
  }

  function choose(choice: LinkShownAs): void {
    if (choice !== current) onchoose?.(choice)
    onclose()
  }

  /** FR-LINK-060: the alignment in force stores nothing (FR-LINK-058). */
  function chooseAlign(choice: LinkCardAlign): void {
    if (choice !== align) onalign?.(choice)
    onclose()
  }

  function loadPreview(): void {
    onloadpreview?.()
    onclose()
  }

  /**
   * Move the sheet to the page's body before it opens: held from a card or
   * a link inside the page's text, it would otherwise take the text's
   * styles and send its keys to the editor.
   */
  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node)
    return {
      destroy() {
        node.remove()
      },
    }
  }
</script>

<!-- FR-LINK-052: the link's actions as a panel along the bottom of the
     screen; the browser blocks the page behind it, closes it on Escape, the
     back gesture, and a tap outside, and gives focus back (FR-LINK-054). -->
<dialog
  class="link-sheet"
  aria-labelledby={`${id}-title`}
  use:portal
  use:modalDialog={onclose}
>
  <header class="link-sheet-header">
    <div class="link-sheet-heading">
      <h1 id={`${id}-title`} class="link-sheet-title">{title}</h1>
      <p class="link-sheet-href">{href}</p>
    </div>
    <button
      type="button"
      class="link-sheet-close"
      aria-label="Close"
      onclick={onclose}
    >
      <Icon name="close" size={18} />
    </button>
  </header>
  <div class="link-sheet-rows">
    <button type="button" class="link-sheet-row" onclick={open}>
      <Icon name="arrow" size={18} />
      <span>Open link</span>
    </button>
    <button
      type="button"
      class="link-sheet-row"
      data-copied={copied === 'copied' ? '' : undefined}
      onclick={copy}
    >
      <Icon name={copied === 'copied' ? 'check' : 'copy'} size={18} />
      <span>Copy link</span>
      <!-- The copy's outcome, seen and announced alike. -->
      <span class="link-sheet-status" role="status"
        >{copied === 'copied' ? 'Copied' : copied === 'failed' ? 'Copy failed' : ''}</span
      >
    </button>
  </div>
  {#if choices.length > 0}
    <div class="link-sheet-rows" role="group" aria-labelledby={`${id}-show`}>
      <h2 id={`${id}-show`} class="link-sheet-section">Show as</h2>
      {#each choices as choice (choice)}
        <button
          type="button"
          class="link-sheet-row"
          aria-pressed={current === choice}
          onclick={() => choose(choice)}
        >
          <Icon name={CHOICES[choice].icon} size={18} />
          <span>{CHOICES[choice].label}</span>
          {#if current === choice}
            <Icon name="check" size={18} class="link-sheet-current" />
          {/if}
        </button>
      {/each}
    </div>
  {/if}
  {#if alignable}
    <div class="link-sheet-rows" role="group" aria-labelledby={`${id}-align`}>
      <h2 id={`${id}-align`} class="link-sheet-section">Align</h2>
      {#each ALIGNMENTS as choice (choice.value)}
        <button
          type="button"
          class="link-sheet-row"
          aria-pressed={align === choice.value}
          onclick={() => chooseAlign(choice.value)}
        >
          <span class="link-sheet-glyph" aria-hidden="true">
            <span class="align-glyph" data-align={choice.value}></span>
          </span>
          <span>{choice.label}</span>
          {#if align === choice.value}
            <Icon name="check" size={18} class="link-sheet-current" />
          {/if}
        </button>
      {/each}
    </div>
  {/if}
  {#if canLoadPreview}
    <div class="link-sheet-rows">
      <button type="button" class="link-sheet-row" onclick={loadPreview}>
        <Icon name="refresh" size={18} />
        <span>Load preview</span>
      </button>
    </div>
  {/if}
</dialog>
