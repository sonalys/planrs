<script lang="ts">
  import ColorField from '@/lib/components/forms/ColorField.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import {
    type ThemeOption,
    type ThemeOptionValues,
    validateThemeColor,
  } from '@/lib/models/theme/schema'

  interface Props {
    options: readonly ThemeOption[]
    values: ThemeOptionValues
    disabled?: boolean
    onchange: (key: string, value: string | boolean) => void
    onreset?: () => void
  }

  let {
    options,
    values,
    disabled = false,
    onchange,
    onreset,
  }: Props = $props()

  const uid = $props.id()
  const switchAttr: Record<string, string> = { switch: '' }

  const hasCustomValues = $derived(
    options.some(
      (opt) =>
        values[opt.key] !== undefined && values[opt.key] !== opt.default,
    ),
  )

  function currentString(opt: ThemeOption): string {
    const val = values[opt.key]
    return typeof val === 'string' ? val : String(opt.default)
  }

  function currentBool(opt: ThemeOption): boolean {
    const val = values[opt.key]
    return typeof val === 'boolean' ? val : Boolean(opt.default)
  }

  function safeSwatch(raw: string | null | undefined): string | null {
    if (!raw) return null
    return validateThemeColor(raw) === null ? raw : null
  }
</script>

{#if options.length > 0}
  <div class="theme-options-form">
    {#each options as opt (opt.key)}
      {@const labelId = `${uid}-opt-${opt.key}-label`}
      {@const helpId = `${uid}-opt-${opt.key}-help`}
      <div class="theme-option-row">
        <div class="theme-option-meta">
          <span id={labelId} class="theme-option-label">{opt.label}</span>
          {#if opt.help}
            <p id={helpId} class="muted small theme-option-help">{opt.help}</p>
          {/if}
        </div>
        <div class="theme-option-control">
          {#if opt.kind === 'choice' && opt.choices && opt.choices.length > 0}
            {#if opt.choices.some((c) => Boolean(c.swatch))}
              <div
                class="theme-swatch-group"
                role="group"
                aria-labelledby={labelId}
              >
                {#each opt.choices as choice (choice.value)}
                  {@const selected = currentString(opt) === choice.value}
                  {@const swatchBg = safeSwatch(choice.swatch)}
                  <button
                    type="button"
                    aria-pressed={selected}
                    class="theme-swatch-pill"
                    class:selected
                    {disabled}
                    onclick={() => onchange(opt.key, choice.value)}
                  >
                    {#if swatchBg}
                      <span
                        class="theme-swatch-dot"
                        style:background={swatchBg}
                        aria-hidden="true"
                      ></span>
                    {/if}
                    <span>{choice.label}</span>
                  </button>
                {/each}
              </div>
            {:else}
              {@const segOptions: SegmentedOption<string>[] = opt.choices.map(
                (choice) => ({ value: choice.value, label: choice.label }),
              )}
              <SegmentedControl
                value={currentString(opt)}
                options={segOptions}
                ariaLabel={opt.label}
                {disabled}
                onchange={(next) => onchange(opt.key, next)}
              />
            {/if}
          {:else if opt.kind === 'color'}
            <ColorField
              value={currentString(opt)}
              ariaLabel={opt.label}
              allowTransparent={false}
              {disabled}
              onchange={(next) => {
                if (next) onchange(opt.key, next)
              }}
            />
          {:else if opt.kind === 'boolean'}
            <label class="theme-switch-label">
              <input
                type="checkbox"
                class="theme-switch-input"
                {...switchAttr}
                checked={currentBool(opt)}
                aria-labelledby={labelId}
                aria-describedby={opt.help ? helpId : undefined}
                {disabled}
                onchange={(event) =>
                  onchange(opt.key, event.currentTarget.checked)}
              />
              <span class="small muted" aria-hidden="true">
                {currentBool(opt) ? 'On' : 'Off'}
              </span>
            </label>
          {/if}
        </div>
      </div>
    {/each}

    {#if onreset && hasCustomValues}
      <div class="theme-options-footer">
        <button
          type="button"
          class="secondary small"
          {disabled}
          onclick={onreset}
        >
          Reset theme options
        </button>
      </div>
    {/if}
  </div>
{/if}
