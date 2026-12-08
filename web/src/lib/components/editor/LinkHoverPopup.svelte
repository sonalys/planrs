<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import CopyLinkButton from '@/lib/components/media/CopyLinkButton.svelte'
  import LinkLayoutChoice from '@/lib/components/media/LinkLayoutChoice.svelte'
  import type { LinkShownAs } from '@/lib/models/page/link'

  interface Props {
    left: number
    top: number
    href: string
    canPreview: boolean
    onkeep: () => void
    onleave: () => void
    onedit: () => void
    onunlink: () => void
    onchoose: (choice: LinkShownAs) => void
    ondismiss: () => void
  }

  let {
    left,
    top,
    href,
    canPreview,
    onkeep,
    onleave,
    onedit,
    onunlink,
    onchoose,
    ondismiss,
  }: Props = $props()

  /** Move the popup to the page's body, above everything it could sit in. */
  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node)
    return {
      destroy() {
        node.remove()
      },
    }
  }

  /** Keep the link popup inside the left viewport edge if its link is narrow. */
  function clampLinkPopup(
    node: HTMLElement,
    params: { left: number; href: string },
  ): { update: (next: { left: number; href: string }) => void } {
    let currentLeft = params.left
    const clamp = () => {
      const rect = node.getBoundingClientRect()
      if (rect.left < 8) {
        const nextLeft = Math.min(
          window.innerWidth - 8,
          currentLeft + (8 - rect.left),
        )
        if (nextLeft !== currentLeft) {
          node.style.left = `${nextLeft}px`
        }
      }
    }
    queueMicrotask(clamp)
    return {
      update(next) {
        currentLeft = next.left
        queueMicrotask(clamp)
      },
    }
  }

  $effect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') ondismiss()
    }
    document.addEventListener('keydown', handleEscape)
    window.addEventListener('scroll', ondismiss, true)
    return () => {
      document.removeEventListener('keydown', handleEscape)
      window.removeEventListener('scroll', ondismiss, true)
    }
  })
</script>

<!-- FR-LINK-046, FR-LINK-047, FR-EDITOR-063: URL preview, copying, editing,
     and unlinking the link, plus layout choices when it can become a card.
     It keeps the editor's focus and selection, and stays while the pointer
     is on it. -->
<div
  class="rich-text-link-popup"
  style:left={`${left}px`}
  style:top={`${top}px`}
  use:portal
  use:clampLinkPopup={{ left, href }}
  role="presentation"
  onmousedown={(event) => event.preventDefault()}
  onpointerenter={onkeep}
  onpointerleave={onleave}
>
  <span class="rich-text-link-url" title={href}>
    {href}
  </span>
  <div class="rich-text-link-popup-actions">
    <CopyLinkButton {href} />
    <button
      type="button"
      class="link-popup-action"
      title="Edit link"
      aria-label="Edit link"
      onclick={onedit}
    >
      <Icon name="pencil" size={14} />
    </button>
    <button
      type="button"
      class="link-popup-action"
      title="Remove link"
      aria-label="Remove link"
      onclick={onunlink}
    >
      <Icon name="trash" size={14} />
    </button>
    {#if canPreview}
      <span class="link-actions-divider" aria-hidden="true"></span>
      <LinkLayoutChoice
        current="link"
        label="Show link as"
        {onchoose}
      />
    {/if}
  </div>
</div>
