<script lang="ts">
  import { tick, type ComponentProps } from 'svelte'
  import ReferenceValuePicker from './ReferenceValuePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import { preserveTextSelection } from '@/lib/collab/textSelection'
  import {
    defaultListItem,
    isTextItemType,
    LIST_ITEM_TYPE_OPTIONS,
    listItemText,
    moveListItem,
    parseListItems,
    splitPastedLines,
  } from '@/lib/models/page/compoundValues'
  import { parsePropertyValue, type ListItemType } from '@/lib/models/page/properties'
  import type {
    ReferenceTargetDetails,
    ReferenceValue,
  } from '@/lib/models/page/referencePicker'
  import { altArrowMovesByWord, isImeEnter } from '@/lib/utils/keyboard'

  interface UserOption {
    id: string
    username: string
  }

  interface Props {
    items: unknown[]
    itemType: ListItemType
    documents: ComponentProps<typeof ReferenceValuePicker>['documents']
    users?: UserOption[]
    readOnly?: boolean
    /** Enter saves an item without leaving its field. */
    commitInPlace?: boolean
    /** Called when Enter is pressed with nothing left to add. */
    ondone?: () => void
    /** Called with the field whose draft could not be saved. */
    oninvalid?: (field: HTMLElement, message: string) => void
    loadReferenceTarget?: (id: string) => Promise<ReferenceTargetDetails>
    onchange: (items: unknown[], itemType: ListItemType) => void
  }

  let {
    items,
    itemType,
    documents,
    users = [],
    readOnly = false,
    commitInPlace = false,
    ondone,
    oninvalid,
    loadReferenceTarget,
    onchange,
  }: Props = $props()

  const DRAFT_PLACEHOLDERS: Partial<Record<ListItemType, string>> = {
    url: 'https://…',
    integer: 'Add number',
    float: 'Add number',
    date: 'YYYY-MM-DD',
    coordinates: 'lat, lng',
    color: '#rrggbb',
  }

  let draft = $state('')
  let error = $state('')
  let invalidField = $state<string | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  let draftInput = $state<HTMLInputElement | null>(null)
  let addButton = $state<HTMLButtonElement | null>(null)
  let pendingFocusIndex = $state<number | null>(null)
  // The text an explicit commit already saved, so the blur that follows the
  // commit does not save it a second time.
  let lastCommit: { input: HTMLInputElement; raw: string } | null = null

  let textLike = $derived(isTextItemType(itemType))

  // Each item keeps one element for as long as it is in the list, so removing
  // an item never hands its neighbor's focus or draft to another item.
  let nextKey = 0
  let currentKeys: number[] = []
  let plannedKeys: number[] | null = null
  let keys = $derived.by(() => {
    const length = items.length
    let next: number[]
    if (plannedKeys?.length === length) {
      next = plannedKeys
      plannedKeys = null
    } else {
      // The list can be read again before the planned change arrives; the
      // plan waits for it, and is dropped once the list changed some other way.
      if (length !== currentKeys.length) plannedKeys = null
      next = currentKeys.slice(0, length)
    }
    while (next.length < length) next = [...next, nextKey++]
    currentKeys = next
    return next
  })

  $effect.pre(() => {
    void items
    lastCommit = null
  })

  $effect(() => {
    const index = pendingFocusIndex
    if (index === null || index >= items.length) return
    pendingFocusIndex = null
    void tick().then(() => {
      itemElements()
        [index]?.querySelector<HTMLElement>('input, select, button')
        ?.focus()
    })
  })

  function clearError(): void {
    error = ''
    invalidField = null
  }

  /** Clear the reported problem if it is this field's. */
  function dropError(field: string): void {
    if (invalidField === field) clearError()
  }

  /** Keep the reported field in step with the items after one is removed. */
  function shiftErrorAfterRemoval(index: number): void {
    const match = invalidField?.match(/^item-(\d+)$/)
    if (!match) return
    const at = Number(match[1])
    if (at === index) clearError()
    else if (at > index) invalidField = `item-${at - 1}`
  }

  function fail(field: string, input: HTMLElement | null, cause: unknown): void {
    error = cause instanceof Error ? cause.message : String(cause)
    invalidField = field
    if (input) oninvalid?.(input, error)
  }

  function itemElements(): HTMLElement[] {
    return [...(root?.querySelectorAll<HTMLElement>('[data-list-item]') ?? [])]
  }

  /** Focus an item's field, or the next-item field past either end. */
  function focusField(index: number, caret: 'start' | 'end' = 'end'): void {
    const field =
      itemElements()[index]?.querySelector<HTMLInputElement>(
        'input.list-chip-input',
      ) ?? null
    const target = field ?? draftInput ?? addButton
    if (!target) return
    target.focus()
    if (target instanceof HTMLInputElement && target.type === 'text') {
      const position = caret === 'start' ? 0 : target.value.length
      target.setSelectionRange(position, position)
    }
  }

  function itemText(index: number): string {
    return listItemText(itemType, items[index])
  }

  /**
   * The list once the field's text is applied to its item. Emptied text
   * removes the item; text the item type cannot read reports why.
   */
  function withItemText(
    index: number,
    input: HTMLInputElement,
  ): { values: unknown[]; changed: boolean; removed: boolean } | null {
    const raw = input.value
    const values = [...items]
    if (raw === itemText(index)) {
      return { values, changed: false, removed: false }
    }
    if (raw.trim() === '') {
      values.splice(index, 1)
      return { values, changed: true, removed: true }
    }
    try {
      values[index] = parseListItems(itemType, [raw])[0]
    } catch (cause) {
      fail(`item-${index}`, input, cause)
      return null
    }
    // Text that reads as the stored item, such as `1,2` for `1, 2`, changes
    // nothing; the field goes back to the stored spelling.
    if (listItemText(itemType, values[index]) === itemText(index)) {
      input.value = itemText(index)
      return { values: [...items], changed: false, removed: false }
    }
    return { values, changed: true, removed: false }
  }

  /**
   * Save an item field's text. `next` is where focus is going when the field
   * is being left, so a removed item can hand focus on.
   */
  function commitItem(
    index: number,
    input: HTMLInputElement,
    next: EventTarget | null = null,
  ): boolean {
    if (lastCommit?.input === input && lastCommit.raw === input.value) {
      return true
    }
    const result = withItemText(index, input)
    if (!result) return false
    dropError(`item-${index}`)
    if (!result.changed) return true
    // From here this text is saved. Moving focus below blurs the field, and
    // that blur must not save it a second time.
    lastCommit = { input, raw: input.value }
    if (result.removed) {
      const chip = input.closest('[data-list-item]')
      // Focus on the removed item itself, or heading for its own remove
      // control, would be lost with the item.
      const leavingToChip = next instanceof Node && chip?.contains(next) === true
      if (document.activeElement === input || leavingToChip) {
        moveFocusFrom(index)
      }
      shiftErrorAfterRemoval(index)
      plannedKeys = currentKeys.filter((_, at) => at !== index)
    }
    onchange(result.values, itemType)
    return true
  }

  /** Put focus on a field that outlives the item about to be removed. */
  function moveFocusFrom(index: number): void {
    if (index > 0) focusField(index - 1)
    else if (items.length > 1) focusField(1, 'start')
    else focusField(-1)
  }

  function removeItem(index: number): void {
    const element = itemElements()[index]
    const field = element?.querySelector<HTMLInputElement>(
      'input.list-chip-input',
    )
    // Moving focus blurs the field; its text is going away with the item.
    if (field) lastCommit = { input: field, raw: field.value }
    if (element?.contains(document.activeElement)) moveFocusFrom(index)
    shiftErrorAfterRemoval(index)
    plannedKeys = currentKeys.filter((_, at) => at !== index)
    onchange(
      items.filter((_, at) => at !== index),
      itemType,
    )
  }

  function moveItem(
    index: number,
    direction: -1 | 1,
    input: HTMLInputElement,
  ): void {
    const to = index + direction
    if (to < 0 || to >= items.length) return
    const result = withItemText(index, input)
    if (!result) return
    if (result.removed) {
      commitItem(index, input)
      return
    }
    // The item's element stays where it is and shows its neighbor's value, so
    // focus follows the value to its new position.
    const moved = moveListItem(result.values, index, to)
    input.value = listItemText(itemType, moved[index])
    lastCommit = { input, raw: input.value }
    // Both fields now show stored values, so neither holds a refused draft.
    dropError(`item-${index}`)
    dropError(`item-${to}`)
    onchange(moved, itemType)
    void tick().then(() => focusField(to))
  }

  function setItem(index: number, next: unknown): void {
    dropError(`item-${index}`)
    const values = [...items]
    values[index] = next
    onchange(values, itemType)
  }

  function setItemFromText(index: number, raw: string): void {
    try {
      setItem(index, parsePropertyValue(itemType, raw))
    } catch (cause) {
      fail(`item-${index}`, null, cause)
    }
  }

  function handleItemKeydown(event: KeyboardEvent, index: number): void {
    const input = event.currentTarget as HTMLInputElement
    if (event.key === 'Escape') {
      // Escape abandons the draft, so the blur that follows saves nothing.
      input.value = itemText(index)
      if (invalidField === `item-${index}`) clearError()
      return
    }
    if (event.key === 'Enter') {
      if (isImeEnter(event)) return
      if (!commitInPlace) {
        input.blur()
        return
      }
      event.preventDefault()
      commitItem(index, input)
      return
    }
    const arrow =
      event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
    const start = input.selectionStart
    const end = input.selectionEnd
    const atEdge =
      start === end &&
      (arrow === -1 ? start === 0 : start === input.value.length)
    if (event.altKey && arrow !== 0) {
      if (readOnly || event.ctrlKey || event.metaKey || event.shiftKey) return
      // Where these keys move the caret by a word they keep doing so, and
      // move the item only from the end of the text the caret cannot leave.
      if (altArrowMovesByWord() && !atEdge) return
      event.preventDefault()
      moveItem(index, arrow, input)
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return
    }
    if (event.key === 'Backspace' && input.value === '' && !readOnly) {
      event.preventDefault()
      removeItem(index)
      return
    }
    if (arrow === -1 && atEdge && index > 0) {
      event.preventDefault()
      focusField(index - 1)
    } else if (
      arrow === 1 &&
      atEdge &&
      (index < items.length - 1 || draftInput)
    ) {
      event.preventDefault()
      focusField(index + 1, 'start')
    }
  }

  /** Append the next-item field's text. A blank field has nothing to add. */
  function addDraft(): boolean {
    const raw = draft.trim()
    if (raw === '') {
      draft = ''
      if (invalidField === 'draft') clearError()
      return true
    }
    let parsed: unknown[]
    try {
      parsed = parseListItems(itemType, [raw])
    } catch (cause) {
      fail('draft', draftInput, cause)
      return false
    }
    dropError('draft')
    draft = ''
    onchange([...items, ...parsed], itemType)
    return true
  }

  function handleDraftKeydown(event: KeyboardEvent): void {
    const input = event.currentTarget as HTMLInputElement
    if (event.key === 'Enter') {
      if (isImeEnter(event)) return
      event.preventDefault()
      if (draft.trim() === '') {
        draft = ''
        ondone?.()
        return
      }
      addDraft()
      return
    }
    if (event.key === 'Escape') {
      draft = ''
      if (invalidField === 'draft') clearError()
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return
    }
    if (
      (event.key === 'Backspace' || event.key === 'ArrowLeft') &&
      input.selectionStart === 0 &&
      input.selectionEnd === 0 &&
      items.length > 0
    ) {
      event.preventDefault()
      focusField(items.length - 1)
    }
  }

  function handleDraftPaste(event: ClipboardEvent): void {
    const lines = splitPastedLines(
      event.clipboardData?.getData('text/plain') ?? '',
    )
    if (lines.length < 2) return
    event.preventDefault()
    try {
      const parsed = parseListItems(itemType, lines)
      dropError('draft')
      onchange([...items, ...parsed], itemType)
    } catch (cause) {
      // Nothing was typed, so there is no draft to hold the editor open for.
      fail('draft', null, cause)
    }
  }

  function handleAdd(): void {
    if (textLike) {
      if (draft.trim() === '' || addDraft()) draftInput?.focus()
      return
    }
    pendingFocusIndex = items.length
    onchange([...items, defaultListItem(itemType)], itemType)
  }

  function changeItemType(type: ListItemType): void {
    clearError()
    // The type change always applies: an item that cannot be read as the new
    // type starts over from that type's default instead of blocking it.
    const converted = items.map((item) => {
      try {
        return parsePropertyValue(type, listItemText(itemType, item))
      } catch {
        return defaultListItem(type)
      }
    })
    onchange(converted, type)
  }

  /** Native date inputs only accept a complete `YYYY-MM-DD` value. */
  function datePickerValue(input: unknown): string {
    const raw = listItemText('date', input)
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : ''
  }

  function userOptions(current: unknown) {
    const user = current as { $user?: unknown } | null
    const id = typeof user?.$user === 'string' ? user.$user : ''
    const known =
      id !== '' && !users.some((option) => option.id === id)
        ? [{ id, username: id }, ...users]
        : users
    return [
      { value: '', label: 'Choose a user…' },
      ...known.map((option) => ({
        value: option.id,
        label: `@${option.username}`,
      })),
    ]
  }
