<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    announceStatus,
    clearStatus,
    dismissNotice,
    holdNotices,
    NOTICE_DURATION_MS,
    noticesState,
    releaseNotices,
    type NoticeTone,
  } from "@/lib/app/core/notices.svelte";
  import { UPDATE_NOTICE_MESSAGE } from "@/lib/app/core/appUpdate.svelte";
  import { PUSH_PROMPT_MESSAGE } from "@/lib/app/core/pushNotifications.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { IconName } from "@/lib/components/common/icons";

  interface Props {
    bootError: string;
    updateAvailable?: boolean;
    onUpdate?: () => void;
    onDismissUpdate?: () => void;
    androidUpdateAvailable?: boolean;
    androidUpdateMessage?: string;
    androidUpdateActionLabel?: string;
    androidUpdateActionDisabled?: boolean;
    onAndroidUpdate?: () => void;
    onDismissAndroidUpdate?: () => void;
    mobileInstallAvailable?: boolean;
    mobileInstallMessage?: string;
    mobileInstallActionLabel?: string | null;
    onMobileInstall?: () => void;
    onDismissMobileInstall?: () => void;
    notificationPromptAvailable?: boolean;
    onEnableNotifications?: () => void;
    onDismissNotificationPrompt?: () => void;
  }

  let {
    bootError = $bindable(),
    updateAvailable = false,
    onUpdate,
    onDismissUpdate,
    androidUpdateAvailable = false,
    androidUpdateMessage = "",
    androidUpdateActionLabel = "Update",
    androidUpdateActionDisabled = false,
    onAndroidUpdate,
    onDismissAndroidUpdate,
    mobileInstallAvailable = false,
    mobileInstallMessage = "",
    mobileInstallActionLabel = null,
    onMobileInstall,
    onDismissMobileInstall,
    notificationPromptAvailable = false,
    onEnableNotifications,
    onDismissNotificationPrompt,
  }: Props = $props();

  type ItemTone = NoticeTone | "info";

  interface Item {
    key: string;
    message: string;
    tone: ItemTone;
    icon?: IconName;
    toneLabel?: string;
    count: number;
    leaving: boolean;

    timed: boolean;
    action?: {
      label: string;
      disabled?: boolean;
      onclick: () => void;
    };
    dismiss: () => void;
  }
  const TONE_ICON: Record<ItemTone, IconName> = {
    success: "check",
    warning: "alert-triangle",
    error: "alert-circle",
    info: "refresh",
  };
  const TONE_LABEL: Record<ItemTone, string> = {
    success: "Success",
    warning: "Warning",
    error: "Error",
    info: "Update",
  };

  const items = $derived<Item[]>([
    ...(bootError
      ? [
          {
            key: "boot",
            message: bootError,
            tone: "error" as const,
            count: 1,
            leaving: false,
            timed: false,
            dismiss: () => (bootError = ""),
          },
        ]
      : []),
    ...(updateAvailable
      ? [
          {
            key: "app-update",
            message: UPDATE_NOTICE_MESSAGE,
            tone: "info" as const,
            count: 1,
            leaving: false,
            timed: false,
            action: onUpdate
              ? { label: "Update", onclick: onUpdate }
              : undefined,
            dismiss: () => onDismissUpdate?.(),
          },
        ]
      : []),
    ...(androidUpdateAvailable
      ? [
          {
            key: "android-apk-update",
            message: androidUpdateMessage || UPDATE_NOTICE_MESSAGE,
            tone: "info" as const,
            icon: "download" as const,
            toneLabel: "Android update",
            count: 1,
            leaving: false,
            timed: false,
            action: onAndroidUpdate
              ? {
                  label: androidUpdateActionLabel,
                  disabled: androidUpdateActionDisabled,
                  onclick: onAndroidUpdate,
                }
              : undefined,
            dismiss: () => onDismissAndroidUpdate?.(),
          },
        ]
      : []),
    ...(mobileInstallAvailable && mobileInstallMessage
      ? [
          {
            key: "mobile-install",
            message: mobileInstallMessage,
            tone: "info" as const,
            icon: "download" as const,
            toneLabel: "Install app",
            count: 1,
            leaving: false,
            timed: false,
            action:
              mobileInstallActionLabel && onMobileInstall
                ? { label: mobileInstallActionLabel, onclick: onMobileInstall }
                : undefined,
            dismiss: () => onDismissMobileInstall?.(),
          },
        ]
      : []),
    ...(notificationPromptAvailable
      ? [
          {
            key: "push-permission",
            message: PUSH_PROMPT_MESSAGE,
            tone: "info" as const,
            icon: "bell" as const,
            toneLabel: "Notifications",
            count: 1,
            leaving: false,
            timed: false,
            action: onEnableNotifications
              ? { label: "Enable", onclick: onEnableNotifications }
              : undefined,
            dismiss: () => onDismissNotificationPrompt?.(),
          },
        ]
      : []),
    ...noticesState.notices.map((notice) => ({
      key: `notice-${notice.id}`,
      message: notice.message,
      tone: notice.tone,
      count: notice.count,
      leaving: notice.leaving,
      timed: true,
      dismiss: () => dismissNotice(notice.id),
    })),
  ]);

  let updateAnnounced = false;
  let updateAnnouncementId = 0;
  let androidUpdateAnnounced = false;
  let androidUpdateAnnouncementId = 0;
  let pushPromptAnnounced = false;
  let pushPromptAnnouncementId = 0;

  $effect(() => {
    if (updateAvailable && !updateAnnounced) {
      updateAnnounced = true;
      updateAnnouncementId = announceStatus(UPDATE_NOTICE_MESSAGE);
    } else if (!updateAvailable && updateAnnounced) {
      updateAnnounced = false;
      clearStatus(updateAnnouncementId);
      updateAnnouncementId = 0;
    }
  });

  $effect(() => {
    if (androidUpdateAvailable && !androidUpdateAnnounced) {
      androidUpdateAnnounced = true;
      androidUpdateAnnouncementId = announceStatus(
        `${androidUpdateMessage || UPDATE_NOTICE_MESSAGE} Actions available.`,
      );
    } else if (!androidUpdateAvailable && androidUpdateAnnounced) {
      androidUpdateAnnounced = false;
      clearStatus(androidUpdateAnnouncementId);
      androidUpdateAnnouncementId = 0;
    }
  });

  $effect(() => {
    if (notificationPromptAvailable && !pushPromptAnnounced) {
      pushPromptAnnounced = true;
      pushPromptAnnouncementId = announceStatus(
        `${PUSH_PROMPT_MESSAGE} Actions available.`,
      );
    } else if (!notificationPromptAvailable && pushPromptAnnounced) {
      pushPromptAnnounced = false;
      clearStatus(pushPromptAnnouncementId);
      pushPromptAnnouncementId = 0;
    }
  });

  let stack = $state<HTMLElement>();
  let pointerInside = false;
  let focusInside = false;
  let returnFocus: HTMLElement | null = null;
  let focusedBefore: string | null = null;
  let orderBefore: string[] = [];
  function syncHold(): void {
    if (pointerInside || focusInside) holdNotices();
    else releaseNotices();
  }
  function holdsFocus(element: Element | null): boolean {
    if (!element || !stack?.contains(element)) return false;
    try {
      return element.matches(":focus-visible");
    } catch {
      return true;
    }
  }

  function noticeKey(element: Element | null): string | null {
    return element?.closest<HTMLElement>(".notice-item")?.dataset.key ?? null;
  }

  function shownKeys(): string[] {
    return [
      ...(stack?.querySelectorAll<HTMLElement>(
        ".notice-item:not([data-leaving])",
      ) ?? []),
    ].map((notice) => notice.dataset.key ?? "");
  }

  function dismissButton(key: string): HTMLButtonElement | null {
    return (
      stack?.querySelector<HTMLButtonElement>(
        `.notice-item[data-key="${key}"]:not([data-leaving]) .notice-dismiss`,
      ) ?? null
    );
  }

  function onWindowPointerOver(event: PointerEvent): void {
    const inside = !!stack?.contains(event.target as Node | null);
    if (inside === pointerInside) return;
    pointerInside = inside;
    syncHold();
  }

  function onWindowPointerOut(event: PointerEvent): void {
    if (event.relatedTarget || !pointerInside) return;
    pointerInside = false;
    syncHold();
  }

  function onFocusIn(event: FocusEvent): void {
    const from = event.relatedTarget;
    if (from instanceof HTMLElement && !stack?.contains(from)) {
      returnFocus = from;
    }
    focusInside = holdsFocus(event.target as Element);
    syncHold();
  }

  function onFocusOut(event: FocusEvent): void {
    if (stack?.contains(event.relatedTarget as Node | null)) return;
    focusInside = false;
    syncHold();
  }

  function keepFocus(): void {
    const key = focusedBefore;
    focusedBefore = null;
    if (!key || !stack) return;
    const active = document.activeElement;
    const dropped = !active || active === document.body;
    const still = dismissButton(key);
    if (still) {
      if (dropped) still.focus();
      return;
    }
    if (!dropped && !active?.closest(".notice-item[data-leaving]")) return;
    const at = orderBefore.indexOf(key);
    const shown = new Set(shownKeys());
    const next = [
      ...orderBefore.slice(at + 1),
      ...orderBefore.slice(0, at).reverse(),
    ].find((other) => shown.has(other));
    const button = next ? dismissButton(next) : null;
    if (button) button.focus();
    else if (returnFocus?.isConnected) returnFocus.focus();
  }

  $effect.pre(() => {
    void items;
    const active = document.activeElement;
    focusedBefore = stack?.contains(active) ? noticeKey(active) : null;
    orderBefore = shownKeys();
  });

  $effect(() => {
    void items;
    keepFocus();
    const inside = holdsFocus(document.activeElement);
    if (inside === focusInside) return;
    focusInside = inside;
    syncHold();
  });
  function topLayer(node: HTMLElement) {
    if (typeof node.showPopover !== "function") return {};
    node.setAttribute("popover", "manual");
    try {
      node.showPopover();
    } catch {
      node.removeAttribute("popover");
    }
    return {
      destroy() {
        if (node.hasAttribute("popover") && node.matches(":popover-open")) {
          node.hidePopover();
        }
      },
    };
  }

  onDestroy(releaseNotices);
