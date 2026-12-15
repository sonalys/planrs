<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SearchPicker, {
    type SearchOption,
  } from '@/lib/components/common/SearchPicker.svelte'
  import ColorField from '@/lib/components/forms/ColorField.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import type {
    CollectionFilterGroup,
    CollectionFilterOperator,
    CollectionFilterRule,
    CollectionMatchMode,
  } from '@/lib/models/types'
  import {
    BUILTIN_COLLECTION_PROPERTIES,
    DELETED_AT_COLLECTION_PROPERTY,
    MAX_COLLECTION_RULES,
    MAX_FILTER_VALUE_BYTES,
    nextDefaultFilterProperty,
    operatorLabel,
    operatorNeedsValue,
    operatorsForPropertyKind,
    utf8ByteLength,
    type CollectionPropertyKind,
    type DiscoveredProperty,
  } from '@/lib/models/workspace/collectionRules'

  interface DraftRule extends CollectionFilterRule {
    _key: number
  }

  type ValueEditorKind =
    | 'boolean'
    | 'enum'
    | 'folder'
    | 'user'
    | 'reference'
    | 'color'
    | 'date'
    | 'integer'
    | 'float'
    | 'url'
    | 'text'

  interface Props {
    filter: CollectionFilterGroup
    canEdit: boolean
    discoveredProperties: readonly DiscoveredProperty[]
    folderOptions?: ReadonlyArray<{ key: string; label: string }>
    userOptions?: ReadonlyArray<{ id: string; username: string }>
    documentOptions?: ReadonlyArray<{ id: string; title: string }>
    heading?: string
    ariaLabel?: string
    showMatchMode?: boolean
    propertyPickerMode?: 'combobox' | 'select'
    includeFolderProperty?: boolean
    includeDeletedAtProperty?: boolean
    schemaTargeted?: boolean
    embedded?: boolean
    maxRules?: number
    onclear?: () => void
    onempty?: () => void
    onchange: (next: CollectionFilterGroup) => void
  }

  let {
    filter,
    canEdit,
    discoveredProperties,
    folderOptions = [],
    userOptions = [],
    documentOptions = [],
    heading = 'Filter rules',
    ariaLabel = 'Collection filter rules',
    showMatchMode = true,
    propertyPickerMode = 'combobox',
    includeFolderProperty = true,
    includeDeletedAtProperty = false,
    schemaTargeted = false,
    embedded = false,
    maxRules = MAX_COLLECTION_RULES,
    onclear,
    onempty,
    onchange,
  }: Props = $props()

  const componentId = $props.id()

  const MATCH_MODE_OPTIONS: SelectOption[] = [
    { value: 'all', label: 'Match all (AND)' },
    { value: 'any', label: 'Match any (OR)' },
  ]

  const BOOLEAN_OPTIONS: SelectOption[] = [
    { value: '', label: 'Choose value…' },
    { value: 'true', label: 'True' },
    { value: 'false', label: 'False' },
  ]

  let panelEl = $state<HTMLElement | null>(null)
  let nextDraftKey = 1
  let localRules = $state<DraftRule[]>([])
  let localMatch = $state<CollectionMatchMode>('all')
  let commitTimer: ReturnType<typeof setTimeout> | null = null
  let pendingPayload: CollectionFilterGroup | null = null
  let pendingCallback: ((next: CollectionFilterGroup) => void) | null = null
  let lastEmittedJson: string | null = null

  const builtinProperties = $derived.by(() => {
    const base = includeFolderProperty
      ? [...BUILTIN_COLLECTION_PROPERTIES]
      : BUILTIN_COLLECTION_PROPERTIES.filter((prop) => prop.key !== 'folder')
    if (includeDeletedAtProperty) {
      base.push(DELETED_AT_COLLECTION_PROPERTY)
    }
    return base
  })

  const schemaProperties = $derived(
    discoveredProperties.filter((prop) => prop.fromSchema),
  )

  const nonSchemaProperties = $derived(
    discoveredProperties.filter((prop) => !prop.fromSchema),
  )

  const unusedSchemaProperties = $derived.by(() => {
    if (!schemaTargeted) return []
    const used = new Set(
      localRules.map((rule) => rule.property.trim().toLowerCase()),
    )
    return schemaProperties.filter((prop) => !used.has(prop.name.toLowerCase()))
  })

  function clampUtf8Bytes(input: string, maxBytes: number): string {
    if (utf8ByteLength(input) <= maxBytes) return input
    let out = ''
    let bytes = 0
    for (const ch of input) {
      const len = utf8ByteLength(ch)
      if (bytes + len > maxBytes) break
      out += ch
      bytes += len
    }
    return out
  }

  function flushPending(): void {
    if (commitTimer) {
      clearTimeout(commitTimer)
      commitTimer = null
    }
    if (pendingPayload && pendingCallback) {
      const payload = pendingPayload
      const callback = pendingCallback
      pendingPayload = null
      pendingCallback = null
      lastEmittedJson = JSON.stringify(payload)
      callback(payload)
    }
  }

  $effect(() => {
    const incomingMatch = filter.match
    const incomingRules = filter.rules
    const incomingJson = JSON.stringify({
      match: incomingMatch,
      rules: incomingRules,
    })
    if (commitTimer) return
    if (lastEmittedJson !== null && incomingJson === lastEmittedJson) {
      return
    }
    lastEmittedJson = incomingJson
    localMatch = incomingMatch
    localRules = incomingRules.map((rule) => ({
      ...rule,
      _key: nextDraftKey++,
    }))
  })

  $effect(() => {
    return () => {
      flushPending()
    }
  })

  function findDiscovered(propertyName: string): DiscoveredProperty | undefined {
    const lower = propertyName.trim().toLowerCase()
    return discoveredProperties.find((p) => p.name.toLowerCase() === lower)
  }

  function propertyKindFor(propertyName: string): CollectionPropertyKind {
    const lower = propertyName.trim().toLowerCase()
    const builtin = builtinProperties.find((p) => p.key === lower)
    if (builtin) return builtin.kind
    return findDiscovered(propertyName)?.kind ?? 'string'
  }

  function enumOptionsFor(propertyName: string): readonly string[] {
    const discovered = findDiscovered(propertyName)
    if (!discovered || discovered.kind !== 'enum') return []
    if (discovered.options && discovered.options.length > 0) {
      return discovered.options
    }
    return discovered.samples
  }

  function samplesFor(propertyName: string): string[] {
    return findDiscovered(propertyName)?.samples ?? []
  }

  function valueEditorKindFor(
    propertyName: string,
    operator: CollectionFilterOperator,
  ): ValueEditorKind {
    const kind = propertyKindFor(propertyName)
    if (kind === 'list' && (operator === 'includes' || operator === 'not_includes')) {
      const itemType = findDiscovered(propertyName)?.itemType
      if (itemType === 'user' && userOptions.length > 0) return 'user'
      if (itemType === 'reference' && documentOptions.length > 0) {
        return 'reference'
      }
      if (itemType === 'date') return 'date'
      if (itemType === 'integer') return 'integer'
      if (itemType === 'float') return 'float'
      if (itemType === 'boolean') return 'boolean'
      if (itemType === 'color') return 'color'
      if (itemType === 'url') return 'url'
      return 'text'
    }
    switch (kind) {
      case 'boolean':
        return 'boolean'
      case 'enum':
        return enumOptionsFor(propertyName).length > 0 ? 'enum' : 'text'
      case 'folder':
        return folderOptions.length > 0 ? 'folder' : 'text'
      case 'user':
        return userOptions.length > 0 ? 'user' : 'text'
      case 'reference':
        return documentOptions.length > 0 ? 'reference' : 'text'
      case 'color':
        return 'color'
      case 'date':
      case 'timestamp':
        return 'date'
      case 'integer':
        return 'integer'
      case 'float':
        return 'float'
      case 'url':
        return 'url'
      default:
        return 'text'
    }
  }

  function enumSelectOptionsFor(
    propertyName: string,
    currentValue: string,
  ): SelectOption[] {
    const options = enumOptionsFor(propertyName)
    const out: SelectOption[] = [
      { value: '', label: 'Choose option…' },
      ...options.map((opt) => ({ value: opt, label: opt })),
    ]
    if (currentValue !== '' && !options.includes(currentValue)) {
      out.push({ value: currentValue, label: currentValue })
    }
    return out
  }

  function canonicalPropertyValue(raw: string): string {
    const trimmed = raw.trim()
    if (trimmed === '') return ''
    const lower = trimmed.toLowerCase()
    const builtin = builtinProperties.find((prop) => prop.key === lower)
    if (builtin) return builtin.key
    const discovered = discoveredProperties.find(
      (prop) => prop.name.toLowerCase() === lower,
    )
    return discovered ? discovered.name : trimmed
  }

  function propertySelectOptionsFor(currentValue: string): SelectOption[] {
    const out: SelectOption[] = []
    const seen = new Set<string>()
    if (schemaProperties.length > 0) {
      for (const prop of schemaProperties) {
        seen.add(prop.name.toLowerCase())
        out.push({
          value: prop.name,
          label: prop.name,
          group: 'Property schema',
        })
      }
    }
    if (nonSchemaProperties.length > 0) {
      const group =
        schemaProperties.length > 0 ? 'Other properties' : 'Folder properties'
      for (const prop of nonSchemaProperties) {
        const lower = prop.name.toLowerCase()
        if (seen.has(lower)) continue
        seen.add(lower)
        out.push({ value: prop.name, label: prop.name, group })
      }
    }
    for (const prop of builtinProperties) {
      if (seen.has(prop.key)) continue
      seen.add(prop.key)
      out.push({
        value: prop.key,
        label: prop.label,
        group: 'Document fields',
      })
    }
    const canonical = canonicalPropertyValue(currentValue)
    if (canonical !== '' && !seen.has(canonical.toLowerCase())) {
      out.unshift({ value: canonical, label: canonical })
    }
    return out
  }

  function propertyDisplayLabel(propertyName: string): string {
    const lower = propertyName.trim().toLowerCase()
    const builtin = builtinProperties.find((p) => p.key === lower)
    if (builtin) return builtin.label
    return propertyName
  }

  function formatRuleValueForSummary(rule: CollectionFilterRule): string {
    if (!operatorNeedsValue(rule.operator)) return ''
    const raw = (rule.value ?? '').trim()
    if (raw === '') return ''
    const kind = propertyKindFor(rule.property)
    const editorKind = valueEditorKindFor(rule.property, rule.operator)
    if (kind === 'folder') {
      const match = folderOptions.find((f) => f.key === raw)
      if (match) return match.label
    }
    if (kind === 'boolean' || editorKind === 'boolean') {
      if (raw === 'true') return 'True'
      if (raw === 'false') return 'False'
    }
    if (kind === 'user' || editorKind === 'user') {
      const match = userOptions.find((u) => u.id === raw)
      if (match) return `@${match.username}`
    }
    if (kind === 'reference' || editorKind === 'reference') {
      const match = documentOptions.find((doc) => doc.id === raw)
      if (match) return match.title
    }
    return raw
  }

  function emitFilter(
    match: CollectionMatchMode,
    rules: DraftRule[],
    debounced = false,
  ): void {
    const sanitizedRules: CollectionFilterRule[] = rules
      .filter((r) => r.property.trim() !== '')
      .map((r) => ({
        property: r.property.trim(),
        operator: r.operator,
        ...(operatorNeedsValue(r.operator)
          ? { value: clampUtf8Bytes(r.value ?? '', MAX_FILTER_VALUE_BYTES) }
          : {}),
      }))
    const payload: CollectionFilterGroup = { match, rules: sanitizedRules }
    const callback = onchange
    if (commitTimer) {
      clearTimeout(commitTimer)
      commitTimer = null
    }
    if (debounced) {
      pendingPayload = payload
      pendingCallback = callback
      commitTimer = setTimeout(() => {
        commitTimer = null
        pendingPayload = null
        pendingCallback = null
        lastEmittedJson = JSON.stringify(payload)
        callback(payload)
      }, 220)
    } else {
      pendingPayload = null
      pendingCallback = null
      lastEmittedJson = JSON.stringify(payload)
      callback(payload)
    }
  }

  function updateMatchMode(nextMatch: CollectionMatchMode): void {
    localMatch = nextMatch
    emitFilter(nextMatch, localRules, false)
  }

  function createDraftRule(propertyName: string): DraftRule {
    const kind = propertyKindFor(propertyName)
    const defaultOp = operatorsForPropertyKind(kind)[0] ?? 'equals'
    return {
      _key: nextDraftKey++,
      property: propertyName,
      operator: defaultOp,
      ...(operatorNeedsValue(defaultOp) ? { value: '' } : {}),
    }
  }

  function addRule(propertyName?: string): void {
    if (localRules.length >= maxRules) return
    const targetProperty =
      propertyName ?? nextDefaultFilterProperty(discoveredProperties, localRules)
    const nextRule = createDraftRule(targetProperty)
    localRules = [...localRules, nextRule]
    emitFilter(localMatch, localRules, false)
  }

  async function addSchemaRuleAndFocus(propertyName: string): Promise<void> {
    if (localRules.length >= maxRules) return
    const nextKey = nextDraftKey
    addRule(propertyName)
    await tick()
    const row = panelEl?.querySelector<HTMLElement>(
      `[data-rule-key="${nextKey}"]`,
    )
    const valueControl = row?.querySelector<HTMLElement>(
      '.collection-rule-value select, .collection-rule-value input, .collection-rule-value button',
    )
    valueControl?.focus()
  }

  function removeRule(key: number): void {
    localRules = localRules.filter((rule) => rule._key !== key)
    emitFilter(localMatch, localRules, false)
    if (localRules.length === 0) {
      onempty?.()
    }
  }

  function reconcileRuleValue(
    prevRule: DraftRule,
    nextProperty: string,
    nextOperator: CollectionFilterOperator,
  ): string | undefined {
    if (!operatorNeedsValue(nextOperator)) return undefined
    const prevValue = prevRule.value ?? ''
    if (prevValue === '') return ''
    const prevEditor = valueEditorKindFor(prevRule.property, prevRule.operator)
    const nextEditor = valueEditorKindFor(nextProperty, nextOperator)
    if (prevEditor !== nextEditor) return ''
    if (nextEditor === 'enum') {
      return enumOptionsFor(nextProperty).includes(prevValue) ? prevValue : ''
    }
    if (nextEditor === 'boolean') {
      return prevValue === 'true' || prevValue === 'false' ? prevValue : ''
    }
    if (nextEditor === 'folder') {
      return folderOptions.some((f) => f.key === prevValue) ? prevValue : ''
    }
    if (nextEditor === 'user') {
      return userOptions.some((u) => u.id === prevValue) ? prevValue : ''
    }
    if (nextEditor === 'reference') {
      return documentOptions.some((d) => d.id === prevValue) ? prevValue : ''
    }
    return prevValue
  }

  function updateRuleProperty(
    key: number,
    nextProperty: string,
    debounced: boolean,
  ): void {
    const kind = propertyKindFor(nextProperty)
    const allowedOps = operatorsForPropertyKind(kind)
    localRules = localRules.map((rule) => {
      if (rule._key !== key) return rule
      const operator = allowedOps.includes(rule.operator)
        ? rule.operator
        : allowedOps[0]
      const value = reconcileRuleValue(rule, nextProperty, operator)
      return {
        _key: rule._key,
        property: nextProperty,
        operator,
        ...(value !== undefined ? { value } : {}),
      }
    })
    emitFilter(localMatch, localRules, debounced)
  }

  function updateRuleOperator(
    key: number,
    nextOperator: CollectionFilterOperator,
  ): void {
    localRules = localRules.map((rule) => {
      if (rule._key !== key) return rule
      const value = reconcileRuleValue(rule, rule.property, nextOperator)
      return {
        ...rule,
        operator: nextOperator,
        ...(value !== undefined ? { value } : { value: undefined }),
      }
    })
    emitFilter(localMatch, localRules, false)
  }

  function updateRuleValue(
    key: number,
    rawValue: string,
    debounced: boolean,
  ): void {
    const nextValue = clampUtf8Bytes(rawValue, MAX_FILTER_VALUE_BYTES)
    localRules = localRules.map((rule) =>
      rule._key === key ? { ...rule, value: nextValue } : rule,
    )
    emitFilter(localMatch, localRules, debounced)
  }

  const folderSelectOptions = $derived<SelectOption[]>([
    { value: '', label: 'Choose folder…' },
    ...folderOptions.map((opt) => ({ value: opt.key, label: opt.label })),
  ])

  const userSelectOptions = $derived<SelectOption[]>([
    { value: '', label: 'Choose member…' },
    ...userOptions.map((user) => ({ value: user.id, label: `@${user.username}` })),
  ])

  const documentPickerOptions = $derived<SearchOption[]>(
    documentOptions.map((doc) => ({ id: doc.id, title: doc.title })),
  )
