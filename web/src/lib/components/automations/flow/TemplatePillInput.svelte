<!--
  @component
  Visual pill-interpolating text input editing `TemplateSegment[]` (DR-0076,
  FR-AUTO-230), which `flowCompile.ts` compiles into canonical
  `<expression v="1"><template>…</template></expression>` XML. Supports typing
  text segments, click-inserting or drag-dropping `DataPill` refs, and removing
  pills via button or Backspace.
-->
<script module lang="ts">
  import type { TemplateSegment } from '@/lib/models/flowGraph'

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
  import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type FlowGraph,
    type TemplateSegment as FlowTemplateSegment,
    type ValueRef,
    valueRefLabel,
  } from '@/lib/models/flowGraph'

  interface Props {
    segments: readonly FlowTemplateSegment[]
    values: ExpressionValues
    graph: FlowGraph
    id?: string
    ariaLabel: string
    placeholder?: string
    disabled?: boolean
    onchange: (next: FlowTemplateSegment[]) => void
    onfocusfield?: () => void
    ondropref?: (raw: string) => ValueRef | null
  }

  let {
    segments,
    values,
    graph,
    id,
    ariaLabel,
    placeholder = 'Type text or click/drop a Data Pill…',
    disabled = false,
    onchange,
    onfocusfield,
    ondropref,
  }: Props = $props()

  let dragOver = $state(false)
  let activeTextIndex = $state<number | null>(null)

  const normalized = $derived(normalizeTemplateSegments(segments))

  function emit(next: FlowTemplateSegment[]): void {
    onchange(normalizeTemplateSegments(next))
  }

  /** Imperative insert helper called when a Data Pill is clicked while this template field is focused. */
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

  function handleDragOver(event: DragEvent): void {
    if (disabled || !ondropref) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    dragOver = true
  }

  function handleDrop(event: DragEvent): void {
    dragOver = false
    if (disabled || !ondropref) return
    const raw =
      event.dataTransfer?.getData('application/x-planrs-pill') ||
      event.dataTransfer?.getData('text/plain') ||
      ''
    const ref = ondropref(raw)
    if (!ref) return
    event.preventDefault()
    insertRef(ref)
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="flow-template-input flow-drop-target"
  class:drag-over={dragOver}
  ondragover={handleDragOver}
  ondragleave={() => (dragOver = false)}
  ondrop={handleDrop}
>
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
          onfocusfield?.()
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
