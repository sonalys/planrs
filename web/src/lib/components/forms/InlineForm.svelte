<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { createDraft } from '@/lib/utils/draft.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'

  interface Props {
    initialValue: string
    ariaLabel: string
    placeholder?: string
    confirmLabel?: string
    cancelLabel?: string
    style?: string
    onsubmit: (value: string) => void | Promise<void>
    oncancel: () => void
  }

  let {
    initialValue: published,
    ariaLabel,
    placeholder = '',
    confirmLabel = 'Save',
    cancelLabel = 'Cancel',
    style = '',
    onsubmit,
    oncancel,
  }: Props = $props()

  let input = $state<HTMLInputElement | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  const draft = createDraft(untrack(() => published))

  /** The nearest ancestor that scrolls sideways, such as the page list. */
  function sidewaysScroller(from: HTMLElement | null): HTMLElement | null {
    for (let element = from; element; element = element.parentElement) {
      const { overflowX } = getComputedStyle(element)
      if (overflowX === 'auto' || overflowX === 'scroll') return element
    }
    return null
  }

  onMount(() => {
    // FR-SIDEBAR-082: focusing the field may scroll the list to it; once the
    // field is gone and its row is back, the list returns to where it was.
    const scroller = sidewaysScroller(root?.parentElement ?? null)
    const left = scroller?.scrollLeft ?? 0
    input?.focus()
    if (input) {
      // FR-SIDEBAR-090: place the caret at the end so pre-filled prefixes like
      // "📁 " let typing append immediately while Backspace removes the emoji.
      const end = input.value.length
      input.setSelectionRange(end, end)
    }
    return () => {
      if (!scroller || left === 0) return
      requestAnimationFrame(() => {
        scroller.scrollLeft = left
      })
    }
  })

  function submit(): void {
    void onsubmit(draft.value)
  }

  function handleFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null
    if (next && event.currentTarget instanceof Node) {
      if (event.currentTarget.contains(next)) return
    }
    oncancel()
  }
</script>

<div
  bind:this={root}
  class="inline-form folder-edit-row"
  class:unpublished={draft.dirty}
  data-unpublished={draft.dirty}
  {style}
  onfocusout={handleFocusOut}
>
  <input
    bind:this={input}
    bind:value={draft.value}
    class="inline-input"
    {placeholder}
    aria-label={ariaLabel}
    autocomplete="off"
    oncontextmenu={(event) => event.stopPropagation()}
    onkeydown={(event) => {
      if (event.key === 'Enter') {
        if (event.isComposing || event.keyCode === 229) return
        event.preventDefault()
        submit()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        oncancel()
      }
    }}
  />
  <button
    type="button"
    class="tree-action confirm"
    title={confirmLabel}
    aria-label={confirmLabel}
    onclick={submit}
  >
    ✓
  </button>
  <button
    type="button"
    class="tree-action"
    title={cancelLabel}
    aria-label={cancelLabel}
    onclick={oncancel}
  >
    <Icon name="close" size={12} />
  </button>
</div>
