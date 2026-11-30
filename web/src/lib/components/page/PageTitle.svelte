<script lang="ts">
  import { splitPageName } from '@/lib/models/pageModel'
  import {
    isEmojiShortcut,
    titleAfterInput,
    withoutShortcutColon,
  } from '@/lib/models/pageTitle'

  interface Props {
    value: string
    editable: boolean
    onchange: (value: string, source: 'input' | 'shortcut') => void
    oncommit: () => void
    /** Enter in the title: the writer is done with it and wants the body. */
    onenter?: () => void
    onfocus: () => void
    oniconclick: (anchor: HTMLElement) => void
  }

  let {
    value,
    editable,
    onchange,
    oncommit,
    onenter,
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
  <input
    class="page-title-input"
    data-focus-key="title"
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
      }
    }}
  />
</div>
