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
    formatTraceDuration,
    formatTraceOffset,
    type TraceStep,
  } from '@/lib/models/automations/automations'
  import FlowIcon, { type FlowIconName } from './FlowIcon.svelte'

  interface Props {
    step: TraceStep | null
    stepIcon: FlowIconName
    stepKindLabel: string
    nodeMissing?: boolean
  }

  let { step, stepIcon, stepKindLabel, nodeMissing = false }: Props = $props()

  let copiedField = $state<'input' | 'output' | null>(null)
  let copyFailedField = $state<'input' | 'output' | null>(null)
  let copyAnnouncement = $state('')
  let copyTimer: ReturnType<typeof setTimeout> | null = null

  $effect(() => {
    void step?.index
    copiedField = null
    copyFailedField = null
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

  function formatPayload(value: unknown): string {
    if (typeof value === 'string') return JSON.stringify(value)
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }

  const formattedInput = $derived(
    step && step.input !== undefined ? formatPayload(step.input) : null,
  )
  const formattedOutput = $derived(
    step && step.output !== undefined ? formatPayload(step.output) : null,
  )

  function scheduleCopyReset(): void {
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copiedField = null
      copyFailedField = null
      copyTimer = null
    }, 1600)
  }

  async function copyPayload(field: 'input' | 'output', text: string): Promise<void> {
    const clipboard = navigator.clipboard
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      copiedField = null
      copyFailedField = field
      copyAnnouncement = `Copy failed for ${field} JSON`
      scheduleCopyReset()
      return
    }
    try {
      await clipboard.writeText(text)
      copyFailedField = null
      copiedField = field
      copyAnnouncement = `Copied ${field} JSON`
    } catch {
      copiedField = null
      copyFailedField = field
      copyAnnouncement = `Copy failed for ${field} JSON`
    }
    scheduleCopyReset()
  }

  function branchLabel(branch: TraceStep['branch']): string | null {
    if (!branch) return null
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
        <span class="tabular" title="Block execution duration">
          {formatTraceDuration(step.duration_us)}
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

      <div class="trace-io-section">
        <div class="trace-io-head">
          <span class="trace-io-label">Input</span>
          {#if formattedInput !== null}
            <button
              type="button"
              class="trace-copy-btn"
              class:is-failed={copyFailedField === 'input'}
              aria-label={copiedField === 'input'
                ? 'Copied input JSON'
                : copyFailedField === 'input'
                  ? 'Copy failed for input JSON'
                  : 'Copy input JSON'}
              onclick={() => void copyPayload('input', formattedInput)}
            >
              <Icon
                name={copiedField === 'input'
                  ? 'check'
                  : copyFailedField === 'input'
                    ? 'alert-circle'
                    : 'copy'}
                size={11}
              />
              <span>
                {copiedField === 'input'
                  ? 'Copied'
                  : copyFailedField === 'input'
                    ? 'Copy failed'
                    : 'Copy'}
              </span>
            </button>
          {/if}
        </div>
        {#if formattedInput !== null}
          <pre class="trace-json-pre"><code>{formattedInput}</code></pre>
        {:else}
          <p class="trace-detail-empty">No input recorded</p>
        {/if}
      </div>

      <div class="trace-io-section">
        <div class="trace-io-head">
          <span class="trace-io-label">Output</span>
          {#if formattedOutput !== null}
            <button
              type="button"
              class="trace-copy-btn"
              class:is-failed={copyFailedField === 'output'}
              aria-label={copiedField === 'output'
                ? 'Copied output JSON'
                : copyFailedField === 'output'
                  ? 'Copy failed for output JSON'
                  : 'Copy output JSON'}
              onclick={() => void copyPayload('output', formattedOutput)}
            >
              <Icon
                name={copiedField === 'output'
                  ? 'check'
                  : copyFailedField === 'output'
                    ? 'alert-circle'
                    : 'copy'}
                size={11}
              />
              <span>
                {copiedField === 'output'
                  ? 'Copied'
                  : copyFailedField === 'output'
                    ? 'Copy failed'
                    : 'Copy'}
              </span>
            </button>
          {/if}
        </div>
        {#if formattedOutput !== null}
          <pre class="trace-json-pre"><code>{formattedOutput}</code></pre>
        {:else}
          <p class="trace-detail-empty">No output recorded</p>
        {/if}
      </div>
    </div>
  {/if}
</section>
