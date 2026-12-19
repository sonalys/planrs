<script lang="ts">
  import { splitTitleEmoji } from "@/lib/models/page/pageModel";
  import {
    isEmojiShortcut,
    withoutShortcutColon,
  } from "@/lib/models/page/pageTitle";
  import { isEnterKey, suppressNextEnterChar } from "@/lib/utils/enterGuard";

  export interface PageEmojiTriggerOptions {
    mode?: "leading" | "insert";
    caret?: number;
    fallbackOpener?: HTMLElement | null;
  }

  interface Props {
    value: string;
    editable: boolean;
    onchange: (value: string, source: "input" | "shortcut") => void;
    oncommit: () => void;

    onenter?: () => void;

    onarrowdown?: (input: HTMLInputElement) => boolean;
    onfocus: () => void;
    oniconclick: (
      anchor: HTMLElement,
      options?: PageEmojiTriggerOptions,
    ) => void;
  }

  let {
    value,
    editable,
    onchange,
    oncommit,
    onenter,
    onarrowdown,
    onfocus,
    oniconclick,
  }: Props = $props();

  let parts = $derived(splitTitleEmoji(value));
  let emojiOnlyEditable = $derived(
    editable && parts.emoji !== null && parts.text === "",
  );
  let sizer = $state<HTMLSpanElement | null>(null);
  let emojiMirror = $state<HTMLSpanElement | null>(null);
  let titleInput = $state<HTMLInputElement | null>(null);
  let triggerStyle = $state("");
  let triggerHidden = $state(false);
  let selectingText = $state(false);

  function syncEmojiTrigger(): void {
    if (!sizer || !emojiMirror || !parts.emoji) {
      triggerStyle = "";
      triggerHidden = false;
      return;
    }
    const sizerRect = sizer.getBoundingClientRect();
    const mirrorRect = emojiMirror.getBoundingClientRect();
    if (mirrorRect.width <= 0 || sizerRect.width <= 0) {
      triggerStyle = "";
      triggerHidden = false;
      return;
    }
    const scrollLeft = titleInput?.scrollLeft ?? 0;
    const rawLeft = mirrorRect.left - sizerRect.left - scrollLeft;
    const rawWidth = mirrorRect.width;
    if (rawLeft < -rawWidth * 0.4 || rawLeft >= sizerRect.width) {
      triggerHidden = true;
      return;
    }
    triggerHidden = false;
    const left = Math.max(0, rawLeft - 2);
    const right = Math.min(sizerRect.width, rawLeft + rawWidth + 2);
    const width = Math.max(24, right - left);
    triggerStyle = `left: ${left}px; width: ${width}px;`;
  }

  $effect(() => {
    void value;
    const emoji = parts.emoji;
    const sizerNode = sizer;
    const mirrorNode = emojiMirror;
    if (!emoji || !sizerNode || !mirrorNode) {
      triggerStyle = "";
      triggerHidden = false;
      return;
    }
    if (typeof ResizeObserver === "undefined") {
      syncEmojiTrigger();
      return;
    }
    let frame = 0;
    const schedule = () => {
      if (frame !== 0) return;
      if (typeof requestAnimationFrame === "function") {
        frame = requestAnimationFrame(() => {
          frame = 0;
          syncEmojiTrigger();
        });
      } else {
        syncEmojiTrigger();
      }
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(sizerNode);
    observer.observe(mirrorNode);
    return () => {
      if (frame !== 0 && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frame);
      }
      observer.disconnect();
    };
  });

  function endTextSelection(): void {
    if (selectingText) selectingText = false;
  }

  function handleInput(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const raw = input.value;
    const caret = input.selectionStart ?? raw.length;
    const data = (event as InputEvent).data;
    if (isEmojiShortcut(raw, caret, data)) {
      const next = withoutShortcutColon(raw, caret);
      input.value = next;
      const insertCaret = Math.max(0, caret - 1);
      input.setSelectionRange(insertCaret, insertCaret);
      onchange(next, "shortcut");
      const replaceLeading = insertCaret === 0 && next.trim() !== "";
      oniconclick(input, {
        mode: replaceLeading ? "leading" : "insert",
        caret: replaceLeading ? undefined : insertCaret,
        fallbackOpener: input,
      });
      return;
    }
    onchange(raw, "input");
    syncEmojiTrigger();
  }

  function handleKeydown(event: KeyboardEvent): void {
    const composing = event.isComposing || event.keyCode === 229;
    if (isEnterKey(event) && !composing) {
      event.preventDefault();
      event.stopPropagation();
      suppressNextEnterChar();
      (event.currentTarget as HTMLInputElement).blur();
      queueMicrotask(() => onenter?.());
      return;
    }
    if (
      event.key === "ArrowDown" &&
      !composing &&
      !event.defaultPrevented &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.currentTarget as HTMLInputElement).selectionStart ===
        (event.currentTarget as HTMLInputElement).selectionEnd &&
      onarrowdown?.(event.currentTarget as HTMLInputElement)
    ) {
      event.preventDefault();
    }
  }
</script>

<svelte:window
  onpointerup={endTextSelection}
  onpointercancel={endTextSelection}
/>

<div class="page-title-row">
  <span
    class="page-title-sizer"
    class:emoji-only={emojiOnlyEditable}
    data-focus-key="title"
    bind:this={sizer}
  >
    <span class="page-title-mirror" aria-hidden="true">
      {#if parts.emoji !== null}<span
          class="page-title-emoji-mirror"
          bind:this={emojiMirror}
        >
          {parts.emoji}
        </span>{parts.separator}{parts.text}{:else}{value || "Untitled"}{/if}
    </span>
    {#if editable && parts.emoji !== null && !triggerHidden}
      <button
        type="button"
        class="page-title-emoji-trigger"
        class:inert-pointer={selectingText}
        aria-label="Change page emoji"
        title="Change page emoji"
        style={triggerStyle}
        onclick={(event) =>
          oniconclick(event.currentTarget as HTMLElement, {
            mode: "leading",
            fallbackOpener: titleInput,
          })}
      ></button>
    {/if}
    <input
      bind:this={titleInput}
      class="page-title-input"
      size={1}
      {value}
      placeholder="Untitled"
      aria-label="Page title"
      readonly={!editable}
      {onfocus}
      oninput={handleInput}
      onscroll={syncEmojiTrigger}
      onkeyup={syncEmojiTrigger}
      onmouseup={syncEmojiTrigger}
      onpointerdown={() => {
        selectingText = true;
      }}
      onblur={() => {
        selectingText = false;
        oncommit();
      }}
      onkeydown={handleKeydown}
    />
  </span>
</div>
