<script lang="ts">
  /*
   * Expandable, filterable, sortable Automation API card explorer for a
   * plugin's detail page (FR-PLUGIN-070, FR-PLUGIN-097, FR-AUTO-252):
   * unifies Triggers, Queries, and Actions into scannable collapsible cards
   * with search, kind filtering, sort ordering, expand/collapse all, and
   * pretty-formatted flow-editor `{ field: type }` schemas.
   */
  import Chip, { type ChipTone } from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import type { PluginFunction, PluginTrigger } from '@/lib/api/plugins'
  import type { DslType } from '@/lib/models/automations/automations'
  import { flowTypeLabel } from '@/lib/models/automations/flowTypes'

  interface Props {
    pluginName: string
    triggers: PluginTrigger[]
    functions: PluginFunction[]
    backgroundAllowed: boolean
  }

  let { pluginName, triggers, functions, backgroundAllowed }: Props = $props()

  type ApiKind = 'trigger' | 'query' | 'action'
  type KindFilter = 'all' | ApiKind
  type SortOrder = 'kind' | 'name-asc' | 'name-desc'

  interface SchemaLine {
    indent: number
    prefix?: string
    key?: string
    type?: string
    suffix?: string
    doc?: string
  }

  interface ApiItem {
    id: string
    kind: ApiKind
    name: string
    signature: string
    about: string
    params: Array<{ name: string; type: string; about?: string }>
    inlineReturn: string | null
    schemaHeading: string
    schemaAriaLabel: string
    schemaLines: SchemaLine[]
    searchText: string
    gated: boolean
  }

  const SORT_OPTIONS: SelectOption[] = [
    { value: 'kind', label: 'By type' },
    { value: 'name-asc', label: 'Name (A–Z)' },
    { value: 'name-desc', label: 'Name (Z–A)' },
  ]

  const KIND_ORDER: Record<ApiKind, number> = {
    trigger: 0,
    query: 1,
    action: 2,
  }

  const KIND_LABELS: Record<ApiKind, string> = {
    trigger: 'Trigger',
    query: 'Query',
    action: 'Action',
  }

  const KIND_TONES: Record<ApiKind, ChipTone> = {
    trigger: 'warn',
    query: 'accent',
    action: 'good',
  }

  const KIND_FILTER_LABELS: Record<ApiKind, string> = {
    trigger: 'Triggers',
    query: 'Queries',
    action: 'Actions',
  }

  const uid = $props.id()

  let query = $state('')
  let kindFilter = $state<KindFilter>('all')
  let sortOrder = $state<SortOrder>('kind')
  let expandedIds = $state<Record<string, boolean>>({})

  function appendRecordLines(
    lines: SchemaLine[],
    fields: Record<string, DslType>,
    indent: number,
    docs?: Record<string, string>,
  ): void {
    const entries = Object.entries(fields)
    for (const [index, [name, fieldType]] of entries.entries()) {
      const comma = index < entries.length - 1 ? ',' : ''
      const doc = docs?.[name]?.trim()
      if (doc) {
        for (const docLine of doc.split('\n')) {
          lines.push({ indent, doc: docLine.trim() })
        }
      }
      if (fieldType.type === 'record' && Object.keys(fieldType.fields).length > 0) {
        lines.push({ indent, key: name, suffix: '{' })
        appendRecordLines(lines, fieldType.fields, indent + 1)
        lines.push({ indent, suffix: `}${comma}` })
      } else if (
        fieldType.type === 'list' &&
        fieldType.item?.type === 'record' &&
        Object.keys(fieldType.item.fields).length > 0
      ) {
        lines.push({ indent, key: name, suffix: '[]{' })
        appendRecordLines(lines, fieldType.item.fields, indent + 1)
        lines.push({ indent, suffix: `}${comma}` })
      } else {
        lines.push({
          indent,
          key: name,
          type: flowTypeLabel(fieldType),
          suffix: comma,
        })
      }
    }
  }

  function prettySchemaLines(type: DslType, docs?: Record<string, string>): SchemaLine[] {
    if (type.type === 'record' && Object.keys(type.fields).length > 0) {
      const lines: SchemaLine[] = [{ indent: 0, prefix: '{' }]
      appendRecordLines(lines, type.fields, 1, docs)
      lines.push({ indent: 0, suffix: '}' })
      return lines
    }
    if (
      type.type === 'list' &&
      type.item?.type === 'record' &&
      Object.keys(type.item.fields).length > 0
    ) {
      const lines: SchemaLine[] = [{ indent: 0, prefix: '[]{' }]
      appendRecordLines(lines, type.item.fields, 1, docs)
      lines.push({ indent: 0, suffix: '}' })
      return lines
    }
    return []
  }

  function collectFieldNames(type: DslType): string[] {
    if (type.type === 'record') {
      return Object.entries(type.fields).flatMap(([name, child]) => [
        name,
        ...collectFieldNames(child),
      ])
    }
    if (type.type === 'list' && type.item) {
      return collectFieldNames(type.item)
    }
    return []
  }

  const allItems = $derived.by<ApiItem[]>(() => {
    const items: ApiItem[] = []
    for (const trigger of triggers) {
      const params = (trigger.params ?? []).map((p) => ({
        name: p.name,
        type: flowTypeLabel(p.type),
        about: p.about,
      }))
      const paramSig =
        params.length > 0 ? `(${params.map((p) => `${p.name}: ${p.type}`).join(', ')})` : ''
      const signature = `${pluginName}.${trigger.name}${paramSig}`
      const schemaLines = prettySchemaLines(trigger.payload, trigger.fields)
      const searchParts = [
        trigger.name,
        signature,
        'trigger',
        trigger.about ?? '',
        ...params.flatMap((p) => [p.name, p.type, p.about ?? '']),
        ...collectFieldNames(trigger.payload),
      ]
      items.push({
        id: `trigger:${trigger.name}`,
        kind: 'trigger',
        name: trigger.name,
        signature,
        about: trigger.about ?? '',
        params,
        inlineReturn: null,
        schemaHeading: 'Outputs',
        schemaAriaLabel: `Outputs schema of ${trigger.name}`,
        schemaLines,
        searchText: searchParts.join(' ').toLowerCase(),
        gated: !backgroundAllowed,
      })
    }

    for (const fn of functions) {
      const kind: ApiKind = fn.kind === 'command' ? 'action' : 'query'
      const params = fn.params.map((p) => ({
        name: p.name,
        type: flowTypeLabel(p.type),
        about: p.about,
      }))
      const schemaLines = prettySchemaLines(fn.returns, fn.fields)
      const inlineReturn = schemaLines.length > 0 ? null : flowTypeLabel(fn.returns)
      const paramSig = params.map((p) => `${p.name}: ${p.type}`).join(', ')
      const signature = `${pluginName}.${fn.name}(${paramSig})`
      const searchParts = [
        fn.name,
        signature,
        kind,
        fn.kind,
        fn.about ?? '',
        inlineReturn ?? '',
        ...params.flatMap((p) => [p.name, p.type, p.about ?? '']),
        ...collectFieldNames(fn.returns),
      ]
      items.push({
        id: `${kind}:${fn.name}`,
        kind,
        name: fn.name,
        signature,
        about: fn.about ?? '',
        params,
        inlineReturn,
        schemaHeading: 'Outputs',
        schemaAriaLabel: `Outputs schema of ${fn.name}`,
        schemaLines,
        searchText: searchParts.join(' ').toLowerCase(),
        gated: false,
      })
    }

    return items
  })

  const availableKinds = $derived.by<ApiKind[]>(() => {
    const kinds: ApiKind[] = []
    if (allItems.some((item) => item.kind === 'trigger')) kinds.push('trigger')
    if (allItems.some((item) => item.kind === 'query')) kinds.push('query')
    if (allItems.some((item) => item.kind === 'action')) kinds.push('action')
    return kinds
  })

  function countOfKind(kind: ApiKind): number {
    return allItems.filter((item) => item.kind === kind).length
  }

  const kindFilterOptions = $derived<readonly SegmentedOption<KindFilter>[]>([
    { value: 'all', label: 'All', count: allItems.length },
    ...availableKinds.map((kind) => ({
      value: kind,
      label: KIND_FILTER_LABELS[kind],
      count: countOfKind(kind),
    })),
  ])

  const visibleItems = $derived.by<ApiItem[]>(() => {
    const needle = query.trim().toLowerCase()
    const filtered = allItems.filter((item) => {
      if (kindFilter !== 'all' && item.kind !== kindFilter) return false
      if (needle && !item.searchText.includes(needle)) return false
      return true
    })
    return [...filtered].sort((left, right) => {
      if (sortOrder === 'name-asc') return left.name.localeCompare(right.name)
      if (sortOrder === 'name-desc') return right.name.localeCompare(left.name)
      const kindDiff = KIND_ORDER[left.kind] - KIND_ORDER[right.kind]
      return kindDiff !== 0 ? kindDiff : left.name.localeCompare(right.name)
    })
  })

  const allVisibleExpanded = $derived(
    visibleItems.length > 0 && visibleItems.every((item) => Boolean(expandedIds[item.id])),
  )

  function toggleItem(id: string): void {
    expandedIds = { ...expandedIds, [id]: !expandedIds[id] }
  }

  function toggleAllVisible(): void {
    const nextState = !allVisibleExpanded
    const next = { ...expandedIds }
    for (const item of visibleItems) next[item.id] = nextState
    expandedIds = next
  }

  function resetFilters(): void {
    query = ''
    kindFilter = 'all'
  }
