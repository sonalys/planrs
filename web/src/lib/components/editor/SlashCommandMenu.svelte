<script lang="ts">
  import type { SectionCommand } from '@/lib/models/page/sectionCommands'

  interface Props {
    options: readonly SectionCommand[]
    activeIndex: number
    position: { x: number; y: number }
    element?: HTMLDivElement | null
    onhover: (index: number) => void
    onselect: (command: SectionCommand) => void
  }

  let {
    options,
    activeIndex,
    position,
    element = $bindable(null),
    onhover,
    onselect,
  }: Props = $props()

  let lastPointer: { x: number; y: number } | null = null
  let pointerMoved = false

  const supportsPopover =
    typeof HTMLElement !== 'undefined' &&
    typeof HTMLElement.prototype.showPopover === 'function'

  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node)
    if (supportsPopover) {
      try {
        node.showPopover()
      } catch {}
    }
    return {
      destroy() {
        if (supportsPopover) {
          try {
            node.hidePopover()
          } catch {}
        }
        node.remove()
      },
    }
  }
</script>

<div
  class="slash-picker"
  popover={supportsPopover ? 'manual' : undefined}
  bind:this={element}
  use:portal
  style={`left: ${position.x}px; top: ${position.y}px`}
  role="listbox"
  tabindex="-1"
  aria-label="Section commands"
  onpointerdown={(event) => {
    if (event.pointerType !== 'touch' && event.target !== event.currentTarget) {
      event.preventDefault()
    }
  }}
  onmousedown={(event) => {
    if (event.target !== event.currentTarget) event.preventDefault()
  }}
>
  {#if options.length === 0}
    <div class="slash-picker-empty">No commands found</div>
  {:else}
    {#each options as command, index (command.command)}
      <button
        type="button"
        role="option"
        aria-selected={index === activeIndex}
        class:active={index === activeIndex}
        onpointermove={(event) => {
          if (event.pointerType === 'touch') return
          if (lastPointer === null) {
            lastPointer = { x: event.clientX, y: event.clientY }
            return
          }
          if (
            !pointerMoved &&
            Math.abs(event.clientX - lastPointer.x) < 2 &&
            Math.abs(event.clientY - lastPointer.y) < 2
          ) {
            return
          }
          pointerMoved = true
          lastPointer = { x: event.clientX, y: event.clientY }
          onhover(index)
        }}
        onclick={() => onselect(command)}
      >
        <span class="slash-picker-icon" aria-hidden="true">{command.icon}</span>
        <span class="slash-picker-text">
          <span class="slash-picker-label">{command.label}</span>
          <span class="slash-picker-description">{command.description}</span>
        </span>
      </button>
    {/each}
  {/if}
</div>
