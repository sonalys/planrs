<script lang="ts">
  import { tick, type ComponentProps } from 'svelte'
  import PropertyValueEditor from './PropertyValueEditor.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    addDictEntries,
    convertTypedValue,
    dictKeyProblem,
    parseDictLines,
    renameDictKey,
  } from '@/lib/models/page/compoundValues'
  import {
    PROPERTY_TYPE_OPTIONS,
    propertyEntry,
    type PropertyType,
  } from '@/lib/models/page/properties'
  import { isImeEnter } from '@/lib/utils/keyboard'

  type EditorProps = ComponentProps<typeof PropertyValueEditor>

  interface Props {
    entries: Record<string, unknown>
    documents: EditorProps['documents']
    users?: EditorProps['users']
    readOnly?: boolean
    commitInPlace?: boolean
    /** Called when Enter is pressed with no key left to add. */
    ondone?: () => void
    oninvalid?: EditorProps['oninvalid']
    loadReferenceTarget?: EditorProps['loadReferenceTarget']
    onchange: (entries: Record<string, unknown>) => void
  }

  let {
    entries,
    documents,
    users = [],
    readOnly = false,
    commitInPlace = false,
    ondone,
    oninvalid,
    loadReferenceTarget,
    onchange,
  }: Props = $props()

  let newKey = $state('')
  let error = $state('')
  let invalidField = $state<string | null>(null)
  let root = $state<HTMLDivElement | null>(null)
  let newKeyInput = $state<HTMLInputElement | null>(null)
  let pendingFocusKey = $state<string | null>(null)
  // The name an Enter already saved, so the blur that follows the move to the
  // value field does not rename the entry a second time.
  let lastRename: { input: HTMLInputElement; raw: string } | null = null

  $effect.pre(() => {
    void entries
    lastRename = null
  })

  // A row keeps its element when its key is renamed, so focus that has already
  // moved on to the row's value stays where the writer put it.
  let nextRowId = 0
  const rowIds = new Map<string, number>()
  function rowId(key: string): number {
    let id = rowIds.get(key)
    if (id === undefined) {
      id = nextRowId++
      rowIds.set(key, id)
    }
    return id
  }

  $effect(() => {
    const key = pendingFocusKey
    if (key === null || !Object.hasOwn(entries, key)) return
    pendingFocusKey = null
    void tick().then(() => {
      const active = document.activeElement
      // Leave focus alone if the writer has already moved on.
      if (active !== newKeyInput && active !== document.body) return
      const added = [...(root?.children ?? [])].find(
        (child) => (child as HTMLElement).dataset.dictKey === key,
      )
      added
        ?.querySelector<HTMLElement>(
          '.dict-value input, .dict-value select, .dict-value button',
        )
        ?.focus()
    })
  })

  function clearError(): void {
    error = ''
    invalidField = null
  }

  function fail(field: string, input: HTMLElement | null, message: string): void {
    error = message
    invalidField = field
    if (input) oninvalid?.(input, message)
  }

  function updateEntry(key: string, next: unknown): void {
    onchange({ ...entries, [key]: next })
  }

  function removeEntry(key: string): void {
    clearError()
    // The row's own controls leave with it; keep focus inside the editor.
    newKeyInput?.focus()
    const next = { ...entries }
    delete next[key]
    rowIds.delete(key)
    onchange(next)
  }

  function commitKey(key: string, input: HTMLInputElement): boolean {
    if (lastRename?.input === input && lastRename.raw === input.value) {
      return true
    }
    const next = input.value.trim()
    if (next === key) {
      input.value = key
      if (invalidField === `key-${key}`) clearError()
      return true
    }
    const problem = dictKeyProblem(entries, next, key)
    if (problem) {
      fail(`key-${key}`, input, problem)
      return false
    }
    if (invalidField === `key-${key}`) clearError()
    lastRename = { input, raw: input.value }
    const id = rowIds.get(key)
    rowIds.delete(key)
    if (id !== undefined) rowIds.set(next, id)
    onchange(renameDictKey(entries, key, next))
    return true
  }

  function handleKeyKeydown(event: KeyboardEvent, key: string): void {
    const input = event.currentTarget as HTMLInputElement
    if (event.key === 'Escape') {
      // Escape abandons the draft, so the blur that follows renames nothing.
      input.value = key
      if (invalidField === `key-${key}`) clearError()
      return
    }
    if (event.key !== 'Enter' || isImeEnter(event)) return
    event.preventDefault()
    if (!commitKey(key, input)) return
    input
      .closest('.dict-entry')
      ?.querySelector<HTMLElement>(
        '.dict-value input, .dict-value select, .dict-value button',
      )
      ?.focus()
  }

  function addEntry(): void {
    const key = newKey.trim()
    if (key === '') return
    const problem = dictKeyProblem(entries, key)
    if (problem) {
      fail('new-key', null, problem)
      return
    }
    clearError()
    // Clearing the key disables Add, and a disabled button drops focus to the
    // page. Hold focus on the key until the new entry is there to take it.
    newKeyInput?.focus()
    onchange({ ...entries, [key]: { type: 'string', value: '' } })
    newKey = ''
    pendingFocusKey = key
  }

  function handleNewKeyPaste(event: ClipboardEvent): void {
    const pairs = parseDictLines(
      event.clipboardData?.getData('text/plain') ?? '',
    )
    if (pairs.length < 2) return
    event.preventDefault()
    try {
      const next = addDictEntries(entries, pairs)
      clearError()
      onchange(next)
    } catch (cause) {
      fail('new-key', null, cause instanceof Error ? cause.message : String(cause))
    }
  }
