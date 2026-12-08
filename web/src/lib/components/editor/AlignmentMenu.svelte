<script lang="ts">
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

<!-- FR-EDITOR-045: the canvas's alignment choices, in a button group. -->
<div class="rich-text-align-control">
  <button
    type="button"
    bind:this={toggleButton}
    class:active={open || currentAlign !== 'left'}
    title="Text alignment"
    aria-label="Text alignment"
    aria-expanded={open}
    aria-controls={menuId}
    onclick={ontoggle}
    onkeydown={(event) => {
      if (event.key === 'Escape' && open) {
        event.preventDefault()
        event.stopPropagation()
        onclose()
      }
    }}
  >
    <span class="align-glyph" data-align={currentAlign} aria-hidden="true"
    ></span>
  </button>
  {#if open}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="rich-text-aligns"
      class:below
      id={menuId}
      role="group"
      aria-label="Text alignment"
      onkeydown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        onclose()
        toggleButton?.focus()
      }}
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
    </div>
  {/if}
</div>
