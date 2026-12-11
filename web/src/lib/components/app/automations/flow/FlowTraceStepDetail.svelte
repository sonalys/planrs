<!--
  @component
  Right-hand Step Detail inspector for the Temporal.io-inspired execution trace
  dock (`DR-0096`, `FR-AUTO-291`): displays the selected block's metadata,
  error banner (when failed), and formatted selectable Input / Output JSON
  payloads with one-click copy.
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type AutomationTrace,
    formatTraceDuration,
    formatTraceOffset,
    type PluginCatalog,
    type TraceStep,
  } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type FlowGraph,
    resolveTraceStepGates,
    type TraceGateValue,
  } from '@/lib/models/automations/flowGraph'
  import FlowIcon, { type FlowIconName } from './FlowIcon.svelte'

  interface Props {
    step: TraceStep | null
    trace?: AutomationTrace | null
    origin?: 'client' | 'server'
    graph?: FlowGraph | null
    values?: ExpressionValues | null
    catalog?: PluginCatalog | null
    stepIcon: FlowIconName
    stepKindLabel: string
    nodeMissing?: boolean
  }

  let {
    step,
    trace = null,
    origin = 'client',
    graph = null,
    values = null,
    catalog = null,
    stepIcon,
    stepKindLabel,
    nodeMissing = false,
  }: Props = $props()

  let copiedKey = $state<string | null>(null)
  let copyFailedKey = $state<string | null>(null)
  let copyAnnouncement = $state('')
  let copyTimer: ReturnType<typeof setTimeout> | null = null

  $effect(() => {
    void step?.index
    copiedKey = null
    copyFailedKey = null
    copyAnnouncement = ''
    if (copyTimer) {
      clearTimeout(copyTimer)
      copyTimer = null
    }
  })

  $effect(() => {
    return () => {
      if (copyTimer) clearTimeout(copyTimer)
    }
  })

  function isStructuredValue(value: unknown): boolean {
    return value !== null && typeof value === 'object'
  }

  function formatGateValue(value: unknown): string {
    if (value === null) return 'null'
    if (value === undefined) return '—'
    if (typeof value === 'string') return JSON.stringify(value)
    if (typeof value === 'boolean' || typeof value === 'number') return String(value)
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }

  function valueKind(value: unknown): 'null' | 'bool' | 'number' | 'string' | 'structured' {
    if (value === null || value === undefined) return 'null'
    if (typeof value === 'boolean') return 'bool'
    if (typeof value === 'number') return 'number'
    if (typeof value === 'string') return 'string'
    return 'structured'
  }

  const gates = $derived(
    step ? resolveTraceStepGates(step, trace, graph, values, catalog) : null,
  )

  function scheduleCopyReset(): void {
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copiedKey = null
      copyFailedKey = null
      copyTimer = null
    }, 1600)
  }

  async function copyGateValue(key: string, label: string, text: string): Promise<void> {
    const clipboard = navigator.clipboard
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      copiedKey = null
      copyFailedKey = key
      copyAnnouncement = `Copy failed for ${label}`
      scheduleCopyReset()
      return
    }
    try {
      await clipboard.writeText(text)
      copyFailedKey = null
      copiedKey = key
      copyAnnouncement = `Copied ${label}`
    } catch {
      copiedKey = null
      copyFailedKey = key
      copyAnnouncement = `Copy failed for ${label}`
    }
    scheduleCopyReset()
  }

  function branchLabel(branch: TraceStep['branch']): string | null {
    if (!branch || branch === 'true' || branch === 'false') return null
    if (branch === 'already_ran') return 'already ran'
    return branch
  }
</script>

