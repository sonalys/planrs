<script lang="ts">
  import { untrack } from 'svelte'
  import {
    formatHexColor,
    hsvToRgb,
    parseHexColor,
    rgbToHsv,
    type Hsv,
  } from '@/lib/models/page/colorSpace'
  import { isColorValue, normalizeColor } from '@/lib/models/page/properties'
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
    /** Mark the hex field invalid for a reason the caller found. */
    invalid?: boolean
    /** The id of the element that explains why the hex field is invalid. */
    describedBy?: string
    /**
     * Pick custom colours in a colour area and hue slider shown in place,
     * instead of the browser's own colour dialog.
     */
    expanded?: boolean
    /**
     * Called with a normalised colour (hex, 'transparent') or '' when cleared,
     * and the control it was chosen with.
     */
    onchange: (value: string, via: ColorChoice) => void
  }

  /**
   * A preset swatch, a custom colour (the native control, or the colour area
   * and hue slider), or the hex text field.
   */
  export type ColorChoice = 'preset' | 'custom' | 'text'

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
    invalid: invalidFromCaller = false,
    describedBy,
    expanded = false,
    onchange,
  }: Props = $props()

  let invalid = $state(false)
  /** The hex text Enter saved, so the blur that follows saves nothing. */
  let committedText: string | null = null

  /** Where the colour area and hue slider stand. */
  let hsv = $state<Hsv>({ h: 0, s: 0, v: 0 })
  /** The colour a drag or a key is passing through, saved when it ends. */
  let draft = $state<string | null>(null)
  let area = $state<HTMLElement | null>(null)
  let thumb = $state<HTMLElement | null>(null)
  let dragging = false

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

  /** Moving through hues keeps the stored colour's alpha, if it has one. */
  let alpha = $derived.by(() => {
    const rgba = parseHexColor(current)
    return rgba && rgba.a > 0 ? rgba.a : 1
  })
  let preview = $derived(draft ?? (isColorValue(current) ? current : ''))

  $effect.pre(() => {
    void value
    invalid = false
    committedText = null
    draft = null
    untrack(syncSpectrum)
  })

  /** Put the colour area and hue slider on the stored colour. */
  function syncSpectrum(): void {
    const rgba = parseHexColor(current)
    if (!rgba) return
    const next = rgbToHsv(rgba)
    // Black has no saturation or hue of its own, and a grey no hue: keep
    // those where they stand rather than jumping to red.
    if (next.v === 0) hsv = { ...hsv, v: 0 }
    else if (next.s === 0) hsv = { ...hsv, s: 0, v: next.v }
    else hsv = next
  }

  function choose(next: string, via: ColorChoice): void {
    invalid = false
    if (next !== current) onchange(next, via)
  }

  function clamp(value: number): number {
    return Math.min(1, Math.max(0, value))
  }

  function moveTo(next: Hsv): void {
    hsv = next
    draft = formatHexColor({ ...hsvToRgb(next), a: alpha })
    // The hex field now shows this colour, not text that was refused.
    invalid = false
  }

  /** Save the colour a drag or a key arrived at, once. */
  function commitDraft(): void {
    if (draft !== null) choose(draft, 'custom')
  }

  function pickAt(event: PointerEvent): void {
    if (!area) return
    const box = area.getBoundingClientRect()
    moveTo({
      h: hsv.h,
      s: clamp((event.clientX - box.left) / box.width),
      v: 1 - clamp((event.clientY - box.top) / box.height),
    })
  }

  function handleAreaPointerDown(event: PointerEvent): void {
    if (disabled || event.button !== 0 || !area) return
    event.preventDefault()
    area.setPointerCapture(event.pointerId)
    dragging = true
    pickAt(event)
    thumb?.focus()
  }

  function handleAreaPointerUp(): void {
    if (!dragging) return
    dragging = false
    commitDraft()
  }

  function handleAreaPointerCancel(): void {
    if (!dragging) return
    dragging = false
    draft = null
    syncSpectrum()
  }

  /** Keys that move a slider; a held one repeats. */
  const MOVE_KEYS = [
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'PageUp',
    'PageDown',
    'Home',
    'End',
  ]

  /**
   * Left and right set saturation and up and down brightness, by 1%, or 10%
   * with Shift or Page Up and Page Down; Home and End take saturation to its
   * ends.
   */
  function handleAreaKeydown(event: KeyboardEvent): void {
    if (disabled || !MOVE_KEYS.includes(event.key)) return
    event.preventDefault()
    const step = event.shiftKey ? 0.1 : 0.01
    const next = { ...hsv }
    if (event.key === 'ArrowLeft') next.s = clamp(hsv.s - step)
    else if (event.key === 'ArrowRight') next.s = clamp(hsv.s + step)
    else if (event.key === 'ArrowUp') next.v = clamp(hsv.v + step)
    else if (event.key === 'ArrowDown') next.v = clamp(hsv.v - step)
    else if (event.key === 'PageUp') next.v = clamp(hsv.v + 0.1)
    else if (event.key === 'PageDown') next.v = clamp(hsv.v - 0.1)
    else if (event.key === 'Home') next.s = 0
    else next.s = 1
    moveTo(next)
  }

  /** A held key moves the colour along; it is saved once, when let go. */
  function handleMoveKeyup(event: KeyboardEvent): void {
    if (MOVE_KEYS.includes(event.key)) commitDraft()
  }

  /**
   * The hue slider sends `change` for every step a key takes, so while a key
   * moves it the save waits for the key to be let go, as on the colour area.
   */
  let hueKeyMoving = false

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
    onchange(next, 'text')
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

