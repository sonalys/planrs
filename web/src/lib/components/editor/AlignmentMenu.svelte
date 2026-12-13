<script lang="ts">
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import {
    TEXT_ALIGN_CHOICES,
    type TextAlignChoice,
  } from '@/lib/editor/textAlign'

  interface Props {
    open: boolean
    below: boolean
    currentAlign: TextAlignChoice
    menuId: string
    ontoggle: () => void
    onclose: () => void
    onapply: (value: TextAlignChoice) => void
  }

  let {
    open,
    below,
    currentAlign,
    menuId,
    ontoggle,
    onclose,
    onapply,
  }: Props = $props()

  let toggleButton = $state<HTMLButtonElement | null>(null)

  function alignChoiceLabel(
    choice: (typeof TEXT_ALIGN_CHOICES)[number],
  ): string {
    return choice.value === 'center' ? 'Align center' : choice.label
  }
</script>

<!-- FR-EDITOR-045, FR-ASSISTIVE-023: alignment choices hosted on FloatingMenu. -->
<div class="rich-text-align-control">
  <button
    type="button"
    bind:this={toggleButton}
    class:active={open || currentAlign !== 'left'}
    title="Text alignment"
    aria-label="Text alignment"
    aria-expanded={open}
    aria-controls={open ? menuId : undefined}
    onclick={ontoggle}
  >
    <span class="align-glyph" data-align={currentAlign} aria-hidden="true"
    ></span>
  </button>
  {#if open}
    <FloatingMenu
      id={menuId}
      class={`rich-text-aligns${below ? ' below' : ''}`}
      anchor={toggleButton}
      placement={below ? 'bottom-center' : 'top-center'}
      gap={6}
      mode="group"
      initialFocus="none"
      restoreFocus="escape"
      keepFocus={['.rich-text-toolbar']}
      ariaLabel="Text alignment"
      onclose={() => onclose()}
    >
      {#each TEXT_ALIGN_CHOICES as choice (choice.value)}
        {@const label = alignChoiceLabel(choice)}
        <button
          type="button"
          class:active={currentAlign === choice.value}
          aria-pressed={currentAlign === choice.value}
          title={label}
          aria-label={label}
          data-align-choice={choice.value}
          onclick={() => onapply(choice.value)}
        >
          <span class="align-glyph" data-align={choice.value} aria-hidden="true"
          ></span>
        </button>
      {/each}
    </FloatingMenu>
  {/if}
</div>
