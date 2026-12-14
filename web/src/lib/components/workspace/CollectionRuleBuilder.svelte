<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import type {
    CollectionFilterGroup,
    CollectionFilterOperator,
    CollectionFilterRule,
    CollectionMatchMode,
  } from '@/lib/models/types'
  import {
    BUILTIN_COLLECTION_PROPERTIES,
    MAX_COLLECTION_RULES,
    MAX_FILTER_VALUE_BYTES,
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

  interface Props {
    filter: CollectionFilterGroup
    canEdit: boolean
    discoveredProperties: readonly DiscoveredProperty[]
    folderOptions?: ReadonlyArray<{ key: string; label: string }>
    userOptions?: ReadonlyArray<{ id: string; username: string }>
    heading?: string
    ariaLabel?: string
    showMatchMode?: boolean
    maxRules?: number
    onclear?: () => void
    onchange: (next: CollectionFilterGroup) => void
  }

  let {
    filter,
    canEdit,
    discoveredProperties,
    folderOptions = [],
    userOptions = [],
    heading = 'Filter rules',
    ariaLabel = 'Collection filter rules',
    showMatchMode = true,
    maxRules = MAX_COLLECTION_RULES,
    onclear,
    onchange,
  }: Props = $props()

  const componentId = $props.id()

  const MATCH_MODE_OPTIONS: SelectOption[] = [
    { value: 'all', label: 'Match all (AND)' },
    { value: 'any', label: 'Match any (OR)' },
  ]

  const BOOLEAN_OPTIONS: SelectOption[] = [
    { value: 'true', label: 'True' },
    { value: 'false', label: 'False' },
  ]

  let nextDraftKey = 1
  let localRules = $state<DraftRule[]>([])
  let localMatch = $state<CollectionMatchMode>('all')
  let commitTimer: ReturnType<typeof setTimeout> | null = null
  let pendingPayload: CollectionFilterGroup | null = null
  let pendingCallback: ((next: CollectionFilterGroup) => void) | null = null
  let lastEmittedJson: string | null = null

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

  function propertyKindFor(propertyName: string): CollectionPropertyKind {
    const lower = propertyName.trim().toLowerCase()
    const builtin = BUILTIN_COLLECTION_PROPERTIES.find((p) => p.key === lower)
    if (builtin) return builtin.kind
    const discovered = discoveredProperties.find(
      (p) => p.name.toLowerCase() === lower,
    )
    return discovered?.kind ?? 'string'
  }

  function samplesFor(propertyName: string): string[] {
    const lower = propertyName.trim().toLowerCase()
    const discovered = discoveredProperties.find(
      (p) => p.name.toLowerCase() === lower,
    )
    return discovered?.samples ?? []
  }

  function propertyDisplayLabel(propertyName: string): string {
    const lower = propertyName.trim().toLowerCase()
    const builtin = BUILTIN_COLLECTION_PROPERTIES.find((p) => p.key === lower)
    if (builtin) return builtin.label
    return propertyName
  }

  function formatRuleValueForSummary(rule: CollectionFilterRule): string {
    if (!operatorNeedsValue(rule.operator)) return ''
    const raw = (rule.value ?? '').trim()
    if (rule.property.trim().toLowerCase() === 'folder') {
      const match = folderOptions.find((f) => f.key === raw)
      if (match) return match.label
    }
    if (propertyKindFor(rule.property) === 'user') {
      const match = userOptions.find((u) => u.id === raw)
      if (match) return `@${match.username}`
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

  function addRule(): void {
    if (localRules.length >= maxRules) return
    const firstProp = discoveredProperties[0]
    const defaultProperty = firstProp ? firstProp.name : 'title'
    const kind = propertyKindFor(defaultProperty)
    const defaultOp = operatorsForPropertyKind(kind)[0] ?? 'equals'
    const nextRule: DraftRule = {
      _key: nextDraftKey++,
      property: defaultProperty,
      operator: defaultOp,
      value: kind === 'boolean' ? 'true' : '',
    }
    localRules = [...localRules, nextRule]
    emitFilter(localMatch, localRules, false)
  }

  function removeRule(key: number): void {
    localRules = localRules.filter((rule) => rule._key !== key)
    emitFilter(localMatch, localRules, false)
  }

  function updateRuleProperty(key: number, nextProperty: string): void {
    const kind = propertyKindFor(nextProperty)
    const allowedOps = operatorsForPropertyKind(kind)
    localRules = localRules.map((rule) => {
      if (rule._key !== key) return rule
      const operator = allowedOps.includes(rule.operator)
        ? rule.operator
        : allowedOps[0]
      let value = rule.value ?? ''
      if (kind === 'boolean' && value !== 'true' && value !== 'false') {
        value = 'true'
      } else if (kind === 'folder' && !folderOptions.some((f) => f.key === value)) {
        value = folderOptions[0]?.key ?? ''
      }
      return { _key: rule._key, property: nextProperty, operator, value }
    })
    emitFilter(localMatch, localRules, true)
  }

  function updateRuleOperator(
    key: number,
    nextOperator: CollectionFilterOperator,
  ): void {
    localRules = localRules.map((rule) =>
      rule._key === key
        ? {
            ...rule,
            operator: nextOperator,
            ...(operatorNeedsValue(nextOperator)
              ? { value: rule.value ?? '' }
              : { value: undefined }),
          }
        : rule,
    )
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
</script>

<section
  class="collection-rules-panel"
  aria-label={ariaLabel}
>
  {#if canEdit}
    <div class="collection-rules-header">
      <div class="collection-rules-heading">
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
      </div>
      <div class="collection-rules-actions">
        {#if onclear && localRules.length > 0}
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
          onclick={addRule}
          disabled={localRules.length >= maxRules}
        >
          + Add rule
        </button>
      </div>
    </div>

    <datalist id={`${componentId}-props`}>
      {#each BUILTIN_COLLECTION_PROPERTIES as prop (prop.key)}
        <option value={prop.key}>{prop.label}</option>
      {/each}
      {#each discoveredProperties as prop (prop.name)}
        <option value={prop.name}>{prop.name}</option>
      {/each}
    </datalist>

    {#if localRules.length > 0}
      <div class="collection-rules-list" role="list">
        {#each localRules as rule, index (rule._key)}
          {@const kind = propertyKindFor(rule.property)}
          {@const allowedOps = operatorsForPropertyKind(kind)}
          {@const operatorOptions = allowedOps.map((op) => ({
            value: op,
            label: operatorLabel(op),
          }))}
          {@const needsValue = operatorNeedsValue(rule.operator)}
          {@const samples = samplesFor(rule.property)}
          {@const sampleListId = `${componentId}-samples-${rule._key}`}
          <div class="collection-rule-row" role="listitem">
            <span class="collection-rule-conjunction" aria-hidden="true">
              {index === 0
                ? 'Where'
                : !showMatchMode || localMatch === 'all'
                  ? 'AND'
                  : 'OR'}
            </span>
            <input
              type="text"
              class="collection-rule-input collection-rule-property"
              list={`${componentId}-props`}
              maxlength={128}
              aria-label={`Rule ${index + 1} property`}
              placeholder="Property name"
              value={rule.property}
              oninput={(event) =>
                updateRuleProperty(rule._key, event.currentTarget.value)}
            />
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
              {#if kind === 'boolean'}
                <div class="collection-rule-select-wrap collection-rule-value">
                  <Select
                    ariaLabel={`Rule ${index + 1} value`}
                    value={rule.value === 'false' ? 'false' : 'true'}
                    options={BOOLEAN_OPTIONS}
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                </div>
              {:else if kind === 'folder' && folderOptions.length > 0}
                <div class="collection-rule-select-wrap collection-rule-value">
                  <Select
                    ariaLabel={`Rule ${index + 1} value`}
                    value={rule.value ?? ''}
                    options={folderSelectOptions}
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                </div>
              {:else if kind === 'user' && userOptions.length > 0}
                <div class="collection-rule-select-wrap collection-rule-value">
                  <Select
                    ariaLabel={`Rule ${index + 1} value`}
                    value={rule.value ?? ''}
                    options={userSelectOptions}
                    onchange={(next) => updateRuleValue(rule._key, next, false)}
                  />
                </div>
              {:else if kind === 'date' || kind === 'timestamp'}
                <input
                  type="date"
                  class="collection-rule-input collection-rule-value"
                  aria-label={`Rule ${index + 1} value`}
                  value={(rule.value ?? '').slice(0, 10)}
                  onchange={(event) =>
                    updateRuleValue(rule._key, event.currentTarget.value, false)}
                />
              {:else if kind === 'integer' || kind === 'float'}
                <input
                  type="number"
                  step={kind === 'integer' ? '1' : 'any'}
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
                  class="collection-rule-input collection-rule-value"
                  list={samples.length > 0 ? sampleListId : undefined}
                  maxlength={MAX_FILTER_VALUE_BYTES}
                  aria-label={`Rule ${index + 1} value`}
                  placeholder="Value"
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
