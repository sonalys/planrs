<script lang="ts">
  import {
    VALUE_MODE_LABELS,
    type ValueBlock,
    type ValueMode,
  } from '@/lib/models/automations'

  interface Props {
    value: ValueBlock
    /** Names the value for assistive technology: "Value", "Compared with". */
    label: string
    modes: readonly ValueMode[]
    disabled?: boolean
    onchange: (next: ValueBlock) => void
  }

  let { value, label, modes, disabled = false, onchange }: Props = $props()
  const uid = $props.id()

  function changeMode(mode: ValueMode): void {
    switch (mode) {
      case 'text':
        onchange({ mode, text: value.mode === 'number' ? value.text : '' })
        return
      case 'number':
        onchange({ mode, text: value.mode === 'text' ? value.text : '' })
        return
      case 'boolean':
        onchange({ mode, value: true })
        return
      case 'expression':
        onchange({ mode, expression: '' })
        return
      default:
        onchange({ mode })
    }
  }
</script>

<span class="automation-value">
  <select
    id={`${uid}-mode`}
    aria-label={`${label}: kind`}
    {disabled}
    value={value.mode}
    onchange={(event) => changeMode(event.currentTarget.value as ValueMode)}
  >
    {#each modes as mode (mode)}
      <option value={mode}>{VALUE_MODE_LABELS[mode]}</option>
    {/each}
  </select>
  {#if value.mode === 'text'}
    <input
      aria-label={label}
      {disabled}
      value={value.text}
      oninput={(event) => onchange({ mode: 'text', text: event.currentTarget.value })}
    />
  {:else if value.mode === 'number'}
    <input
      aria-label={label}
      inputmode="decimal"
      pattern="-?\d+(\.\d+)?"
      {disabled}
      value={value.text}
      oninput={(event) => onchange({ mode: 'number', text: event.currentTarget.value })}
    />
  {:else if value.mode === 'boolean'}
    <select
      aria-label={label}
      {disabled}
      value={value.value ? 'true' : 'false'}
      onchange={(event) =>
        onchange({ mode: 'boolean', value: event.currentTarget.value === 'true' })}
    >
      <option value="true">yes</option>
      <option value="false">no</option>
    </select>
  {:else if value.mode === 'expression'}
    <input
      class="automation-code"
      aria-label={`${label} (Rhai)`}
      autocomplete="off"
      autocapitalize="none"
      autocorrect="off"
      spellcheck="false"
      {disabled}
      value={value.expression}
      oninput={(event) =>
        onchange({ mode: 'expression', expression: event.currentTarget.value })}
    />
  {/if}
</span>