</script>

<div
  class="dict-editor"
  class:read-only={readOnly}
  role="group"
  aria-label="Dictionary entries"
  bind:this={root}
>
  {#each Object.entries(entries) as [key, item] (rowId(key))}
    {@const type = propertyEntry(item).type}
    <div
      class="dict-entry"
      class:compound={type === 'list' || type === 'dict'}
      data-dict-key={key}
    >
      <span class="dict-head">
        <input
          type="text"
          class="dict-key"
          value={key}
          readonly={readOnly}
          aria-label={`Key ${key}`}
          aria-invalid={invalidField === `key-${key}` ? 'true' : undefined}
          onblur={(event) => commitKey(key, event.currentTarget)}
          onkeydown={(event) => handleKeyKeydown(event, key)}
        />
        <span class="dict-type">
          <Select
            ariaLabel={`Type of ${key}`}
            value={type}
            options={PROPERTY_TYPE_OPTIONS}
            disabled={readOnly}
            onchange={(value) =>
              updateEntry(key, convertTypedValue(item, value as PropertyType))}
          />
        </span>
      </span>
      <div class="dict-body">
        <div class="dict-value">
          <PropertyValueEditor
            value={item}
            {documents}
            {users}
            {readOnly}
            showType={false}
            {commitInPlace}
            ondone={() => newKeyInput?.focus()}
            {oninvalid}
            {loadReferenceTarget}
            onchange={(next) => updateEntry(key, next)}
          />
        </div>
        {#if !readOnly}
          <button
            type="button"
            class="dict-remove"
            title="Remove entry"
            aria-label={`Remove entry ${key}`}
            onclick={() => removeEntry(key)}
          ><Icon name="close" size={10} /></button>
        {/if}
      </div>
    </div>
  {/each}
  {#if !readOnly}
    <div class="dict-entry dict-draft">
      <input
        type="text"
        class="dict-key"
        bind:this={newKeyInput}
        bind:value={newKey}
        placeholder="New key"
        aria-label="New dictionary key"
        data-editor-start
        aria-invalid={invalidField === 'new-key' ? 'true' : undefined}
        enterkeyhint="next"
        oninput={() => {
          if (invalidField === 'new-key') clearError()
        }}
        onkeydown={(event) => {
          if (event.key !== 'Enter' || isImeEnter(event)) return
          event.preventDefault()
          if (newKey.trim() === '') {
            newKey = ''
            ondone?.()
            return
          }
          addEntry()
        }}
        onpaste={handleNewKeyPaste}
      />
      <button
        type="button"
        class="list-chip-add"
        title="Add entry"
        aria-label="Add entry"
        onclick={addEntry}
        disabled={newKey.trim() === ''}
      ><Icon name="plus" size={12} /></button>
    </div>
  {/if}
  {#if error}<p class="error small" role="alert">{error}</p>{/if}
</div>
