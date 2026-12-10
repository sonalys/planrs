<script lang="ts">
  import { splitPageName } from '@/lib/models/page/pageModel'
  import {
    isEmojiShortcut,
    titleAfterInput,
    withoutShortcutColon,
  } from '@/lib/models/page/pageTitle'

  interface Props {
    value: string
    editable: boolean
    onchange: (value: string, source: 'input' | 'shortcut') => void
    oncommit: () => void
    /** Enter in the title: the writer is done with it and wants the body. */
    onenter?: () => void
    /**
     * ArrowDown in the title (FR-SECTION-108): move to what is below it.
     * Returns whether focus moved; when it did not, the key keeps its own
     * behavior.
     */
    onarrowdown?: (input: HTMLInputElement) => boolean
    onfocus: () => void
    oniconclick: (anchor: HTMLElement) => void
  }

  let {
    value,
    editable,
    onchange,
    oncommit,
    onenter,
    onarrowdown,
    onfocus,
    oniconclick,
  }: Props = $props()

  let icon = $derived(splitPageName(value).icon)
  let text = $derived(splitPageName(value).title)

  function handleInput(event: Event): void {
    const input = event.currentTarget as HTMLInputElement
    const raw = input.value
    const caret = input.selectionStart ?? raw.length
    const data = (event as InputEvent).data
    if (isEmojiShortcut(raw, caret, data)) {
      const next = withoutShortcutColon(raw, caret)
      input.value = next
      onchange(titleAfterInput(value, next), 'shortcut')
      oniconclick(input)
      return
    }
    onchange(titleAfterInput(value, raw), 'input')
  }
</script>

<div class="page-title-row">
  <button
    type="button"
    class="page-icon"
    class:static={!editable}
    aria-label="Change page icon"
    title="Change page icon"
    disabled={!editable}
    onclick={(event) => oniconclick(event.currentTarget as HTMLElement)}
  >
    {icon}
  </button>
  <span class="page-title-sizer">
    <span class="page-title-mirror" aria-hidden="true">{text || 'Untitled'}</span>
    <input
      class="page-title-input"
      data-focus-key="title"
      size={1}
      value={text}
      placeholder="Untitled"
      aria-label="Page title"
      readonly={!editable}
      onfocus={onfocus}
      oninput={handleInput}
      onblur={oncommit}
      onkeydown={(event) => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault()
          ;(event.currentTarget as HTMLInputElement).blur()
          onenter?.()
          return
        }
        if (
          event.key === 'ArrowDown' &&
          !event.isComposing &&
          !event.defaultPrevented &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          // A selection collapses first, as in a heading (FR-SECTION-108).
          event.currentTarget.selectionStart ===
            event.currentTarget.selectionEnd &&
          onarrowdown?.(event.currentTarget as HTMLInputElement)
        ) {
          // Leaving the title saves it, as any other loss of focus does.
          event.preventDefault()
        }
      }}
    />
  </span>
</div>