</script>

<section
  bind:this={panelEl}
  class="collection-rules-panel"
  class:embedded
  aria-label={ariaLabel}
>
  {#if canEdit}
    <div class="collection-rules-header">
      <div class="collection-rules-heading">
        {#if embedded && schemaTargeted}
          <span class="collection-schema-badge">Property schema</span>
          {#if unusedSchemaProperties.length > 0 && localRules.length < maxRules}
            <div
              class="collection-schema-quick-add"
              role="group"
              aria-label="Quick add schema property filter"
            >
              {#each unusedSchemaProperties as prop (prop.name)}
                <button
                  type="button"
                  class="collection-schema-pill"
                  onclick={() => void addSchemaRuleAndFocus(prop.name)}
                >
                  + {prop.name}
                </button>
              {/each}
            </div>
          {/if}
        {:else}
          <Icon name={showMatchMode ? 'collection' : 'filter'} size={14} />
          <span>{heading}</span>
          {#if showMatchMode}
            <div class="collection-match-select">
              <Select
                ariaLabel="Match mode"
                value={localMatch}
                options={MATCH_MODE_OPTIONS}
                onchange={(next) =>
                  updateMatchMode(next === 'any' ? 'any' : 'all')}
              />
            </div>
          {/if}
        {/if}
      </div>
      <div class="collection-rules-actions">
        {#if !embedded && onclear && localRules.length > 0}
          <button
            type="button"
            class="collection-clear-rules"
            onclick={() => {
              localRules = []
              onclear()
            }}
          >
            Clear
          </button>
        {/if}
        <button
          type="button"
          class="collection-add-rule"
          onclick={() => addRule()}
          disabled={localRules.length >= maxRules}
        >
          + Add rule
        </button>
      </div>
    </div>

    {#if propertyPickerMode === 'combobox'}
      <datalist id={`${componentId}-props`}>
        {#each builtinProperties as prop (prop.key)}
          <option value={prop.key}>{prop.label}</option>
        {/each}
        {#each discoveredProperties as prop (prop.name)}
          <option value={prop.name}>{prop.name}</option>
        {/each}
      </datalist>
    {/if}

    {#if localRules.length > 0}
      <div class="collection-rules-list" role="list">
        {#each localRules as rule, index (rule._key)}
          {@const kind = propertyKindFor(rule.property)}
          {@const editorKind = valueEditorKindFor(rule.property, rule.operator)}
          {@const allowedOps = operatorsForPropertyKind(kind)}
          {@const operatorOptions = allowedOps.map((op) => ({
            value: op,
            label: operatorLabel(op),
          }))}
          {@const needsValue = operatorNeedsValue(rule.operator)}
          {@const samples = samplesFor(rule.property)}
          {@const sampleListId = `${componentId}-samples-${rule._key}`}
          <div
            class="collection-rule-row"
            role="listitem"
            data-rule-key={rule._key}
          >
            <span class="collection-rule-conjunction" aria-hidden="true">
              {index === 0
                ? 'Where'
                : !showMatchMode || localMatch === 'all'
                  ? 'AND'
                  : 'OR'}
            </span>
            {#if propertyPickerMode === 'select'}
              <div class="collection-rule-select-wrap collection-rule-property">
                <Select
                  ariaLabel={`Rule ${index + 1} property`}
                  value={canonicalPropertyValue(rule.property)}
                  options={propertySelectOptionsFor(rule.property)}
                  onchange={(next) =>
                    updateRuleProperty(rule._key, next, false)}
                />
              </div>
            {:else}
              <input
                type="text"
                class="collection-rule-input collection-rule-property"
                list={`${componentId}-props`}
                maxlength={128}
                aria-label={`Rule ${index + 1} property`}
                placeholder="Property name"
                autocomplete="off"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                value={rule.property}
                oninput={(event) =>
                  updateRuleProperty(rule._key, event.currentTarget.value, true)}
              />
            {/if}
            <div class="collection-rule-select-wrap collection-rule-operator">
              <Select
                ariaLabel={`Rule ${index + 1} operator`}
                value={rule.operator}
                options={operatorOptions}
                onchange={(next) =>
                  updateRuleOperator(
                    rule._key,
                    next as CollectionFilterOperator,
                  )}
              />
            </div>
            {#if needsValue}
              {#if editorKind === 'boolean'}
                <div class="collection-rule-select-wrap collection-rule-value">
                  <Select
                    ariaLabel={`Rule ${index + 1} value`}
                    value={rule.value === 'true' || rule.value === 'false'
                      ? rule.value
                      : ''}
                    options={BOOLEAN_OPTIONS}
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                </div>
              {:else if editorKind === 'enum'}
                <div class="collection-rule-select-wrap collection-rule-value">
                  <Select
                    ariaLabel={`Rule ${index + 1} value`}
                    value={rule.value ?? ''}
                    options={enumSelectOptionsFor(
                      rule.property,
                      rule.value ?? '',
                    )}
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                </div>
              {:else if editorKind === 'folder'}
                <div class="collection-rule-select-wrap collection-rule-value">
                  <Select
                    ariaLabel={`Rule ${index + 1} value`}
                    value={rule.value ?? ''}
                    options={folderSelectOptions}
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                </div>
              {:else if editorKind === 'user'}
                <div class="collection-rule-select-wrap collection-rule-value">
                  <Select
                    ariaLabel={`Rule ${index + 1} value`}
                    value={rule.value ?? ''}
                    options={userSelectOptions}
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                </div>
              {:else if editorKind === 'reference'}
                <div class="collection-rule-picker-wrap collection-rule-value">
                  <SearchPicker
                    value={rule.value && rule.value !== '' ? rule.value : null}
                    options={documentPickerOptions}
                    placeholder="Choose page…"
                    searchPlaceholder="Search pages…"
                    ariaLabel={`Rule ${index + 1} value`}
                    emptyLabel="No matching pages."
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                </div>
              {:else if editorKind === 'color'}
                <div class="collection-rule-color-wrap collection-rule-value">
                  <ColorField
                    value={rule.value ?? ''}
                    ariaLabel={`Rule ${index + 1} color`}
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                  <input
                    type="text"
                    class="collection-rule-input collection-rule-color-hex"
                    maxlength={32}
                    aria-label={`Rule ${index + 1} value`}
                    placeholder="#rrggbb"
                    autocomplete="off"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck="false"
                    value={rule.value ?? ''}
                    oninput={(event) =>
                      updateRuleValue(
                        rule._key,
                        event.currentTarget.value,
                        true,
                      )}
                  />
                </div>
              {:else if editorKind === 'date'}
                <input
                  type="date"
                  class="collection-rule-input collection-rule-value"
                  aria-label={`Rule ${index + 1} value`}
                  value={(rule.value ?? '').slice(0, 10)}
                  onchange={(event) =>
                    updateRuleValue(rule._key, event.currentTarget.value, false)}
                />
              {:else if editorKind === 'integer' || editorKind === 'float'}
                <input
                  type="number"
                  step={editorKind === 'integer' ? '1' : 'any'}
                  inputmode={editorKind === 'integer' ? 'numeric' : 'decimal'}
                  class="collection-rule-input collection-rule-value"
                  aria-label={`Rule ${index + 1} value`}
                  placeholder="Value"
                  value={rule.value ?? ''}
                  oninput={(event) =>
                    updateRuleValue(rule._key, event.currentTarget.value, true)}
                />
              {:else}
                <input
                  type="text"
                  inputmode={editorKind === 'url' ? 'url' : undefined}
                  class="collection-rule-input collection-rule-value"
                  list={samples.length > 0 ? sampleListId : undefined}
                  maxlength={MAX_FILTER_VALUE_BYTES}
                  aria-label={`Rule ${index + 1} value`}
                  placeholder={editorKind === 'url'
                    ? 'https://…'
                    : kind === 'coordinates'
                      ? 'lat, lng'
                      : 'Value'}
                  autocomplete="off"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                  value={rule.value ?? ''}
                  oninput={(event) =>
                    updateRuleValue(rule._key, event.currentTarget.value, true)}
                />
                {#if samples.length > 0}
                  <datalist id={sampleListId}>
                    {#each samples as sample (sample)}
                      <option value={sample}></option>
                    {/each}
                  </datalist>
                {/if}
              {/if}
            {/if}
            <button
              type="button"
              class="icon-button borderless collection-rule-remove"
              title="Remove rule"
              aria-label={`Remove rule ${index + 1}`}
              onclick={() => removeRule(rule._key)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        {/each}
      </div>
    {/if}
  {:else}
    <div class="collection-rules-readonly">
      <Icon name="collection" size={14} />
      {#if filter.rules.length === 0}
        <span class="muted">No filter rules configured yet.</span>
      {:else}
        <span class="collection-rules-summary-prefix">
          {filter.match === 'all' ? 'Matches all:' : 'Matches any:'}
        </span>
        <ul class="collection-rules-summary-list">
          {#each filter.rules as rule, index (`${index}`)}
            {@const summaryVal = formatRuleValueForSummary(rule)}
            <li class="collection-rule-summary">
              <strong>{propertyDisplayLabel(rule.property)}</strong>
              <span>{operatorLabel(rule.operator)}</span>
              {#if summaryVal}
                <span class="collection-rule-summary-val">{summaryVal}</span>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</section>
