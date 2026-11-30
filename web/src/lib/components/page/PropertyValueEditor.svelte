<script lang="ts">
  import { tick } from 'svelte'
  import Self from './PropertyValueEditor.svelte'
  import ReferenceValuePicker from './ReferenceValuePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/forms/Select.svelte'
  import {
    type ReferencePropertyOption,
    type ReferenceTargetDetails,
    type ReferenceValue,
  } from '@/lib/models/referencePicker'
  import { parsePropertyValue } from '@/lib/models/properties'
  import { preserveTextSelection } from '@/lib/collab/textSelection'

  const PROPERTY_TYPES = [
    'string',
    'url',
    'reference',
    'user',
    'integer',
    'float',
    'boolean',
    'date',
    'list',
    'dict',
    'coordinates',
  ] as const
  type PropertyType = (typeof PROPERTY_TYPES)[number]
  const LIST_ITEM_TYPES = [
    'string',
    'url',
    'reference',
    'user',
    'integer',
    'float',
    'boolean',
    'date',
    'coordinates',
  ] as const
  type ListItemType = (typeof LIST_ITEM_TYPES)[number]

  const PROPERTY_TYPE_OPTIONS = PROPERTY_TYPES.map((type) => ({
    value: type,
    label: type,
  }))
  const LIST_ITEM_TYPE_OPTIONS = LIST_ITEM_TYPES.map((type) => ({
    value: type,
    label: type,
  }))

  interface DocumentOption {
    id: string
    title: string
    properties?: ReferencePropertyOption[]
  }

  interface UserOption {
    id: string
    username: string
  }

  interface Props {
    value: unknown
    documents: DocumentOption[]
    users?: UserOption[]
    readOnly?: boolean
    showType?: boolean
    multiline?: boolean
    onNavigate?: (direction: -1 | 1) => void
    /**
     * Enter saves the draft without leaving its field, so an invalid draft
     * stays in front of the writer instead of being dropped on blur.
     */
    commitInPlace?: boolean
    /** Called after Enter saved the top-level value with `commitInPlace`. */
    ondone?: () => void
    /** Called with the field whose draft could not be saved. */
    oninvalid?: (field: HTMLElement, message: string) => void
    loadReferenceTarget?: (id: string) => Promise<ReferenceTargetDetails>
    onchange: (value: unknown) => void
  }

  let {
    value,
    documents,
    users = [],
    readOnly = false,
    showType = true,
    multiline = false,
    onNavigate,
    commitInPlace = false,
    ondone,
    oninvalid,
    loadReferenceTarget,
    onchange,
  }: Props = $props()

  type TextField = HTMLInputElement | HTMLTextAreaElement

  let newKey = $state('')
  let error = $state('')
  let invalidField = $state<string | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  let newKeyInput = $state<HTMLInputElement | null>(null)
  let pendingFocusKey = $state<string | null>(null)
  let enterCommit: { input: TextField; raw: string } | null = null

  function entryOf(input: unknown): {
    type: PropertyType
    value: unknown
    itemType: ListItemType
  } {
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const record = input as Record<string, unknown>
      if (
        typeof record.type === 'string' &&
        (PROPERTY_TYPES as readonly string[]).includes(record.type)
      ) {
        return {
          type: record.type as PropertyType,
          value: record.value,
          itemType:
            typeof record.item_type === 'string' &&
            (LIST_ITEM_TYPES as readonly string[]).includes(record.item_type)
              ? (record.item_type as ListItemType)
              : 'string',
        }
      }
    }
    return { type: 'string', value: input, itemType: 'string' }
  }

  let entry = $derived(entryOf(value))

  function scalarText(type: ListItemType, input: unknown): string {
    if (type === 'reference') {
      const reference = input as { $ref?: unknown } | null
      return typeof reference?.$ref === 'string' ? reference.$ref : ''
    }
    if (type === 'user') {
      const user = input as { $user?: unknown } | null
      return typeof user?.$user === 'string' ? user.$user : ''
    }
    if (type === 'coordinates') {
      const point = input as { lat?: unknown; lng?: unknown } | null
      return typeof point?.lat === 'number' && typeof point?.lng === 'number'
        ? `${point.lat}, ${point.lng}`
        : ''
    }
    if (type === 'boolean') return input === true ? 'true' : 'false'
    if (input === undefined || input === null) return ''
    return typeof input === 'string' ? input : String(input)
  }

  /** Native date inputs only accept a complete `YYYY-MM-DD` value. */
  function datePickerValue(input: unknown): string {
    const raw = scalarText('date', input)
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : ''
  }

  function handleTextKeydown(event: KeyboardEvent): void {
    const target = event.currentTarget as
      | HTMLInputElement
      | HTMLTextAreaElement
    if (event.key === 'Escape') {
      revertText('value', target, rootText())
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (!commitInPlace) {
        target.blur()
        return
      }
      if (commitRoot(target, true)) ondone?.()
      return
    }
    if (
      !onNavigate ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
    ) {
      return
    }
    if (
      target instanceof HTMLInputElement &&
      target.type !== 'text' &&
      target.type !== 'url'
    ) {
      return
    }
    const position = target.selectionStart ?? 0
    const text = target.value
    const atFirstLine = text.lastIndexOf('\n', Math.max(0, position - 1)) === -1
    const atLastLine = text.indexOf('\n', position) === -1
    if (event.key === 'ArrowUp' && atFirstLine) {
      event.preventDefault()
      onNavigate(-1)
      return
    }
    if (event.key === 'ArrowDown' && atLastLine) {
      event.preventDefault()
      onNavigate(1)
    }
  }

  function defaultValue(type: PropertyType): unknown {
    if (type === 'list') return { type, item_type: 'string', value: [] }
    if (type === 'dict') return { type, value: {} }
    if (type === 'reference' || type === 'user') {
      return { type, value: null }
    }
    if (type === 'coordinates') return { type, value: null }
    if (type === 'boolean') return { type, value: false }
    if (type === 'date' || type === 'url' || type === 'string') {
      return { type, value: '' }
    }
    return { type, value: null }
  }

  function emit(type: PropertyType, next: unknown, itemType?: ListItemType): void {
    onchange({
      type,
      ...(type === 'list' ? { item_type: itemType ?? 'string' } : {}),
      value: next,
    })
  }

  function changeRootType(type: PropertyType): void {
    if (type === 'list') {
      onchange({ type: 'list', item_type: 'string', value: [] })
    } else if (type === 'dict') {
      onchange({ type: 'dict', value: {} })
    } else {
      onchange(defaultValue(type))
    }
  }

  function defaultScalar(type: ListItemType): unknown {
    if (type === 'string' || type === 'url' || type === 'date') return ''
    if (type === 'boolean') return false
    if (type === 'reference' || type === 'user') return null
    if (type === 'coordinates') return { lat: 0, lng: 0 }
    return 0
  }

  function listValues(input: unknown): unknown[] {
    return Array.isArray(input) ? input : []
  }

  function dictValues(input: unknown): Record<string, unknown> {
    return input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {}
  }

  function clearError(): void {
    error = ''
    invalidField = null
  }

  /**
   * Save a text field's draft. An unchanged draft saves nothing, and an
   * invalid one marks the field and reports it instead of being dropped.
   */
  function commitText(
    field: string,
    input: TextField,
    committed: string,
    apply: (raw: string) => void,
    viaEnter = false,
  ): boolean {
    const raw = input.value
    // Enter already saved this text; the blur that follows when the field
    // closes must not save it a second time.
    if (enterCommit?.input === input && enterCommit.raw === raw) return true
    if (raw === committed) {
      if (invalidField === field) clearError()
      return true
    }
    try {
      apply(raw)
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
      invalidField = field
      oninvalid?.(input, error)
      return false
    }
    clearError()
    if (viaEnter) enterCommit = { input, raw }
    return true
  }

  /** Escape abandons the draft, so the blur that follows has nothing to save. */
  function revertText(field: string, input: TextField, committed: string): void {
    input.value = committed
    if (invalidField === field) clearError()
  }

  function rootText(): string {
    return scalarText(entry.type as ListItemType, entry.value)
  }

  function commitRoot(input: TextField, viaEnter = false): boolean {
    return commitText(
      'value',
      input,
      rootText(),
      (raw) => emit(entry.type, parsePropertyValue(entry.type, raw)),
      viaEnter,
    )
  }

  function itemText(index: number): string {
    return scalarText(entry.itemType, listValues(entry.value)[index])
  }

  function commitItem(
    index: number,
    input: TextField,
    viaEnter = false,
  ): boolean {
    return commitText(
      `item-${index}`,
      input,
      itemText(index),
      (raw) => {
        const values = [...listValues(entry.value)]
        values[index] = parsePropertyValue(entry.itemType, raw)
        emit('list', values, entry.itemType)
      },
      viaEnter,
    )
  }

  function handleItemKeydown(event: KeyboardEvent, index: number): void {
    const target = event.currentTarget as HTMLInputElement
    if (event.key === 'Escape') {
      revertText(`item-${index}`, target, itemText(index))
      return
    }
    if (event.key !== 'Enter') return
    if (!commitInPlace) {
      target.blur()
      return
    }
    event.preventDefault()
    commitItem(index, target, true)
  }

  function setScalar(raw: string): void {
    try {
      clearError()
      emit(entry.type, parsePropertyValue(entry.type, raw))
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
  }

  function setBoolean(next: boolean): void {
    clearError()
    emit('boolean', next)
  }

  function setListBoolean(index: number, next: boolean): void {
    clearError()
    const values = [...listValues(entry.value)]
    values[index] = next
    emit('list', values, entry.itemType)
  }

  function setListValue(index: number, raw: string): void {
    try {
      clearError()
      const values = [...listValues(entry.value)]
      values[index] = parsePropertyValue(entry.itemType, raw)
      emit('list', values, entry.itemType)
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
  }

  function setListReference(index: number, value: ReferenceValue | null): void {
    clearError()
    const values = [...listValues(entry.value)]
    values[index] = value
    emit('list', values, entry.itemType)
  }

  function addListItem(): void {
    emit(
      'list',
      [...listValues(entry.value), defaultScalar(entry.itemType)],
      entry.itemType,
    )
  }

  function removeListItem(index: number): void {
    // Item fields are keyed by position, so a pending error would otherwise
    // move to whichever item takes the removed one's place.
    clearError()
    emit(
      'list',
      listValues(entry.value).filter((_, itemIndex) => itemIndex !== index),
      entry.itemType,
    )
  }

  function changeListItemType(type: ListItemType): void {
    clearError()
    // The type change always applies: an item that cannot be read as the new
    // type starts over from that type's default instead of blocking it.
    const converted = listValues(entry.value).map((item) => {
      try {
        return parsePropertyValue(type, scalarText(entry.itemType, item))
      } catch {
        return defaultScalar(type)
      }
    })
    emit('list', converted, type)
  }

  function updateDictEntry(key: string, next: unknown): void {
    emit('dict', { ...dictValues(entry.value), [key]: next })
  }

  function removeDictEntry(key: string): void {
    const values = { ...dictValues(entry.value) }
    delete values[key]
    emit('dict', values)
  }

  function addDictEntry(): void {
    const key = newKey.trim()
    if (key === '') return
    if (key in dictValues(entry.value)) {
      error = 'That key already exists.'
      invalidField = 'new-key'
      return
    }
    clearError()
    // Clearing the key disables Add, and a disabled button drops focus to the
    // page. Hold focus on the key until the new entry is there to take it.
    newKeyInput?.focus()
    emit('dict', { ...dictValues(entry.value), [key]: { type: 'string', value: '' } })
    newKey = ''
    pendingFocusKey = key
  }

  $effect.pre(() => {
    void value
    enterCommit = null
  })

  $effect(() => {
    const key = pendingFocusKey
    if (key === null || !(key in dictValues(entry.value))) return
    pendingFocusKey = null
    void tick().then(() => {
      const active = document.activeElement
      // Leave focus alone if the writer has already moved on.
      if (active !== newKeyInput && active !== document.body) return
      const added = [...(root?.children ?? [])].find(
        (child) => (child as HTMLElement).dataset.dictKey === key,
      )
      added
        ?.querySelector<HTMLElement>('input[aria-label="Property value"]')
        ?.focus()
    })
  })

  function userOptions(current: unknown): UserOption[] {
    const user = current as { $user?: unknown } | null
    const id = typeof user?.$user === 'string' ? user.$user : ''
    if (id !== '' && !users.some((option) => option.id === id)) {
      return [{ id, username: id }, ...users]
    }
    return users
  }

  function userSelectOptions(current: unknown) {
    return [
      { value: '', label: 'Choose a user…' },
      ...userOptions(current).map((option) => ({
        value: option.id,
        label: `@${option.username}`,
      })),
    ]
  }
</script>

<div class="property-value-editor" bind:this={root}>
  {#snippet datePicker(
    input: unknown,
    onselect: (raw: string) => void,
    label: string,
  )}
    <label class="property-date-picker" title={label}>
      <input
        type="date"
        value={datePickerValue(input)}
        readonly={readOnly}
        aria-label={label}
        onchange={(event) => onselect(event.currentTarget.value)}
      />
      <span aria-hidden="true">
        <Icon name="calendar" />
      </span>
    </label>
  {/snippet}

  {#if showType}
    <Select
      ariaLabel="Property value type"
      value={entry.type}
      options={PROPERTY_TYPE_OPTIONS}
      disabled={readOnly}
      onchange={(value) => changeRootType(value as PropertyType)}
    />
  {/if}

  {#if entry.type === 'reference'}
    <ReferenceValuePicker
      value={entry.value}
      documents={documents}
      {loadReferenceTarget}
      {readOnly}
      ariaLabel="Reference target"
      onchange={(next) => emit('reference', next)}
    />
  {:else if entry.type === 'user'}
    <Select
      ariaLabel="User"
      value={(entry.value as { $user?: string } | null)?.$user ?? ''}
      options={userSelectOptions(entry.value)}
      disabled={readOnly}
      onchange={(value) =>
        emit('user', value === '' ? null : { $user: value })}
    />
  {:else if entry.type === 'boolean'}
    <label class="property-boolean-field">
      <input
        type="checkbox"
        class="property-boolean"
        checked={entry.value === true}
        disabled={readOnly}
        aria-label="Property value"
        onchange={(event) => setBoolean(event.currentTarget.checked)}
      />
    </label>
  {:else if entry.type === 'list'}
    <div class="property-children-head">
      <span>List items</span>
      <Select
        ariaLabel="List item type"
        value={entry.itemType}
        options={LIST_ITEM_TYPE_OPTIONS}
        disabled={readOnly}
        onchange={(value) =>
          changeListItemType(value as ListItemType)}
      />
      {#if !readOnly}
        <button class="secondary small" onclick={addListItem}>Add item</button>
      {/if}
    </div>
    {#each listValues(entry.value) as item, index (index)}
      <div class="property-child-row">
        {#if entry.itemType === 'reference'}
          <ReferenceValuePicker
            value={item}
            documents={documents}
            {loadReferenceTarget}
            {readOnly}
            ariaLabel={`List item ${index + 1}`}
            onchange={(next) => setListReference(index, next)}
          />
        {:else if entry.itemType === 'user'}
          <Select
            ariaLabel={`List item ${index + 1}`}
            value={(item as { $user?: string } | null)?.$user ?? ''}
            options={userSelectOptions(item)}
            disabled={readOnly}
            onchange={(value) => setListValue(index, value)}
          />
        {:else if entry.itemType === 'boolean'}
          <label class="property-boolean-field">
            <input
              type="checkbox"
              class="property-boolean"
              checked={item === true}
              disabled={readOnly}
              aria-label={`List item ${index + 1}`}
              onchange={(event) =>
                setListBoolean(index, event.currentTarget.checked)}
            />
          </label>
        {:else if entry.itemType === 'date'}
          <div class="property-date-editor">
            <input
              type="text"
              value={scalarText(entry.itemType, item)}
              readonly={readOnly}
              placeholder="YYYY-MM-DD"
              aria-label={`List item ${index + 1}`}
              aria-invalid={invalidField === `item-${index}` ? 'true' : undefined}
              use:preserveTextSelection
              onblur={(event) => commitItem(index, event.currentTarget)}
              onkeydown={(event) => handleItemKeydown(event, index)}
            />
            {@render datePicker(
              item,
              (raw) => setListValue(index, raw),
              `Pick a date for list item ${index + 1}`,
            )}
          </div>
        {:else}
          <input
            type="text"
            value={scalarText(entry.itemType, item)}
            readonly={readOnly}
            aria-label={`List item ${index + 1}`}
            aria-invalid={invalidField === `item-${index}` ? 'true' : undefined}
            use:preserveTextSelection
            onblur={(event) => commitItem(index, event.currentTarget)}
            onkeydown={(event) => handleItemKeydown(event, index)}
          />
        {/if}
        {#if !readOnly}
          <button
            class="row-action"
            title="Remove item"
            aria-label="Remove item"
            onclick={() => removeListItem(index)}
          ><Icon name="close" size={12} /></button>
        {/if}
      </div>
    {/each}
  {:else if entry.type === 'dict'}
    <div class="property-children-head">
      <span>Dictionary entries</span>
    </div>
    {#each Object.entries(dictValues(entry.value)) as [key, item] (key)}
      <div class="property-dict-entry" data-dict-key={key}>
        <code class="property-key">{key}</code>
        <Self
          value={item}
          {documents}
          {users}
          {readOnly}
          {commitInPlace}
          {oninvalid}
          {loadReferenceTarget}
          onchange={(next) => updateDictEntry(key, next)}
        />
        {#if !readOnly}
          <button
            class="row-action"
            title="Remove entry"
            aria-label="Remove entry"
            onclick={() => removeDictEntry(key)}
          ><Icon name="close" size={12} /></button>
        {/if}
      </div>
    {/each}
    {#if !readOnly}
      <div class="property-child-row new-dict-row">
        <input
          bind:this={newKeyInput}
          bind:value={newKey}
          placeholder="key"
          aria-label="New dictionary key"
          aria-invalid={invalidField === 'new-key' ? 'true' : undefined}
          onkeydown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            addDictEntry()
          }}
        />
        <button
          class="secondary small"
          onclick={addDictEntry}
          disabled={newKey.trim() === ''}
        >Add</button>
      </div>
    {/if}
  {:else if entry.type === 'coordinates'}
    <input
      value={scalarText('coordinates', entry.value)}
      readonly={readOnly}
      placeholder="lat, lng"
      aria-label="Coordinates"
      aria-invalid={invalidField === 'value' ? 'true' : undefined}
      use:preserveTextSelection
      onblur={(event) => commitRoot(event.currentTarget)}
      onkeydown={handleTextKeydown}
    />
  {:else if entry.type === 'date'}
    <div class="property-date-editor">
      <input
        type="text"
        value={scalarText(entry.type, entry.value)}
        readonly={readOnly}
        placeholder="YYYY-MM-DD"
        aria-label="Property value"
        aria-invalid={invalidField === 'value' ? 'true' : undefined}
        use:preserveTextSelection
        onblur={(event) => commitRoot(event.currentTarget)}
        onkeydown={handleTextKeydown}
      />
      {@render datePicker(entry.value, setScalar, 'Pick a date')}
    </div>
  {:else if multiline && entry.type === 'string'}
    <textarea
      class="property-multiline"
      rows="1"
      value={scalarText(entry.type as ListItemType, entry.value)}
      readonly={readOnly}
      aria-label="Property value"
      aria-invalid={invalidField === 'value' ? 'true' : undefined}
      use:preserveTextSelection
      onblur={(event) => commitRoot(event.currentTarget)}
      onkeydown={handleTextKeydown}
    ></textarea>
  {:else}
    <input
      type="text"
      value={scalarText(entry.type as ListItemType, entry.value)}
      readonly={readOnly}
      aria-label="Property value"
      aria-invalid={invalidField === 'value' ? 'true' : undefined}
      use:preserveTextSelection
      onblur={(event) => commitRoot(event.currentTarget)}
      onkeydown={handleTextKeydown}
    />
  {/if}
  {#if error}<p class="error small" role="alert">{error}</p>{/if}
</div>