</script>

{#snippet prettySchema(lines: SchemaLine[], label: string)}
  <pre class="schema-block" aria-label={label}><code>{#each lines as line, index (index)}{'  '.repeat(line.indent)}{#if line.doc}<span class="schema-doc">// {line.doc}</span>{:else}{#if line.prefix}<span class="schema-brace">{line.prefix}</span>{/if}{#if line.key}<span class="schema-key">{line.key}</span><span class="schema-brace">: </span>{/if}{#if line.type}<span class="schema-type">{line.type}</span>{/if}{#if line.suffix}<span class="schema-brace">{line.suffix}</span>{/if}{/if}{#if index < lines.length - 1}{'\n'}{/if}{/each}</code></pre>
{/snippet}

{#if allItems.length > 0}
  <section class="card api-explorer-card" aria-labelledby={`${uid}-api-title`}>
    <div class="api-explorer-head">
      <div class="api-explorer-title-group">
        <h5 id={`${uid}-api-title`}>Automation API</h5>
        <Chip size="sm" tabular>
          {#if visibleItems.length !== allItems.length}
            {visibleItems.length} / {allItems.length}
          {:else}
            {allItems.length}
          {/if}
        </Chip>
      </div>
      {#if visibleItems.length > 1}
        <button type="button" class="secondary small nowrap-btn" onclick={toggleAllVisible}>
          {allVisibleExpanded ? 'Collapse all' : 'Expand all'}
        </button>
      {/if}
    </div>

    <search class="api-toolbar" aria-label="Filter and sort automation API">
      <div class="api-search-row">
        <div class="api-search-wrap">
          <Icon name="search" size={14} />
          <label for={`${uid}-api-search`} class="visually-hidden">
            Filter triggers, queries, and actions
          </label>
          <input
            id={`${uid}-api-search`}
            type="search"
            name="api_q"
            placeholder="Filter by name, description, or field"
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            bind:value={query}
          />
        </div>

        <div class="api-sort-control">
          <label for={`${uid}-api-sort`} class="visually-hidden">Sort automation API</label>
          <Select
            id={`${uid}-api-sort`}
            value={sortOrder}
            ariaLabel="Sort automation API"
            options={SORT_OPTIONS}
            onchange={(next) => (sortOrder = next as SortOrder)}
          />
        </div>
      </div>

      {#if availableKinds.length > 1}
        <div class="api-toolbar-controls">
          <SegmentedControl
            value={kindFilter}
            options={kindFilterOptions}
            ariaLabel="Filter API by kind"
            onchange={(next) => (kindFilter = next)}
          />
        </div>
      {/if}
    </search>

    {#if !backgroundAllowed && triggers.length > 0 && (kindFilter === 'all' || kindFilter === 'trigger')}
      <p class="muted small api-gated-note">
        Triggers stay hidden from automations until persistent background activity is enabled in
        Sandbox.
      </p>
    {/if}

    {#if visibleItems.length === 0}
      <div class="api-empty-state">
        <p class="muted small">No automation API items match your filter.</p>
        <button type="button" class="secondary small" onclick={resetFilters}>Reset filters</button>
      </div>
    {:else}
      <ul class="api-card-list" aria-label="Plugin automation API items">
        {#each visibleItems as item (item.id)}
          {@const isOpen = Boolean(expandedIds[item.id])}
          {@const panelId = `${uid}-panel-${item.id}`}
          <li class="api-card" data-kind={item.kind} data-open={isOpen ? 'true' : undefined}>
            <button
              type="button"
              class="api-card-head"
              aria-expanded={isOpen}
              aria-controls={panelId}
              onclick={() => toggleItem(item.id)}
            >
              <span class="api-card-head-main">
                <Icon
                  name={isOpen ? 'chevron-down' : 'chevron-right'}
                  size={15}
                  class="api-card-chevron"
                />
                <span class="api-card-head-copy">
                  <span class="api-card-sig-line">
                    <code class="api-card-sig">{item.signature}</code>
                  </span>
                  {#if item.about}
                    <span class="muted small api-card-summary">{item.about}</span>
                  {/if}
                </span>
              </span>
              <Chip tone={KIND_TONES[item.kind]}>
                {KIND_LABELS[item.kind]}
              </Chip>
            </button>

            <div id={panelId} class="api-card-body" hidden={!isOpen}>
              {#if isOpen}
                {#if item.gated}
                  <p class="muted small api-item-gated">
                    Enable persistent background activity in Sandbox to use this trigger.
                  </p>
                {/if}

                {#if item.params.length > 0}
                  <div class="api-detail-section">
                    <span class="api-section-label">Inputs</span>
                    <ul class="api-param-list">
                      {#each item.params as param (param.name)}
                        <li class="api-param-row">
                          <code class="api-param-sig">
                            <span class="schema-key">{param.name}</span><span class="schema-brace"
                              >:</span
                            >{' '}<span class="schema-type">{param.type}</span>
                          </code>
                          {#if param.about}
                            <span class="muted small">{param.about}</span>
                          {/if}
                        </li>
                      {/each}
                    </ul>
                  </div>
                {/if}

                {#if item.schemaLines.length > 0}
                  <div class="api-detail-section">
                    <span class="api-section-label">{item.schemaHeading}</span>
                    {@render prettySchema(item.schemaLines, item.schemaAriaLabel)}
                  </div>
                {:else if item.inlineReturn}
                  <div class="api-detail-section">
                    <span class="api-section-label">{item.schemaHeading}</span>
                    <code class="api-scalar-return">{item.inlineReturn}</code>
                  </div>
                {/if}
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}

<style>
  .api-explorer-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.95rem 1.1rem;
  }

  .api-explorer-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 0.75rem;
  }

  .api-explorer-title-group {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .api-explorer-title-group h5 {
    margin: 0;
    font-size: 0.9rem;
    line-height: 1.3;
  }

  .nowrap-btn {
    white-space: nowrap;
    flex-shrink: 0;
  }

  .api-toolbar {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .api-search-row {
    display: flex;
    flex-wrap: wrap;
    align-items: stretch;
    gap: 0.5rem;
  }

  .api-search-wrap {
    flex: 1 1 14rem;
    min-inline-size: 0;
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-block-size: 35px;
    padding: 0 0.65rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 6px);
    background: var(--page);
    color: var(--muted);
    transition: border-color 120ms ease;
  }

  .api-search-wrap:hover:not(:focus-within) {
    border-color: var(--border-strong);
  }

  .api-search-wrap:focus-within {
    border-color: var(--accent);
  }

  .api-search-wrap:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .api-search-wrap input[type='search'] {
    flex: 1;
    align-self: stretch;
    min-inline-size: 0;
    block-size: auto;
    border: 0;
    border-radius: 0;
    background: transparent;
    padding: 0;
    color: var(--text);
    font: inherit;
    font-size: var(--text-md, 0.8125rem);
  }

  .api-search-wrap input[type='search']:focus {
    outline: none;
  }

  .api-toolbar-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
  }

  .api-sort-control {
    display: flex;
    align-items: stretch;
    flex-shrink: 0;
  }

  .api-sort-control :global(.select-control) {
    min-inline-size: 8.5rem;
  }

  .api-sort-control :global(.select-control select) {
    block-size: 100%;
    min-block-size: 35px;
    font-size: var(--text-md, 0.8125rem);
    padding: 0.34rem 2rem 0.34rem 0.65rem;
    border-color: var(--border);
    border-radius: var(--radius-md, 6px);
    transition: border-color 120ms ease;
  }

  .api-sort-control :global(.select-control select:hover:not(:disabled):not(:focus)) {
    border-color: var(--border-strong);
  }

  .api-gated-note,
  .api-item-gated {
    margin: 0;
  }

  .api-empty-state {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    padding: 0.75rem 0.85rem;
    border: 1px dashed var(--border);
    border-radius: var(--radius-lg, 8px);
    background: var(--page);
  }

  .api-empty-state p {
    margin: 0;
  }

  .api-card-list {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .api-card {
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 8px);
    background: var(--page);
    transition: border-color 120ms ease;
  }

  .api-card[data-open='true'],
  .api-card:has(.api-card-head:hover) {
    border-color: var(--border-strong);
  }

  .api-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    inline-size: 100%;
    padding: 0.72rem 0.85rem;
    border: 0;
    border-radius: inherit;
    background: transparent;
    color: var(--text);
    text-align: start;
    cursor: pointer;
    font: inherit;
  }

  .api-card-head:hover {
    background: transparent;
    filter: none;
  }

  .api-card-head:hover .api-card-sig {
    color: var(--accent);
  }

  .api-card-head:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .api-card-head-main {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    min-inline-size: 0;
    flex: 1;
  }

  :global(.api-card-chevron) {
    color: var(--muted);
    margin-block-start: 0.2rem;
    flex-shrink: 0;
  }

  .api-card-head-copy {
    display: flex;
    flex-direction: column;
    gap: 0.22rem;
    min-inline-size: 0;
  }

  .api-card-sig-line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.4rem;
  }

  .api-card-sig {
    padding: 0;
    background: transparent;
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .api-card-summary {
    line-height: 1.42;
  }

  .api-card-body {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    padding: 0.75rem 0.85rem 0.85rem 2.25rem;
    border-block-start: 1px solid var(--border);
  }

  .api-card-body[hidden] {
    display: none;
  }

  .api-detail-section {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .api-section-label {
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  .api-param-list {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .api-param-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.35rem 0.65rem;
  }

  .api-param-sig {
    padding: 0.1rem 0.42rem;
    border-radius: var(--radius-sm, 4px);
    border: 1px solid var(--border);
    background: var(--bg);
    font-size: 0.78rem;
  }

  .api-scalar-return {
    align-self: flex-start;
    padding: 0.15rem 0.48rem;
    border-radius: var(--radius-sm, 4px);
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--accent);
    font-size: 0.8rem;
  }

  .schema-block {
    margin: 0;
    padding: 0.55rem 0.75rem;
    border-radius: var(--radius-md, 6px);
    border: 1px solid var(--border);
    background: var(--bg);
    font-family: var(--mono);
    font-size: 0.78rem;
    line-height: 1.5;
    white-space: pre;
    overflow-x: auto;
  }

  .schema-block code {
    padding: 0;
    background: transparent;
    font-size: inherit;
    color: inherit;
    overflow-wrap: normal;
  }

  .schema-brace {
    color: var(--muted);
  }

  .schema-key {
    color: var(--text);
  }

  .schema-type {
    color: var(--accent);
  }

  .schema-doc {
    color: var(--muted);
    opacity: 0.8;
  }

  @media (prefers-reduced-motion: reduce) {
    .api-search-wrap,
    .api-sort-control :global(.select-control select),
    .api-card {
      transition: none;
    }
  }
</style>
