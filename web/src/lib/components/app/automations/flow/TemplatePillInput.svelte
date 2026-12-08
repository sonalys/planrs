<!--
  @component
  Visual pill-interpolating text input editing `TemplateSegment[]` (DR-0076,
  FR-AUTO-230), which `flowCompile.ts` compiles into canonical
  `<expression v="1"><template>…</template></expression>` XML. Supports typing
  text segments, inserting dynamic value chips via inline selector, and removing
  chips via button or Backspace.
-->
<script module lang="ts">
  import type { TemplateSegment } from '@/lib/models/automations/flowGraph'

  /** Normalizes segments so adjacent text slots merge and a text slot borders every pill. */
  export function normalizeTemplateSegments(segments: readonly TemplateSegment[]): TemplateSegment[] {
    const out: TemplateSegment[] = []
    for (const seg of segments) {
      if (seg.kind === 'text') {
        const last = out[out.length - 1]
        if (last?.kind === 'text') last.text += seg.text
        else out.push({ kind: 'text', text: seg.text })
      } else {
        if (out.length === 0 || out[out.length - 1]?.kind !== 'text') {
          out.push({ kind: 'text', text: '' })
        }
        out.push(seg)
      }
    }
    if (out.length === 0 || out[out.length - 1]?.kind !== 'text') {
      out.push({ kind: 'text', text: '' })
    }
    return out
  }
</script>

<script lang="ts">
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    compactTypeLabel,
    type DataPill,
    type FlowGraph,
    type TemplateSegment as FlowTemplateSegment,
    type ValueRef,
    valueRefLabel,
  } from '@/lib/models/automations/flowGraph'

  interface Props {
    segments: readonly FlowTemplateSegment[]
    values: ExpressionValues
    graph: FlowGraph
    pills?: readonly DataPill[]
    id?: string
    ariaLabel: string
    placeholder?: string
    disabled?: boolean
    onchange: (next: FlowTemplateSegment[]) => void
  }

  let {
    segments,
    values,
    graph,
    pills = [],
    id,
    ariaLabel,
    placeholder = 'Type text or insert a value…',
    disabled = false,
    onchange,
  }: Props = $props()

  let activeTextIndex = $state<number | null>(null)
  let insertChoice = $state('')

  const normalized = $derived(normalizeTemplateSegments(segments))

  function emit(next: FlowTemplateSegment[]): void {
    onchange(normalizeTemplateSegments(next))
  }

  /** Inserts a value reference chip at the active template caret slot. */
  export function insertRef(ref: ValueRef): void {
    if (disabled) return
    const copy = normalized.map((seg) => ({ ...seg }))
    const insertAt =
      activeTextIndex !== null && activeTextIndex >= 0 && activeTextIndex < copy.length
        ? activeTextIndex + 1
        : copy.length
    copy.splice(insertAt, 0, { kind: 'ref', ref }, { kind: 'text', text: '' })
    emit(copy)
  }

  function updateText(index: number, nextText: string): void {
    const copy = normalized.map((seg, i) =>
      i === index ? { kind: 'text' as const, text: nextText } : seg,
    )
    emit(copy)
  }

  function removeSegment(index: number): void {
    if (disabled) return
    emit(normalized.filter((_, i) => i !== index))
  }

  function segmentLabel(seg: FlowTemplateSegment): string {
    if (seg.kind === 'ref') return valueRefLabel(seg.ref, values, graph)
    if (seg.kind === 'expr') return '${expression}'
    return seg.text
  }

  function handleTextKeydown(index: number, event: KeyboardEvent): void {
    if (disabled) return
    const input = event.currentTarget as HTMLInputElement
    if (
      event.key === 'Backspace' &&
      input.selectionStart === 0 &&
      input.selectionEnd === 0 &&
      index > 0
    ) {
      const prev = normalized[index - 1]
      if (prev && prev.kind !== 'text') {
        event.preventDefault()
        removeSegment(index - 1)
      }
    }
  }

  function handleInsertSelect(pillId: string): void {
    const hit = pills.find((p) => p.id === pillId)
    insertChoice = ''
    if (hit) insertRef(hit.ref)
  }
</script>

<div class="flow-template-input">
  {#each normalized as segment, index (index)}
    {#if segment.kind === 'text'}
      <input
        id={index === 0 ? id : undefined}
        type="text"
        class="flow-template-text"
        {disabled}
        value={segment.text}
        placeholder={normalized.length === 1 ? placeholder : ''}
        aria-label={normalized.length === 1
          ? ariaLabel
          : `${ariaLabel} (text ${Math.floor(index / 2) + 1})`}
        onfocus={() => {
          activeTextIndex = index
        }}
        oninput={(event) => updateText(index, event.currentTarget.value)}
        onkeydown={(event) => handleTextKeydown(index, event)}
      />
    {:else}
      {@const chipLabel = segmentLabel(segment)}
      <span class="flow-template-chip">
        <span>{chipLabel}</span>
        {#if !disabled}
          <button
            type="button"
            class="flow-template-chip-remove"
            aria-label={`Remove ${chipLabel}`}
            onclick={() => removeSegment(index)}
          >
            <Icon name="close" size={10} />
          </button>
        {/if}
      </span>
    {/if}
  {/each}
</div>

{#if !disabled && pills.length > 0}
  <Select
    ariaLabel={`Insert value into ${ariaLabel}`}
    value={insertChoice}
    options={[
      { value: '', label: '+ Insert value into template' },
      ...pills.map((pill) => ({
        value: pill.id,
        label: `${pill.label} (${compactTypeLabel(pill.type)})`,
      })),
    ]}
    onchange={(v) => handleInsertSelect(v)}
  />
{/if}
