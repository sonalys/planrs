<script lang="ts">
  import { onDestroy } from 'svelte'
  import {
    announceStatus,
    clearStatus,
    dismissNotice,
    holdNotices,
    NOTICE_DURATION_MS,
    noticesState,
    releaseNotices,
    type NoticeTone,
  } from '@/lib/app/core/notices.svelte'
  import { UPDATE_NOTICE_MESSAGE } from '@/lib/app/core/appUpdate.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { IconName } from '@/lib/components/common/icons'

  /*
   * The notices in the bottom right corner (FR-NOTICE in NoticeStack.spec.md).
   * The startup error comes in through `bootError`, a newly deployed build
   * comes in through `updateAvailable`, and every other notice comes from
   * `noticesState`.
   */

  interface Props {
    bootError: string
    updateAvailable?: boolean
    onUpdate?: () => void
    onDismissUpdate?: () => void
  }

  let {
    bootError = $bindable(),
    updateAvailable = false,
    onUpdate,
    onDismissUpdate,
  }: Props = $props()

  type ItemTone = NoticeTone | 'info'

  interface Item {
    key: string
    message: string
    tone: ItemTone
    count: number
    leaving: boolean
    /** Leaves by itself, so it shows a countdown ring (FR-NOTICE-013). */
    timed: boolean
    action?: {
      label: string
      onclick: () => void
    }
    dismiss: () => void
  }

  // FR-NOTICE-005: a different shape per tone, and the tone in words.
  const TONE_ICON: Record<ItemTone, IconName> = {
    success: 'check',
    warning: 'alert-triangle',
    error: 'alert-circle',
    info: 'refresh',
  }
  const TONE_LABEL: Record<ItemTone, string> = {
    success: 'Success',
    warning: 'Warning',
    error: 'Error',
    info: 'Update',
  }

  const items = $derived<Item[]>([
    ...(bootError
      ? [
          {
            key: 'boot',
            message: bootError,
            tone: 'error' as const,
            count: 1,
            leaving: false,
            // FR-NOTICE-014: the startup error stays until dismissed.
            timed: false,
            dismiss: () => (bootError = ''),
          },
        ]
      : []),
    ...(updateAvailable
      ? [
          {
            key: 'app-update',
            message: UPDATE_NOTICE_MESSAGE,
            tone: 'info' as const,
            count: 1,
            leaving: false,
            // FR-NOTICE-020: the update notice stays until applied or dismissed.
            timed: false,
            action: onUpdate
              ? { label: 'Update', onclick: onUpdate }
              : undefined,
            dismiss: () => onDismissUpdate?.(),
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
  ])

  let updateAnnounced = false
  let updateAnnouncementId = 0

  $effect(() => {
    if (updateAvailable && !updateAnnounced) {
      updateAnnounced = true
      updateAnnouncementId = announceStatus(UPDATE_NOTICE_MESSAGE)
    } else if (!updateAvailable && updateAnnounced) {
      updateAnnounced = false
      clearStatus(updateAnnouncementId)
      updateAnnouncementId = 0
    }
  })

  let stack = $state<HTMLElement>()
  let pointerInside = false
  let focusInside = false
  // FR-NOTICE-018: where focus was before it entered the stack.
  let returnFocus: HTMLElement | null = null
  // Read before each update: the notice that held focus, and the order the
  // notices were shown in.
  let focusedBefore: string | null = null
  let orderBefore: string[] = []

  // FR-NOTICE-011: timers wait while the pointer or focus is on a notice.
  function syncHold(): void {
    if (pointerInside || focusInside) holdNotices()
    else releaseNotices()
  }

  // Only focus the browser shows a ring for holds the timers: a click on
  // Dismiss focuses a button too, and that must not keep the other notices
  // after the pointer has left.
  function holdsFocus(element: Element | null): boolean {
    if (!element || !stack?.contains(element)) return false
    try {
      return element.matches(':focus-visible')
    } catch {
      return true
    }
  }

  function noticeKey(element: Element | null): string | null {
    return (
      element?.closest<HTMLElement>('.notice-item')?.dataset.key ?? null
    )
  }

  function shownKeys(): string[] {
    return [
      ...(stack?.querySelectorAll<HTMLElement>(
        '.notice-item:not([data-leaving])',
      ) ?? []),
    ].map((notice) => notice.dataset.key ?? '')
  }

  function dismissButton(key: string): HTMLButtonElement | null {
    return (
      stack?.querySelector<HTMLButtonElement>(
        `.notice-item[data-key="${key}"]:not([data-leaving]) .notice-dismiss`,
      ) ?? null
    )
  }

  function onWindowPointerOver(event: PointerEvent): void {
    const inside = !!stack?.contains(event.target as Node | null)
    if (inside === pointerInside) return
    pointerInside = inside
    syncHold()
  }

  function onWindowPointerOut(event: PointerEvent): void {
    if (event.relatedTarget || !pointerInside) return
    pointerInside = false
    syncHold()
  }

  function onFocusIn(event: FocusEvent): void {
    const from = event.relatedTarget
    if (from instanceof HTMLElement && !stack?.contains(from)) {
      returnFocus = from
    }
    focusInside = holdsFocus(event.target as Element)
    syncHold()
  }

  function onFocusOut(event: FocusEvent): void {
    if (stack?.contains(event.relatedTarget as Node | null)) return
    focusInside = false
    syncHold()
  }

  /*
   * FR-NOTICE-018: a notice that held focus and left, by its Dismiss button,
   * its timer, the limit, or being cleared, hands focus to the notice that
   * takes its place, or back to where it came from. A repeat that moved it
   * gives it focus back, as moving an element drops its focus.
   */
  function keepFocus(): void {
    const key = focusedBefore
    focusedBefore = null
    if (!key || !stack) return
    const active = document.activeElement
    const dropped = !active || active === document.body
    const still = dismissButton(key)
    if (still) {
      if (dropped) still.focus()
      return
    }
    if (!dropped && !active?.closest('.notice-item[data-leaving]')) return
    const at = orderBefore.indexOf(key)
    const shown = new Set(shownKeys())
    const next = [
      ...orderBefore.slice(at + 1),
      ...orderBefore.slice(0, at).reverse(),
    ].find((other) => shown.has(other))
    const button = next ? dismissButton(next) : null
    if (button) button.focus()
    else if (returnFocus?.isConnected) returnFocus.focus()
  }

  $effect.pre(() => {
    void items
    const active = document.activeElement
    focusedBefore = stack?.contains(active) ? noticeKey(active) : null
    orderBefore = shownKeys()
  })

  $effect(() => {
    void items
    keepFocus()
    // A notice removed while it held focus may take the focus without a
    // focusout, so the hold is checked again after each change.
    const inside = holdsFocus(document.activeElement)
    if (inside === focusInside) return
    focusInside = inside
    syncHold()
  })

  // FR-NOTICE-007: the top layer keeps the stack above the page and its
  // floating toolbars. Without it the stack is still fixed above the page.
  function topLayer(node: HTMLElement) {
    if (typeof node.showPopover !== 'function') return {}
    node.setAttribute('popover', 'manual')
    try {
      node.showPopover()
    } catch {
      node.removeAttribute('popover')
    }
    return {
      destroy() {
        if (node.hasAttribute('popover') && node.matches(':popover-open')) {
          node.hidePopover()
        }
      },
    }
  }

  onDestroy(releaseNotices)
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
          <Icon name={TONE_ICON[item.tone]} size={16} />
        </span>
        <p class="notice-message">
          <span class="notice-tone">{TONE_LABEL[item.tone]}:</span>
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
            <!-- FR-NOTICE-013: restarts with the timer when a repeat comes. -->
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

<!-- FR-NOTICE-016: the fallback when the browser has no ariaNotify. -->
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