</script>

<svelte:window
  onpointerover={onWindowPointerOver}
  onpointerout={onWindowPointerOut}
/>

<section
  bind:this={stack}
  class="notice-stack"
  aria-label="Notifications"
  data-held={noticesState.held || undefined}
  style:--notice-duration={`${NOTICE_DURATION_MS}ms`}
  use:topLayer
  onfocusin={onFocusIn}
  onfocusout={onFocusOut}
>
  <ol class="notice-list">
    {#each items as item (item.key)}
      <li
        class="notice-item"
        data-key={item.key}
        data-tone={item.tone}
        data-leaving={item.leaving || undefined}
        inert={item.leaving}
      >
        <span class="notice-icon">
          <Icon name={item.icon ?? TONE_ICON[item.tone]} size={16} />
        </span>
        <p class="notice-message">
          <span class="notice-tone">{item.toneLabel ?? TONE_LABEL[item.tone]}:</span>
          {item.message}
          {#if item.count > 1}
            <span class="notice-count" aria-hidden="true">×{item.count}</span>
            <span class="notice-tone">, reported {item.count} times</span>
          {/if}
        </p>
        {#if item.action}
          <button
            type="button"
            class="notice-action"
            disabled={item.action.disabled}
            onclick={item.action.onclick}
          >
            {item.action.label}
          </button>
        {/if}
        <button
          type="button"
          class="icon-button borderless notice-dismiss"
          aria-label="Dismiss"
          onclick={item.dismiss}
        >
          {#if item.timed}
                        {#key item.count}
              <Icon name="ring" class="notice-ring" />
            {/key}
          {/if}
          <Icon name="close" size={12} />
        </button>
      </li>
    {/each}
  </ol>
</section>

<div class="notice-announcer" role="status">
  {#if noticesState.announcement && !noticesState.announcement.urgent}
    {#key noticesState.announcement.id}
      <p>{noticesState.announcement.message}</p>
    {/key}
  {/if}
</div>
<div class="notice-announcer" role="alert">
  {#if noticesState.announcement?.urgent}
    {#key noticesState.announcement.id}
      <p>{noticesState.announcement.message}</p>
    {/key}
  {/if}
</div>
