<script lang="ts">
  import { tick } from "svelte";
  import type { Attachment } from "svelte/attachments";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ColorPicker, { type ColorChoice } from "./ColorPicker.svelte";
  import {
    isColorValue,
    normalizeColor,
    parsePropertyValue,
  } from "@/lib/models/page/properties";
  import {
    popOverlayHistory,
    pushOverlayHistory,
  } from "@/lib/navigation/overlayHistory";
  import { positionFloatingPanel } from "@/lib/utils/floatingPanel";
  import { isImeEnter } from "@/lib/utils/keyboard";

  interface Props {
    value: string;
    ariaLabel: string;
    disabled?: boolean;
    allowTransparent?: boolean;
    presets?: readonly string[];

    onchange: (value: string) => void;

    ondone?: () => void;

    describedBy?: string;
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
  }: Props = $props();

  const popupId = $props.id();
  const problemId = `${popupId}-problem`;

  let trigger = $state<HTMLButtonElement | null>(null);
  let popup = $state<HTMLElement | null>(null);
  let open = $state(false);
  let problem = $state<string | null>(null);
  let placement: { destroy(): void } | null = null;
  let overlayToken: number | null = null;

  let current = $derived(normalizeColor(value));
  let shown = $derived(isColorValue(current) ? current : "");
  let label = $derived(
    `${ariaLabel}: ${current === "" ? "no color" : current}`,
  );

  const anchoredByCss =
    typeof CSS !== "undefined" && CSS.supports("position-area: block-end");

  function close(): void {
    if (!open || !popup || typeof popup.hidePopover !== "function") return;
    const active = document.activeElement;
    const hadFocus =
      active === null || active === document.body || popup.contains(active);
    try {
      popup.hidePopover();
    } catch {}
    if (hadFocus) trigger?.focus();
  }

  function handleBeforeToggle(event: ToggleEvent): void {
    if (event.newState !== "open") return;
    open = true;
    problem = null;
  }

  async function handleToggle(event: ToggleEvent): Promise<void> {
    placement?.destroy();
    placement = null;
    if (event.newState !== "open") {
      open = false;
      const token = overlayToken;
      overlayToken = null;
      popOverlayHistory(token);
      return;
    }
    if (overlayToken === null) {
      overlayToken = pushOverlayHistory(() => close());
    }
    if (!popup) return;
    if (!anchoredByCss) {
      popup.style.setProperty("position-area", "none");
      popup.style.inset = "auto";
      popup.style.margin = "0";
      placement = positionFloatingPanel(popup, () => trigger, {
        width: "panel",
        minWidth: 0,
      });
    }
    await tick();
    if (placement) {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    }
    if (!open) return;
    if (!matchMedia("(pointer: coarse)").matches) {
      const hex = popup.querySelector<HTMLInputElement>(
        "input.color-picker-hex",
      );
      if (hex) {
        hex.focus();
        hex.select();
        return;
      }
    }
    const pressed = popup.querySelector<HTMLElement>(
      '.color-picker-swatch[aria-pressed="true"]',
    );
    (
      pressed ?? popup.querySelector<HTMLElement>(".color-picker-swatch")
    )?.focus();
  }

  function choose(next: string, via: ColorChoice): void {
    problem = null;
    onchange(next);
    if (via === "preset") close();
  }

  function hexProblem(text: string): string | null {
    const next = normalizeColor(text);
    if (next === "" || isColorValue(next)) return null;
    try {
      parsePropertyValue("color", next);
      return null;
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
  }

  function isHexField(target: EventTarget | null): target is HTMLInputElement {
    return target instanceof HTMLInputElement && target.type === "text";
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== "Enter" || isImeEnter(event)) return;
    if (!isHexField(event.target)) return;
    event.stopPropagation();
    problem = hexProblem(event.target.value);
    if (problem !== null) return;
    close();
    ondone?.();
  }

  function handleFocusOut(event: FocusEvent): void {
    if (isHexField(event.target)) {
      problem = hexProblem(event.target.value);
    }
    const next = event.relatedTarget as Node | null;
    if (next === null || popup?.contains(next) || next === trigger) return;
    close();
  }

  const keepEscape: Attachment<HTMLElement> = (node) => {
    const stop = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !open) return;
      event.stopPropagation();
      if (isHexField(event.target)) event.target.value = value;
    };
    node.addEventListener("keydown", stop);
    return () => node.removeEventListener("keydown", stop);
  };

  $effect(() => () => {
    placement?.destroy();
    const token = overlayToken;
    overlayToken = null;
    popOverlayHistory(token);
  });
</script>

<span class="color-field" {@attach keepEscape}>
  <button
    bind:this={trigger}
    type="button"
    class="color-field-trigger"
    popovertarget={popupId}
    aria-label={label}
    aria-describedby={describedBy}
    title={current === "" ? "No color" : current}
    {disabled}
  >
    <span
      class="color-field-swatch color-swatch"
      class:none={shown === ""}
      style:--swatch={shown || undefined}
      aria-hidden="true"
    ></span>
    <Icon name="pipette" class="color-field-icon" size={14} />
  </button>
    <dialog
    bind:this={popup}
    id={popupId}
    class="color-field-popup"
    popover="auto"
    aria-label={`${ariaLabel} color`}
    onbeforetoggle={handleBeforeToggle}
    ontoggle={handleToggle}
    onkeydown={handleKeydown}
    oninput={(event) => {
      if (isHexField(event.target)) problem = null;
    }}
    onfocusout={handleFocusOut}
  >
    {#if open}
      <div class="color-field-head">
        <span>Color</span>
        <button
          type="button"
          class="color-field-close"
          aria-label="Close color picker"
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
      <p id={problemId} class="error small color-field-problem" role="alert">
        {problem ?? ""}
      </p>
    {/if}
  </dialog>
</span>
