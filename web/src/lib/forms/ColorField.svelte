<script lang="ts">
  import { tick } from 'svelte'
  import type { Attachment } from 'svelte/attachments'
  import Icon from '@/lib/components/common/Icon.svelte'
  import ColorPicker, { type ColorChoice } from './ColorPicker.svelte'
  import {
    isColorValue,
    normalizeColor,
    parsePropertyValue,
  } from '@/lib/models/properties'
  import { positionFloatingPanel } from '@/lib/utils/floatingPanel'
  import { isImeEnter } from '@/lib/utils/keyboard'

  /**
   * A colour shown as a circle, with a button that opens the colour picker in
   * a popup (FR-PROP-052). The popup holds the preset swatches, a colour area
   * and hue slider, and the hex field; it closes on Escape, on a press outside
   * it, or once a preset or a typed colour is chosen.
   */
  interface Props {
    /** A hex colour, 'transparent', or '' for none. */
    value: string
    ariaLabel: string
    disabled?: boolean
    allowTransparent?: boolean
    presets?: readonly string[]
    /** Called with a normalised colour (hex, 'transparent') or '' when cleared. */
    onchange: (value: string) => void
    /** Enter in the hex field saved a colour and closed the popup. */
    ondone?: () => void
    /** The id of an element that explains a problem with this value. */
    describedBy?: string
  }

  let {
    value,
    ariaLabel,
    disabled = false,
    allowTransparent = true,
    presets,
    onchange,
    ondone,
    describedBy,
  }: Props = $props()

  const popupId = $props.id()
  const problemId = `${popupId}-problem`

  let trigger = $state<HTMLButtonElement | null>(null)
  let popup = $state<HTMLElement | null>(null)
  let open = $state(false)
  let problem = $state<string | null>(null)
  let placement: { destroy(): void } | null = null

  let current = $derived(normalizeColor(value))
  let shown = $derived(isColorValue(current) ? current : '')
  let label = $derived(
    `${ariaLabel}: ${current === '' ? 'no colour' : current}`,
  )

  /** Where CSS cannot tether the popup to its button, script does. */
  const anchoredByCss =
    typeof CSS !== 'undefined' && CSS.supports('position-area: block-end')

  /**
   * Close the popup and put focus back on its button (FR-PROP-061). The
   * browser does that only when focus reached the popup from the button,
   * and a click does not focus a button in every browser.
   */
  function close(): void {
    if (!open || !popup || typeof popup.hidePopover !== 'function') return
    const active = document.activeElement
    const hadFocus =
      active === null || active === document.body || popup.contains(active)
    try {
      popup.hidePopover()
    } catch {
      // Light dismiss may have closed it already; there is nothing to do.
    }
    if (hadFocus) trigger?.focus()
  }

  function handleBeforeToggle(event: ToggleEvent): void {
    if (event.newState !== 'open') return
    open = true
    problem = null
  }

  async function handleToggle(event: ToggleEvent): Promise<void> {
    placement?.destroy()
    placement = null
    // The content goes only once the popup has closed. Removing it while it
    // closes would take the focused control with it before the browser can
    // return focus to the button, and the row or cell around would close.
    if (event.newState !== 'open') {
      open = false
      return
    }
    if (!popup) return
    if (!anchoredByCss) {
      popup.style.setProperty('position-area', 'none')
      popup.style.inset = 'auto'
      popup.style.margin = '0'
      placement = positionFloatingPanel(popup, () => trigger, {
        width: 'panel',
        minWidth: 0,
      })
    }
    await tick()
    // Script places the popup on the next frame and keeps it hidden until
    // then, and a hidden control cannot take focus.
    if (placement) {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      )
    }
    if (!open) return
    // Start in the hex field, ready to type over. On a touch screen that
    // would raise the keyboard over the picker, so start on the stored
    // colour's swatch there instead.
    if (!matchMedia('(pointer: coarse)').matches) {
      const hex = popup.querySelector<HTMLInputElement>('input.color-picker-hex')
      if (hex) {
        hex.focus()
        hex.select()
        return
      }
    }
    const pressed = popup.querySelector<HTMLElement>(
      '.color-picker-swatch[aria-pressed="true"]',
    )
    ;(pressed ?? popup.querySelector<HTMLElement>('.color-picker-swatch'))?.focus()
  }

  function choose(next: string, via: ColorChoice): void {
    problem = null
    onchange(next)
    // A preset is a whole choice. The native control and the hex field may
    // still be adjusted, so they leave the popup open.
    if (via === 'preset') close()
  }

  /** The reason hex text is refused, or null when it is a colour or empty. */
  function hexProblem(text: string): string | null {
    const next = normalizeColor(text)
    if (next === '' || isColorValue(next)) return null
    try {
      parsePropertyValue('color', next)
      return null
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }

  function isHexField(target: EventTarget | null): target is HTMLInputElement {
    return target instanceof HTMLInputElement && target.type === 'text'
  }

  /**
   * Runs after the picker's own key handling, which has already saved a
   * colour typed in the hex field. Enter there is the popup's: the field
   * around it must not also treat it as finishing its own edit.
   */
  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || isImeEnter(event)) return
    if (!isHexField(event.target)) return
    event.stopPropagation()
    problem = hexProblem(event.target.value)
    if (problem !== null) return
    close()
    ondone?.()
  }

  function handleFocusOut(event: FocusEvent): void {
    if (isHexField(event.target)) {
      problem = hexProblem(event.target.value)
    }
    const next = event.relatedTarget as Node | null
    // No destination is a press on nothing focusable, which light dismiss
    // handles, or the window losing focus to the native colour dialog.
    if (next === null || popup?.contains(next) || next === trigger) return
    close()
  }

  /**
   * Escape closes the open popup natively, wherever focus is in the field,
   * the button included. It is kept from the row or cell editor around the
   * field, which would otherwise close too. This listener sits on the field
   * itself because those editors listen on their own elements, which an
   * event delegated to the document root reaches too late.
   */
  const keepEscape: Attachment<HTMLElement> = (node) => {
    const stop = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !open) return
      event.stopPropagation()
      // Closing returns focus to the button, and the hex field saves what it
      // holds when it loses focus. Escape abandons that text, so put the
      // stored colour back first (FR-PROP-062).
      if (isHexField(event.target)) event.target.value = value
    }
    node.addEventListener('keydown', stop)
    return () => node.removeEventListener('keydown', stop)
  }

  $effect(() => () => placement?.destroy())
