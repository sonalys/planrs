<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { createDraft } from '@/lib/forms/draft.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'

  interface Props {
    initialValue: string
    ariaLabel: string
    placeholder?: string
    icon?: string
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
    icon = '',
    confirmLabel = 'Save',
    cancelLabel = 'Cancel',
    style = '',
    onsubmit,
    oncancel,
  }: Props = $props()

  let input = $state<HTMLInputElement | null>(null)
  const draft = createDraft(untrack(() => published))

  onMount(() => input?.focus())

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
  class="inline-form folder-edit-row"
  class:unpublished={draft.dirty}
  data-unpublished={draft.dirty}
  {style}
  onfocusout={handleFocusOut}
>
  {#if icon}<span class="page-list-icon">{icon}</span>{/if}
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
