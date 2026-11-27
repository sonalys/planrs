<script lang="ts">
  export interface FieldDropdownOption {
    value: string
    label: string
    type?: string
    note?: string
  }

  interface Props {
    value: string
    options: FieldDropdownOption[]
    placeholder?: string
    ariaLabel?: string
    disabled?: boolean
    showType?: boolean
    allowEmpty?: boolean
    onchange: (value: string) => void
  }

  let {
    value,
    options,
    placeholder = 'Choose…',
    ariaLabel = '',
    disabled = false,
    showType = true,
    allowEmpty = true,
    onchange,
  }: Props = $props()

  let selected = $derived(
    options.find((option) => option.value === value) ?? null,
  )
</script>

<div class="field-dropdown" class:disabled>
  <div class="field-dropdown-trigger">
    {#if selected}
      <span class="field-dropdown-label">{selected.label}</span>
      {#if selected.note}
        <span class="field-dropdown-note">{selected.note}</span>
      {/if}
      {#if showType && selected.type}
        <span class="field-dropdown-type">{selected.type}</span>
      {/if}
    {:else}
      <span class="field-dropdown-placeholder">{placeholder}</span>
    {/if}
    <svg
      class="field-dropdown-chevron"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  </div>
  <select
    class="field-dropdown-native"
    {value}
    {disabled}
    aria-label={ariaLabel || placeholder}
    onchange={(event) => onchange(event.currentTarget.value)}
  >
    {#if allowEmpty}
      <option value="">{placeholder}</option>
    {/if}
    {#each options as option (option.value)}
      <option value={option.value}>
        {option.label}{showType && option.type
          ? ` · ${option.type}`
          : ''}{option.note ? ` (${option.note})` : ''}
      </option>
    {/each}
  </select>
</div>

<style>
  .field-dropdown {
    position: relative;
    width: 100%;
    min-width: 0;
    letter-spacing: normal;
    text-transform: none;
  }

  .field-dropdown-trigger {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-height: 30px;
    padding: 5px 28px 5px 8px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--bg);
    color: var(--text);
    font-size: 13px;
    line-height: 1.3;
    text-align: left;
  }

  .field-dropdown:focus-within .field-dropdown-trigger {
    border-color: var(--accent);
  }

  .field-dropdown.disabled .field-dropdown-trigger {
    opacity: 0.6;
  }

  .field-dropdown-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .field-dropdown-note {
    overflow: hidden;
    color: var(--muted);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .field-dropdown-type {
    margin-left: auto;
    color: var(--muted);
    font-size: 10px;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    white-space: nowrap;
  }

  .field-dropdown-placeholder {
    overflow: hidden;
    color: var(--muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .field-dropdown-chevron {
    position: absolute;
    top: 50%;
    right: 8px;
    color: var(--muted);
    pointer-events: none;
    transform: translateY(-50%);
    transition: transform 150ms ease;
  }

  .field-dropdown:has(select:open) .field-dropdown-chevron {
    transform: translateY(-50%) rotate(180deg);
  }

  .field-dropdown-native {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    min-width: 0;
    padding: 0;
    border: 0;
    background: var(--bg);
    color: var(--text);
    font: inherit;
    opacity: 0;
    cursor: pointer;
    color-scheme: dark;
  }

  .field-dropdown-native option {
    background: var(--page);
    color: var(--text);
  }
</style>