</script>

<span class="color-field" {@attach keepEscape}>
  <button
    bind:this={trigger}
    type="button"
    class="color-field-trigger"
    popovertarget={popupId}
    aria-label={label}
    aria-describedby={describedBy}
    title={current === '' ? 'No colour' : current}
    {disabled}
  >
    <span
      class="color-field-swatch color-swatch"
      class:none={shown === ''}
      style:--swatch={shown || undefined}
      aria-hidden="true"
    ></span>
    <Icon name="pipette" class="color-field-icon" size={14} />
  </button>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <dialog
    bind:this={popup}
    id={popupId}
    class="color-field-popup"
    popover="auto"
    aria-label={`${ariaLabel} colour`}
    onbeforetoggle={handleBeforeToggle}
    ontoggle={handleToggle}
    onkeydown={handleKeydown}
    oninput={(event) => {
      // Typing clears a reason; it is given again when the text is entered.
      if (isHexField(event.target)) problem = null
    }}
    onfocusout={handleFocusOut}
  >
    {#if open}
      <div class="color-field-head">
        <span>Colour</span>
        <button
          type="button"
          class="color-field-close"
          aria-label="Close colour picker"
          onclick={close}
        >
          <Icon name="close" size={12} />
        </button>
      </div>
      <ColorPicker
        {value}
        {ariaLabel}
        {allowTransparent}
        {presets}
        expanded
        invalid={problem !== null}
        describedBy={problem !== null ? problemId : undefined}
        onchange={choose}
      />
      <!-- Mounted with the popup so a refused colour changes its text: a live
           region inserted with its text already in it is not announced
           reliably. The field lists it as its description only while it
           holds a reason. -->
      <p id={problemId} class="error small color-field-problem" role="alert"
        >{problem ?? ''}</p
      >
    {/if}
  </dialog>
</span>
