<script lang="ts">
  import ColorField from '@/lib/components/forms/ColorField.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import { accentTokensForHue } from '@/lib/models/theme/compiler'
  import {
    parseHueOptionValue,
    type ThemeOption,
    type ThemeOptionValues,
    type ThemeScheme,
    validateThemeColor,
  } from '@/lib/models/theme/schema'

  interface Props {
    options: readonly ThemeOption[]
    values: ThemeOptionValues
    scheme?: ThemeScheme
    disabled?: boolean
    onchange: (key: string, value: string | boolean) => void
    onpreview?: (key: string, value: string | boolean) => void
    oncancelpreview?: () => void
    onreset?: () => void
  }

  let {
    options,
    values,
    scheme = 'light',
    disabled = false,
    onchange,
    onpreview,
    oncancelpreview,
    onreset,
  }: Props = $props()

  const uid = $props.id()
  const switchAttr: Record<string, string> = { switch: '' }

  // Local slider drag state so scrubbing the hue bar previews smoothly without
  // firing a server PATCH on every pixel move.
  let hueDrafts = $state<Record<string, number>>({})

  const PRESET_HUE_DEGREES: Readonly<Record<string, number>> = {
    blue: 211,
    indigo: 243,
    violet: 263,
    rose: 347,
    amber: 32,
    emerald: 160,
    teal: 175,
    slate: 215,
  }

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

  function activeHueAngle(opt: ThemeOption): number {
    if (hueDrafts[opt.key] !== undefined) return hueDrafts[opt.key]
    const raw = currentString(opt)
    const parsed = parseHueOptionValue(raw)
    if (parsed !== null) return parsed
    return PRESET_HUE_DEGREES[raw] ?? 211
  }

  function isCustomHueActive(opt: ThemeOption): boolean {
    if (hueDrafts[opt.key] !== undefined) return true
    return parseHueOptionValue(currentString(opt)) !== null
  }

  function huePreviewHex(opt: ThemeOption): string {
    return accentTokensForHue(activeHueAngle(opt), scheme)['--accent'] ?? '#1a6fc7'
  }

  function clearHueDraft(key: string): void {
    if (!(key in hueDrafts)) return
    const nextDrafts = { ...hueDrafts }
    delete nextDrafts[key]
    hueDrafts = nextDrafts
  }

  function handleHueInput(opt: ThemeOption, event: Event): void {
    const deg = Math.max(
      0,
      Math.min(360, Math.round(Number((event.currentTarget as HTMLInputElement).value))),
    )
    hueDrafts = { ...hueDrafts, [opt.key]: deg }
    onpreview?.(opt.key, `hue:${deg}`)
  }

  function handleHueCommit(opt: ThemeOption, event: Event): void {
    const deg = Math.max(
      0,
      Math.min(360, Math.round(Number((event.currentTarget as HTMLInputElement).value))),
    )
    clearHueDraft(opt.key)
    onchange(opt.key, `hue:${deg}`)
  }

  function handleHueRelease(opt: ThemeOption): void {
    // If the user dragged the slider away and returned to its initial angle,
    // native <input type="range"> skips `change`; cancel the transient preview
    // so the swatch and live tokens don't stay stuck in a silent override.
    if (!(opt.key in hueDrafts)) return
    const draftDeg = hueDrafts[opt.key]
    clearHueDraft(opt.key)
    const persistedDeg = activeHueAngle(opt)
    if (draftDeg === persistedDeg) {
      oncancelpreview?.()
    } else {
      onchange(opt.key, `hue:${draftDeg}`)
    }
  }

  function selectHuePreset(opt: ThemeOption, value: string): void {
    clearHueDraft(opt.key)
    onchange(opt.key, value)
  }
</script>

{#if options.length > 0}
  <div class="theme-options-form">
    {#each options as opt (opt.key)}
      {@const labelId = `${uid}-opt-${opt.key}-label`}
      {@const helpId = `${uid}-opt-${opt.key}-help`}
      <div class="theme-option-row" class:theme-option-row-hue={opt.kind === 'hue'}>
        <div class="theme-option-meta">
          <span id={labelId} class="theme-option-label">{opt.label}</span>
          {#if opt.help}
            <p id={helpId} class="muted small theme-option-help">{opt.help}</p>
          {/if}
        </div>
        <div class="theme-option-control">
          {#if opt.kind === 'hue'}
            {@const customHue = isCustomHueActive(opt)}
            {@const deg = activeHueAngle(opt)}
            <div class="theme-hue-control">
              {#if opt.choices && opt.choices.length > 0}
                <div
                  class="theme-swatch-group"
                  role="group"
                  aria-labelledby={labelId}
                >
                  {#each opt.choices as choice (choice.value)}
                    {@const selected =
                      !customHue && currentString(opt) === choice.value}
                    {@const swatchBg = safeSwatch(choice.swatch)}
                    <button
                      type="button"
                      aria-pressed={selected}
                      class="theme-swatch-pill"
                      class:selected
                      {disabled}
                      onclick={() => selectHuePreset(opt, choice.value)}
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
              {/if}
              <div class="theme-hue-slider-row">
                <span
                  class="theme-swatch-dot theme-hue-dot"
                  style:background={huePreviewHex(opt)}
                  aria-hidden="true"
                ></span>
                <input
                  type="range"
                  class="theme-hue-range"
                  min="0"
                  max="360"
                  step="1"
                  value={deg}
                  aria-label={`${opt.label} hue`}
                  aria-valuetext={`${deg} degrees`}
                  {disabled}
                  oninput={(event) => handleHueInput(opt, event)}
                  onchange={(event) => handleHueCommit(opt, event)}
                  onpointerup={() => handleHueRelease(opt)}
                  onblur={() => handleHueRelease(opt)}
                />
                <span class="theme-hue-readout small muted">
                  {deg}°
                </span>
              </div>
            </div>
          {:else if opt.kind === 'choice' && opt.choices && opt.choices.length > 0}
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