<section class="trace-detail-pane" aria-label="Step details">
  {#if !step}
    <div class="trace-empty-state">
      <p class="trace-empty-title">No step selected</p>
      <p class="trace-empty-hint">
        Select a block in the timeline to inspect its input, output, and timing.
      </p>
    </div>
  {:else}
    {@const branch = branchLabel(step.branch)}
    <header class="trace-detail-head">
      <div class="trace-detail-title-row">
        <span class="trace-step-icon" data-step-kind={step.kind}>
          <FlowIcon name={stepIcon} size={13} />
        </span>
        <strong class="trace-detail-title" title={step.label}>{step.label}</strong>
      </div>
      <div class="trace-detail-meta">
        <span>{stepKindLabel}</span>
        <span aria-hidden="true">·</span>
        <span class="tabular" title="Offset from run start">
          {formatTraceOffset(step.started_offset_us)}
        </span>
        <span aria-hidden="true">·</span>
        <span
          class="tabular"
          title={step.duration_us <= 0
            ? origin === 'server'
              ? 'Completed in under 1 µs'
              : 'Completed within one browser timer tick (browsers coarsen performance.now() to 0.1–1 ms for security)'
            : 'Block execution duration'}
        >
          {step.duration_us <= 0 && origin === 'server'
            ? '< 1 µs'
            : formatTraceDuration(step.duration_us)}
        </span>
        {#if branch}
          <span
            class="trace-tag"
            data-variant={step.branch === 'else' ||
            step.branch === 'false' ||
            step.branch === 'already_ran'
              ? 'muted'
              : 'accent'}
          >
            {branch}
          </span>
        {/if}
        {#if step.status === 'error'}
          <span class="trace-tag" data-variant="bad">error</span>
        {:else if step.status === 'skipped' && step.branch !== 'already_ran'}
          <span class="trace-tag" data-variant="muted">skipped</span>
        {/if}
      </div>
      {#if nodeMissing}
        <p class="trace-detail-missing">
          <Icon name="alert-triangle" size={12} />
          <span>This block is no longer on the current canvas.</span>
        </p>
      {/if}
    </header>

    <div class="trace-detail-scroll">
      {#if step.error}
        <div class="trace-detail-error">
          <div class="trace-detail-error-head">
            <Icon name="alert-circle" size={13} />
            <span>Error</span>
          </div>
          <p class="trace-detail-error-msg">{step.error}</p>
        </div>
      {/if}

      <span class="visually-hidden" role="status" aria-live="polite">
        {copyAnnouncement}
      </span>

      {#snippet gateList(side: 'in' | 'out', list: readonly TraceGateValue[])}
        <ul class="trace-gate-list">
          {#each list as gate (`${side}:${gate.portId}`)}
            {@const key = `${side}:${gate.portId}`}
            {@const structured = gate.hasValue && isStructuredValue(gate.value)}
            {@const formatted = gate.hasValue ? formatGateValue(gate.value) : null}
            <li class="trace-gate-item" class:is-structured={structured}>
              <div class="trace-gate-row">
                <span class="trace-gate-meta">
                  <span
                    class="trace-gate-dot"
                    data-gate-kind={gate.kind}
                    data-gate-type={gate.valueType ?? 'any'}
                    aria-hidden="true"
                  ></span>
                  <span class="trace-gate-name" title={gate.label}>{gate.label}</span>
                  {#if gate.typeLabel}
                    <span class="trace-gate-type">{gate.typeLabel}</span>
                  {/if}
                </span>

                <span class="trace-gate-right">
                  {#if !gate.hasValue}
                    <span class="trace-gate-empty">not evaluated</span>
                  {:else if !structured}
                    <code
                      class="trace-gate-primitive"
                      data-val-kind={valueKind(gate.value)}
                    >{formatted}</code>
                  {/if}
                  {#if formatted !== null}
                    <button
                      type="button"
                      class="trace-copy-btn trace-gate-copy"
                      class:is-failed={copyFailedKey === key}
                      aria-label={copiedKey === key
                        ? `Copied ${gate.label}`
                        : copyFailedKey === key
                          ? `Copy failed for ${gate.label}`
                          : `Copy ${gate.label}`}
                      onclick={() => void copyGateValue(key, gate.label, formatted)}
                    >
                      <Icon
                        name={copiedKey === key
                          ? 'check'
                          : copyFailedKey === key
                            ? 'alert-circle'
                            : 'copy'}
                        size={11}
                      />
                      {#if copiedKey === key}
                        <span>Copied</span>
                      {:else if copyFailedKey === key}
                        <span>Failed</span>
                      {/if}
                    </button>
                  {/if}
                </span>
              </div>
              {#if structured && formatted !== null}
                <pre class="trace-json-pre"><code>{formatted}</code></pre>
              {/if}
            </li>
          {/each}
        </ul>
      {/snippet}

      <div class="trace-io-section">
        <div class="trace-io-head">
          <span class="trace-io-label">Inputs</span>
        </div>
        {#if gates && gates.inputs.length > 0}
          {@render gateList('in', gates.inputs)}
        {:else}
          <p class="trace-detail-empty">No inputs recorded</p>
        {/if}
      </div>

      <div class="trace-io-section">
        <div class="trace-io-head">
          <span class="trace-io-label">Outputs</span>
        </div>
        {#if gates && gates.outputs.length > 0}
          {@render gateList('out', gates.outputs)}
        {:else}
          <p class="trace-detail-empty">No outputs recorded</p>
        {/if}
      </div>
    </div>
  {/if}
</section>