</script>

{#snippet datePicker(
  input: unknown,
  onselect: (raw: string, picker: HTMLInputElement) => void,
  label: string,
)}
  <label class="property-date-picker" title={label}>
    <input
      type="date"
      value={datePickerValue(input)}
      readonly={readOnly}
      aria-label={label}
      onchange={(event) =>
        onselect(event.currentTarget.value, event.currentTarget)}
    />
    <span aria-hidden="true">
      <Icon name="calendar" />
    </span>
  </label>
{/snippet}

<div
  class="list-editor"
  class:read-only={readOnly}
  role="group"
  aria-label="List items"
  bind:this={root}
>
  <!-- A press on the blank part of the field starts the next item, like a
       press on a text field's padding. -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="list-editor-items"
    onpointerdown={(event) => {
      if (event.target !== event.currentTarget || !draftInput) return
      event.preventDefault()
      draftInput.focus()
    }}
  >
    {#each items as item, index (keys[index])}
      <span
        class="list-chip"
        class:list-chip-control={!textLike}
        class:invalid={invalidField === `item-${index}`}
        data-list-item={index}
      >
        {#if itemType === 'reference'}
          <!-- FR-PROP-108: the chip already has its own remove button. -->
          <ReferenceValuePicker
            value={item}
            {documents}
            {loadReferenceTarget}
            {readOnly}
            clearable={false}
            ariaLabel={`List item ${index + 1}`}
            onchange={(next: ReferenceValue | null) => setItem(index, next)}
          />
        {:else if itemType === 'user'}
          <Select
            ariaLabel={`List item ${index + 1}`}
            value={(item as { $user?: string } | null)?.$user ?? ''}
            options={userOptions(item)}
            disabled={readOnly}
            onchange={(value) => setItemFromText(index, value)}
          />
        {:else if itemType === 'boolean'}
          <input
            type="checkbox"
            class="property-boolean"
            checked={item === true}
            disabled={readOnly}
            aria-label={`List item ${index + 1}`}
            onchange={(event) => setItem(index, event.currentTarget.checked)}
          />
        {:else}
          {@const text = listItemText(itemType, item)}
          <input
            type="text"
            class="list-chip-input"
            value={text}
            size={Math.max(2, text.length)}
            readonly={readOnly}
            placeholder={itemType === 'date' ? 'YYYY-MM-DD' : undefined}
            aria-label={`List item ${index + 1}`}
            aria-invalid={invalidField === `item-${index}` ? 'true' : undefined}
            use:preserveTextSelection
            oninput={(event) => {
              const field = event.currentTarget
              field.size = Math.max(2, field.value.length)
            }}
            onblur={(event) =>
              commitItem(index, event.currentTarget, event.relatedTarget)}
            onkeydown={(event) => handleItemKeydown(event, index)}
          />
          {#if itemType === 'date'}
            {@render datePicker(
              item,
              (raw) => setItemFromText(index, raw),
              `Pick a date for list item ${index + 1}`,
            )}
          {/if}
        {/if}
        {#if !readOnly}
          <!-- A typed item is removed from the keyboard by clearing it, so its
               remove control does not double the Tab stops of the list. An
               item picked from a control has no text to clear. -->
          <button
            type="button"
            class="list-chip-remove"
            tabindex={textLike ? -1 : undefined}
            title="Remove item"
            aria-label={`Remove item ${index + 1}`}
            onclick={() => removeItem(index)}
          ><Icon name="close" size={10} /></button>
        {/if}
      </span>
    {/each}
    {#if !readOnly}
      {#if textLike}
        <span class="list-chip list-chip-draft" class:invalid={invalidField === 'draft'}>
          <input
            type="text"
            class="list-chip-draft-input"
            bind:this={draftInput}
            bind:value={draft}
            placeholder={DRAFT_PLACEHOLDERS[itemType] ?? 'Add item'}
            aria-label="New list item"
            data-editor-start
            aria-invalid={invalidField === 'draft' ? 'true' : undefined}
            enterkeyhint="done"
            oninput={() => {
              if (invalidField === 'draft') clearError()
            }}
            onblur={() => addDraft()}
            onkeydown={handleDraftKeydown}
            onpaste={handleDraftPaste}
          />
          {#if itemType === 'date'}
            {@render datePicker(
              '',
              (raw, picker) => {
                if (raw === '') return
                dropError('draft')
                draft = ''
                // The same date can be picked again for another item.
                picker.value = ''
                onchange([...items, raw], itemType)
              },
              'Pick a date for a new list item',
            )}
          {/if}
        </span>
      {/if}
      <button
        type="button"
        class="list-chip-add"
        title="Add item"
        aria-label="Add item"
        bind:this={addButton}
        onclick={handleAdd}
      ><Icon name="plus" size={12} /></button>
    {/if}
  </div>
  <div class="list-editor-meta">
    <span aria-hidden="true">Items are</span>
    <Select
      ariaLabel="List item type"
      value={itemType}
      options={LIST_ITEM_TYPE_OPTIONS}
      disabled={readOnly}
      onchange={(value) => changeItemType(value as ListItemType)}
    />
  </div>
  {#if error}<p class="error small" role="alert">{error}</p>{/if}
</div>
