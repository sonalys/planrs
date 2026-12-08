<script lang="ts">
  import DictValueEditor from './DictValueEditor.svelte'
  import ListValueEditor from './ListValueEditor.svelte'
  import ReferenceValuePicker from './ReferenceValuePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import ColorField from '@/lib/components/forms/ColorField.svelte'
  import ColorPicker from '@/lib/components/forms/ColorPicker.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    type ReferencePropertyOption,
    type ReferenceTargetDetails,
  } from '@/lib/models/page/referencePicker'
  import {
    linkDisplay,
    type LinkDisplay,
    type LinkValue,
  } from '@/lib/models/page/link'
  import {
    editedLink,
    parsePropertyValue,
    PROPERTY_TYPE_OPTIONS,
    propertyEntry,
    propertyInputValue,
    type PropertyType,
    urlPropertyLink,
  } from '@/lib/models/page/properties'
  import { preserveTextSelection } from '@/lib/collab/textSelection'
  import { isImeEnter } from '@/lib/utils/keyboard'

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
    /**
     * Show the whole colour picker in place of a colour circle that opens it
     * in a popup, for a surface that is already one, such as the table cell
     * editor (FR-PROP-063).
     */
    colorInline?: boolean
    /**
     * Offer the **Show preview** toggle beside a `url` value's field, as the
     * page properties table and the table cell editor do (FR-PROP-067).
     */
    linkDisplayToggle?: boolean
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
    colorInline = false,
    linkDisplayToggle = false,
    loadReferenceTarget,
    onchange,
  }: Props = $props()

  type TextField = HTMLInputElement | HTMLTextAreaElement

  let error = $state('')
  let invalidField = $state<string | null>(null)
  let enterCommit: { input: TextField; raw: string } | null = null

  let entry = $derived(propertyEntry(value))
  // FR-PROP-064: the link a `url` value holds, or null while it is empty.
  let link = $derived(entry.type === 'url' ? urlPropertyLink(value) : null)
  // The display chosen with the toggle before a link is entered.
  let draftDisplay = $state<LinkDisplay | undefined>(undefined)
  let shownDisplay = $derived<LinkDisplay>(
    link ? linkDisplay(link) : (draftDisplay ?? 'compact'),
  )

  function rootText(): string {
    return propertyInputValue(value)
  }

  /** Native date inputs only accept a complete `YYYY-MM-DD` value. */
  function datePickerValue(): string {
    const raw = rootText()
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
      if (isImeEnter(event)) return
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
    if (type === 'date' || type === 'string' || type === 'color') {
      return { type, value: '' }
    }
    // An empty link is `null` (FR-PROP-064), as is an empty number.
    return { type, value: null }
  }

  function emit(type: PropertyType, next: unknown): void {
    onchange({ type, value: next })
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
   * The committed text is asked for only when it is compared: the blur that
   * follows Enter can arrive after the owner has closed this editor, when the
   * value it passed is no longer kept up to date.
   */
  function commitText(
    field: string,
    input: TextField,
    committed: () => string,
    apply: (raw: string) => void,
    viaEnter = false,
  ): boolean {
    const raw = input.value
    // Enter already saved this text; the blur that follows when the field
    // closes must not save it a second time.
    if (enterCommit?.input === input && enterCommit.raw === raw) return true
    if (raw === committed()) {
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

  function commitRoot(input: TextField, viaEnter = false): boolean {
    return commitText(
      'value',
      input,
      rootText,
      (raw) => emit(entry.type, parsedRoot(raw)),
      viaEnter,
    )
  }

  /**
   * The value the top-level field's text saves. A link with the stored `href`
   * keeps its preview; a new `href` keeps only the display, and its preview
   * is asked for once it is saved (FR-PROP-068).
   */
  function parsedRoot(raw: string): unknown {
    const next = parsePropertyValue(entry.type, raw)
    if (entry.type !== 'url') return next
    const saved = editedLink(
      link,
      next as LinkValue | null,
      link ? link.display : draftDisplay,
    )
    if (saved) draftDisplay = undefined
    return saved
  }

  /**
   * FR-PROP-067: switch the stored display between `compact` and `preview`,
   * keeping the `href` and the preview. Before a link is entered the choice
   * waits for it.
   */
  function toggleLinkDisplay(): void {
    const next: LinkDisplay = shownDisplay === 'preview' ? 'compact' : 'preview'
    if (!link) {
      draftDisplay = next
      return
    }
    emit('url', { ...link, display: next })
  }

  function setScalar(raw: string): void {
    try {
      clearError()
      emit(entry.type, parsePropertyValue(entry.type, raw))
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
  }

  /**
   * Check the hex text of a colour picker shown in place. The picker saves a
   * colour by itself and keeps text that is not one, so only the reason is
   * reported here.
   */
  function checkColorText(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLInputElement) || target.type !== 'text') {
      return true
    }
    try {
      parsePropertyValue('color', target.value)
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
      invalidField = 'value'
      oninvalid?.(target, error)
      return false
    }
    clearError()
    return true
  }

  function handleColorKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      clearError()
      return
    }
    if (event.key !== 'Enter' || isImeEnter(event)) return
    if (!(event.target instanceof HTMLInputElement)) return
    if (event.target.type !== 'text') return
    if (checkColorText(event.target) && commitInPlace) ondone?.()
  }

  function setBoolean(next: boolean): void {
    clearError()
    emit('boolean', next)
  }

  $effect.pre(() => {
    void value
    enterCommit = null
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

<div class="property-value-editor">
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
    <ListValueEditor
      items={listValues(entry.value)}
      itemType={entry.itemType}
      {documents}
      {users}
      {readOnly}
      {commitInPlace}
      {ondone}
      {oninvalid}
      {loadReferenceTarget}
      onchange={(items, itemType) =>
        onchange({ type: 'list', item_type: itemType, value: items })}
    />
  {:else if entry.type === 'dict'}
    <DictValueEditor
      entries={dictValues(entry.value)}
      {documents}
      {users}
      {readOnly}
      {commitInPlace}
      {ondone}
      {oninvalid}
      {loadReferenceTarget}
      onchange={(entries) => emit('dict', entries)}
    />
  {:else if entry.type === 'coordinates'}
    <input
      value={rootText()}
      readonly={readOnly}
      placeholder="lat, lng"
      aria-label="Coordinates"
      aria-invalid={invalidField === 'value' ? 'true' : undefined}
      use:preserveTextSelection
      onblur={(event) => commitRoot(event.currentTarget)}
      onkeydown={handleTextKeydown}
    />
  {:else if entry.type === 'color' && colorInline}
    <!-- The picker's own controls take the keys; this only reads them. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="property-color-editor"
      onkeydown={handleColorKeydown}
      onfocusout={(event) => checkColorText(event.target)}
    >
      <ColorPicker
        value={rootText()}
        ariaLabel="Property value"
        disabled={readOnly}
        expanded
        onchange={(next) => {
          clearError()
          emit('color', next)
        }}
      />
    </div>
  {:else if entry.type === 'color'}
    <!-- The popup checks typed colours and gives the reason itself; Enter
         that saves one finishes the edit like Enter in a text value. -->
    <ColorField
      value={rootText()}
      ariaLabel="Property value"
      disabled={readOnly}
      onchange={(next) => {
        clearError()
        emit('color', next)
      }}
      ondone={commitInPlace ? ondone : undefined}
    />
  {:else if entry.type === 'date'}
    <div class="property-date-editor">
      <input
        type="text"
        value={rootText()}
        readonly={readOnly}
        placeholder="YYYY-MM-DD"
        aria-label="Property value"
        aria-invalid={invalidField === 'value' ? 'true' : undefined}
        use:preserveTextSelection
        onblur={(event) => commitRoot(event.currentTarget)}
        onkeydown={handleTextKeydown}
      />
      <label class="property-date-picker" title="Pick a date">
        <input
          type="date"
          value={datePickerValue()}
          readonly={readOnly}
          aria-label="Pick a date"
          onchange={(event) => setScalar(event.currentTarget.value)}
        />
        <span aria-hidden="true">
          <Icon name="calendar" />
        </span>
      </label>
    </div>
  {:else if entry.type === 'url' && linkDisplayToggle}
    <div class="property-link-editor">
      <input
        type="text"
        value={rootText()}
        readonly={readOnly}
        aria-label="Property value"
        aria-invalid={invalidField === 'value' ? 'true' : undefined}
        use:preserveTextSelection
        onblur={(event) => commitRoot(event.currentTarget)}
        onkeydown={handleTextKeydown}
      />
      <!-- FR-PROP-067: a toggle button; its pressed state is the display, so
           the name stays the same either way. -->
      <button
        type="button"
        class="secondary small property-link-toggle"
        aria-pressed={shownDisplay === 'preview'}
        disabled={readOnly}
        onclick={toggleLinkDisplay}
      >
        Show preview
      </button>
    </div>
  {:else if multiline && entry.type === 'string'}
    <textarea
      class="property-multiline"
      rows="1"
      value={rootText()}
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
      value={rootText()}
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
