<script lang="ts">
  import { onDestroy, tick } from 'svelte'
  import {
    dismissNotice,
    holdNotices,
    NOTICE_DURATION_MS,
    noticesState,
    releaseNotices,
    type NoticeTone,
  } from '@/lib/app/notices.svelte'
  import Icon from './Icon.svelte'
  import type { IconName } from './icons'

  /*
   * The notices at the bottom of the window (FR-NOTICE in NoticeStack.spec.md).
   * The startup error comes in through `bootError`; every other notice comes
   * from `noticesState`.
   */

  interface Props {
    bootError: string
  }

  let { bootError = $bindable() }: Props = $props()

  interface Item {
    key: string
    message: string
    tone: NoticeTone
    count: number
    leaving: boolean
    /** Leaves by itself, so it shows a countdown ring (FR-NOTICE-013). */
    timed: boolean
    dismiss: () => void
  }

  // FR-NOTICE-005: a different shape per tone, and the tone in words.
  const TONE_ICON: Record<NoticeTone, IconName> = {
    success: 'check',
    warning: 'alert-triangle',
    error: 'alert-circle',
  }
  const TONE_LABEL: Record<NoticeTone, string> = {
    success: 'Success',
    warning: 'Warning',
    error: 'Error',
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

  let stack = $state<HTMLElement>()
  let pointerInside = false
  let focusInside = false
  // FR-NOTICE-018: where focus was before it entered the stack.
  let returnFocus: HTMLElement | null = null

  // FR-NOTICE-011: timers wait while the pointer or focus is on a notice.
  function syncHold(): void {
    if (pointerInside || focusInside) holdNotices()
    else releaseNotices()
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
    focusInside = true
    syncHold()
  }

  function onFocusOut(event: FocusEvent): void {
    if (stack?.contains(event.relatedTarget as Node | null)) return
    focusInside = false
    syncHold()
  }

  // A notice removed while it held focus takes the focus with it without a
  // focusout in some browsers, so the hold is checked again after each change.
  $effect(() => {
    void items.length
    void tick().then(() => {
      const inside = !!stack?.contains(document.activeElement)
      if (inside === focusInside) return
      focusInside = inside
      syncHold()
    })
  })

  async function dismiss(item: Item, event: MouseEvent): Promise<void> {
    const notice = (event.currentTarget as HTMLElement).closest('li')
    const hadFocus = !!notice?.contains(document.activeElement)
    const remaining = items.filter((other) => !other.leaving)
    const at = remaining.indexOf(item)
    const next = remaining[at + 1] ?? remaining[at - 1]
    item.dismiss()
    if (!hadFocus) return
    await tick()
    const button = next
      ? stack?.querySelector<HTMLButtonElement>(
          `[data-key="${next.key}"] .notice-dismiss`,
        )
      : null
    if (button) button.focus()
    else if (returnFocus?.isConnected) returnFocus.focus()
  }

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
            <span class="notice-count">×{item.count}</span>
          {/if}
        </p>
        <button
          type="button"
          class="icon-button borderless notice-dismiss"
          aria-label="Dismiss"
          onclick={(event) => void dismiss(item, event)}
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
