<script lang="ts">
  import { isColorValue, normalizeColor } from '@/lib/models/properties'
  import { isImeEnter } from '@/lib/utils/keyboard'

  interface Props {
    /** A hex colour, 'transparent', or '' for none. */
    value: string
    ariaLabel: string
    disabled?: boolean
    /** Offer a "transparent" choice. Default true. */
    allowTransparent?: boolean
    /** Preset swatches shown before the custom picker. Default: a small built-in palette. */
    presets?: readonly string[]
    /** Called with a normalised colour (hex, 'transparent') or '' when cleared. */
    onchange: (value: string) => void
  }

  const DEFAULT_PRESETS: readonly string[] = [
    '#1e1e1e',
    '#e03131',
    '#f08c00',
    '#2f9e44',
    '#1971c2',
    '#9c36b5',
    '#ffc9c9',
    '#ffec99',
    '#b2f2bb',
    '#a5d8ff',
  ]

  let {
    value,
    ariaLabel,
    disabled = false,
    allowTransparent = true,
    presets = DEFAULT_PRESETS,
    onchange,
  }: Props = $props()

  let invalid = $state(false)
  /** The hex text Enter saved, so the blur that follows saves nothing. */
  let committedText: string | null = null

  let current = $derived(normalizeColor(value))
  let swatches = $derived([
    ...new Set(
      presets
        .map(normalizeColor)
        .filter((preset) => preset !== 'transparent' && isColorValue(preset)),
    ),
    ...(allowTransparent ? ['transparent'] : []),
  ])
  /** A native colour input only accepts `#rrggbb`. */
  let nativeValue = $derived(
    /^#[0-9a-f]{6}$/.test(current) ? current : '#000000',
  )

  $effect.pre(() => {
    void value
    invalid = false
    committedText = null
  })

  function choose(next: string): void {
    invalid = false
    if (next !== current) onchange(next)
  }

  /** Save the typed text. Text that is not a colour stays, marked invalid. */
  function commitText(input: HTMLInputElement): void {
    const next = normalizeColor(input.value)
    if (next === committedText) return
    if (next === current) {
      invalid = false
      return
    }
    if (next !== '' && !isColorValue(next)) {
      invalid = true
      return
    }
    invalid = false
    committedText = next
    onchange(next)
  }

  function handleTextKeydown(event: KeyboardEvent): void {
    const input = event.currentTarget as HTMLInputElement
    if (event.key === 'Escape') {
      // Escape abandons the draft, so the blur that follows saves nothing.
      input.value = value
      invalid = false
      return
    }
    if (event.key === 'Enter' && !isImeEnter(event)) {
      event.preventDefault()
      commitText(input)
    }
  }
</script>

<div class="color-picker" role="group" aria-label={ariaLabel}>
  <span class="color-picker-swatches">
    {#each swatches as swatch (swatch)}
      <button
        type="button"
        class="color-picker-swatch color-swatch"
        style:--swatch={swatch}
        title={swatch}
        aria-label={`${ariaLabel} ${swatch}`}
        aria-pressed={current === swatch}
        {disabled}
        onclick={() => choose(swatch)}
      ></button>
    {/each}
  </span>
  <input
    type="color"
    class="color-picker-custom"
    value={nativeValue}
    title="Custom colour"
    aria-label={`${ariaLabel} custom`}
    {disabled}
    onchange={(event) => choose(normalizeColor(event.currentTarget.value))}
  />
  <input
    type="text"
    class="color-picker-hex"
    value={value}
    placeholder="#rrggbb"
    spellcheck="false"
    autocomplete="off"
    autocapitalize="off"
    aria-label={`${ariaLabel} hex`}
    aria-invalid={invalid ? 'true' : undefined}
    {disabled}
    oninput={() => (invalid = false)}
    onblur={(event) => commitText(event.currentTarget)}
    onkeydown={handleTextKeydown}
  />
</div>
