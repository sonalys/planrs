<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'

  export interface SelectOption {
    value: string
    label: string
    disabled?: boolean
  }

  interface Props {
    value: string
    options: SelectOption[]
    ariaLabel: string
    /** For a `<label for>` that shows the control's name. */
    id?: string
    disabled?: boolean
    variant?: 'default' | 'inline'
    onchange: (value: string) => void
  }

  let {
    value,
    options,
    ariaLabel,
    id,
    disabled = false,
    variant = 'default',
    onchange,
  }: Props = $props()
</script>

<div class="select-control" class:disabled class:inline={variant === 'inline'}>
  <select
    {id}
    {value}
    {disabled}
    aria-label={ariaLabel}
    onchange={(event) => onchange(event.currentTarget.value)}
  >
    {#each options as option (option.value)}
      <option value={option.value} disabled={option.disabled}>
        {option.label}
      </option>
    {/each}
  </select>
  <Icon name="chevron-down" class="select-chevron" />
</div>

<style>
  .select-control {
    position: relative;
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
  }

  .select-control select {
    width: 100%;
    min-width: 0;
    -webkit-appearance: none;
    -moz-appearance: none;
    appearance: none;
    padding-right: 34px;
    background-image: none;
    text-overflow: ellipsis;
  }

  .select-control select::-ms-expand {
    display: none;
  }

  .select-control.inline select {
    padding-left: 0;
  }

  .select-control.disabled :global(.select-chevron) {
    opacity: 0.5;
  }

  :global(.select-chevron) {
    position: absolute;
    top: 50%;
    right: 12px;
    width: 12px;
    height: 12px;
    color: var(--muted);
    pointer-events: none;
    transform: translateY(-50%);
    transition: transform 150ms ease;
  }

  .select-control select:open + :global(.select-chevron) {
    transform: translateY(-50%) rotate(180deg);
  }
</style>
