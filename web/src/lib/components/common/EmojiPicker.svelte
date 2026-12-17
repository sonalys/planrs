<script lang="ts" module>
  import emojiDataUrl from "emoji-picker-element-data/en/emojibase/data.json?url";

  type EmojiPickerDatabase = {
    ready?: () => Promise<void>;
    _lazyUpdate?: Promise<unknown>;
  };

  let emojiPreloadPromise: Promise<void> | null = null;

  export function preloadEmojiData(): Promise<void> {
    if (emojiPreloadPromise) return emojiPreloadPromise;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return Promise.resolve();
    }
    emojiPreloadPromise = (async () => {
      if (typeof indexedDB !== "undefined") {
        const { default: Database } = await import(
          "emoji-picker-element/database"
        );
        const db = new Database({ dataSource: emojiDataUrl });
        await db.ready();
        await (db as EmojiPickerDatabase)._lazyUpdate?.catch(() => {});
      } else if (typeof fetch === "function") {
        await fetch(emojiDataUrl);
      }
    })().catch(() => {
      emojiPreloadPromise = null;
    });
    return emojiPreloadPromise;
  }
</script>

<script lang="ts">
  import { tick } from "svelte";
  import Picker from "emoji-picker-element/picker";
  import FloatingMenu from "./FloatingMenu.svelte";

  interface Props {
    x: number;
    y: number;
    anchor?: HTMLElement | null;
    showRemove?: boolean;
    ariaLabel?: string;
    onpick: (emoji: string) => void;
    onclose: () => void;
  }

  let {
    x,
    y,
    anchor = null,
    showRemove = true,
    ariaLabel = "Choose an emoji",
    onpick,
    onclose,
  }: Props = $props();
  let portalEl = $state<HTMLDivElement | null>(null);
  let portaled = $state(false);
  let host = $state<HTMLDivElement | null>(null);
  let popover = $state<HTMLDivElement | null>(null);
  let removeButton = $state<HTMLButtonElement | null>(null);
  let disposed = false;
  let focusFrame = 0;

  function cancelPendingFocus(): void {
    disposed = true;
    if (focusFrame !== 0) {
      cancelAnimationFrame(focusFrame);
      focusFrame = 0;
    }
  }
  $effect.pre(() => {
    const node = portalEl;
    if (!node || typeof document === "undefined" || !document.body) return;
    if (node.parentElement !== document.body) {
      document.body.appendChild(node);
    }
    portaled = true;
    return () => {
      portaled = false;
      node.remove();
    };
  });

  function isDarkThemeActive(): boolean {
    if (typeof document !== "undefined") {
      const meta = document.head?.querySelector<HTMLMetaElement>(
        'meta[name="color-scheme"]',
      );
      const content = meta?.getAttribute("content")?.trim().toLowerCase();
      if (content === "dark") return true;
      if (content === "light") return false;
    }
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function"
    ) {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    }
    return false;
  }

  $effect(() => {
    const container = host;
    if (!container) return;
    disposed = false;
    const picker = new Picker({ dataSource: emojiDataUrl });
    if (picker.shadowRoot && typeof document !== "undefined") {
      const skinStyle = document.createElement("style");
      skinStyle.textContent =
        ":host, button, input { -webkit-tap-highlight-color: transparent; } .skintone-list { background: var(--popover-bg-opaque, var(--page)); border: 1px solid var(--popover-border, var(--border)); box-shadow: var(--popover-shadow, var(--shadow-md)); }";
      picker.shadowRoot.appendChild(skinStyle);
    }
    const syncTheme = (): void => {
      const dark = isDarkThemeActive();
      picker.classList.toggle("dark", dark);
      picker.classList.toggle("light", !dark);
    };
    syncTheme();
    const media =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    media?.addEventListener?.("change", syncTheme);
    const observer =
      typeof MutationObserver !== "undefined" &&
      typeof document !== "undefined" &&
      document.head
        ? new MutationObserver(syncTheme)
        : null;
    observer?.observe(document.head, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["content", "name"],
    });
    const handleEmojiClick = (event: Event) => {
      const detail = (event as CustomEvent<{ unicode?: string }>).detail;
      if (detail?.unicode) {
        cancelPendingFocus();
        onpick(detail.unicode);
      }
    };
    picker.addEventListener("emoji-click", handleEmojiClick);
    container.appendChild(picker);
    const isCoarsePointer =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches;
    const focusInitialTarget = (): boolean => {
      if (disposed) return true;
      if (isCoarsePointer) {
        if (!popover) return false;
        popover.focus({ preventScroll: true });
        return true;
      }
      const input = picker.shadowRoot?.querySelector<HTMLInputElement>("input");
      if (!input) return false;
      input.focus({ preventScroll: true });
      return true;
    };
    void tick().then(() => {
      const pickerDb = (
        picker as unknown as { database?: EmojiPickerDatabase }
      ).database;
      void pickerDb
        ?.ready?.()
        .then(() => pickerDb._lazyUpdate?.catch(() => {}))
        .catch(() => {});
      if (focusInitialTarget()) return;
      focusFrame = requestAnimationFrame(() => {
        focusFrame = 0;
        if (focusInitialTarget()) return;
        if (!disposed) {
          (isCoarsePointer ? popover : (removeButton ?? popover))?.focus({
            preventScroll: true,
          });
        }
      });
    });

    return () => {
      cancelPendingFocus();
      media?.removeEventListener?.("change", syncTheme);
      observer?.disconnect();
      picker.removeEventListener("emoji-click", handleEmojiClick);
      picker.remove();
    };
  });
</script>

<div class="emoji-picker-portal" bind:this={portalEl}>
  {#if portaled}
    <FloatingMenu
      bind:element={popover}
      class="emoji-picker-popover"
      {anchor}
      point={anchor ? null : { x, y }}
      placement="bottom-start"
      positioning="js"
      gap={anchor ? 6 : 0}
      margin={8}
      mode="dialog"
      initialFocus="none"
      restoreFocus="none"
      {ariaLabel}
      onclose={() => {
        cancelPendingFocus();
        onclose();
      }}
    >
      <div class="emoji-picker-host" bind:this={host}></div>
      {#if showRemove}
        <div class="emoji-picker-footer">
          <button
            type="button"
            class="emoji-picker-remove"
            bind:this={removeButton}
            onclick={() => {
              cancelPendingFocus();
              onpick("");
            }}
          >
            Remove emoji
          </button>
        </div>
      {/if}
    </FloatingMenu>
  {/if}
</div>