<div class="color-picker" class:expanded role="group" aria-label={ariaLabel}>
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
        onclick={() => choose(swatch, 'preset')}
      ></button>
    {/each}
  </span>
  {#if expanded}
    <div class="color-picker-spectrum" style:--hue={hsv.h}>
      <!-- The area is a surface for pointer picks; its thumb is the control
           keyboards and assistive technology use. -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        bind:this={area}
        class="color-picker-area"
        class:disabled
        onpointerdown={handleAreaPointerDown}
        onpointermove={(event) => {
          if (dragging) pickAt(event)
        }}
        onpointerup={handleAreaPointerUp}
        onpointercancel={handleAreaPointerCancel}
      >
        <span
          bind:this={thumb}
          class="color-picker-area-thumb"
          style:left={`${hsv.s * 100}%`}
          style:top={`${(1 - hsv.v) * 100}%`}
          style:--swatch={preview || undefined}
          role="slider"
          tabindex={disabled ? -1 : 0}
          aria-label={`${ariaLabel} saturation and brightness`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(hsv.s * 100)}
          aria-valuetext={`Saturation ${Math.round(hsv.s * 100)}%, brightness ${Math.round(hsv.v * 100)}%`}
          aria-disabled={disabled ? 'true' : undefined}
          onkeydown={handleAreaKeydown}
          onkeyup={handleMoveKeyup}
        ></span>
      </div>
      <input
        type="range"
        class="color-picker-hue"
        min="0"
        max="360"
        step="1"
        value={Math.round(hsv.h)}
        aria-label={`${ariaLabel} hue`}
        aria-valuetext={`${Math.round(hsv.h)} degrees`}
        {disabled}
        onkeydown={(event) => {
          if (MOVE_KEYS.includes(event.key)) hueKeyMoving = true
        }}
        onkeyup={(event) => {
          if (!MOVE_KEYS.includes(event.key)) return
          hueKeyMoving = false
          commitDraft()
        }}
        onblur={() => {
          if (!hueKeyMoving) return
          hueKeyMoving = false
          commitDraft()
        }}
        oninput={(event) =>
          moveTo({ ...hsv, h: Number(event.currentTarget.value) })}
        onchange={(event) => {
          // Read the slider again: a value set without moving it may arrive
          // with no input event before the change.
          moveTo({ ...hsv, h: Number(event.currentTarget.value) })
          if (!hueKeyMoving) commitDraft()
        }}
      />
    </div>
    <span
      class="color-picker-preview color-swatch"
      class:none={preview === ''}
      style:--swatch={preview || undefined}
      aria-hidden="true"
    ></span>
  {:else}
    <input
      type="color"
      class="color-picker-custom"
      value={nativeValue}
      title="Custom colour"
      aria-label={`${ariaLabel} custom`}
      {disabled}
      onchange={(event) =>
        choose(normalizeColor(event.currentTarget.value), 'custom')}
    />
  {/if}
  <input
    type="text"
    class="color-picker-hex"
    value={draft ?? value}
    placeholder="#rrggbb"
    spellcheck="false"
    autocomplete="off"
    autocapitalize="off"
    aria-label={`${ariaLabel} hex`}
    aria-invalid={invalid || invalidFromCaller ? 'true' : undefined}
    aria-describedby={describedBy}
    data-editor-start={expanded ? '' : undefined}
    {disabled}
    oninput={() => (invalid = false)}
    onblur={(event) => commitText(event.currentTarget)}
    onkeydown={handleTextKeydown}
  />
</div>
