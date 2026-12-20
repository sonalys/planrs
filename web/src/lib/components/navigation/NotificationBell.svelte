<script lang="ts">
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { UserNotification } from '@/lib/models/workspace/notifications'
  import NotificationCard from './NotificationCard.svelte'

  interface Props {
    items: readonly UserNotification[]
    unreadCount: number
    open: boolean
    pageOpen?: boolean
    loading: boolean
    error: string
    isUnread: (notification: UserNotification) => boolean
    onToggle: () => void
    onClose: () => void
    onSelect: (notification: UserNotification) => void
    onMarkRead?: (notification: UserNotification) => void
    onMarkAllRead: () => void
    onOpenAll: () => void
  }

  let {
    items,
    unreadCount,
    open,
    pageOpen = false,
    loading,
    error,
    isUnread,
    onToggle,
    onClose,
    onSelect,
    onMarkRead,
    onMarkAllRead,
    onOpenAll,
  }: Props = $props()

  const MAX_POPOVER_ITEMS = 8
  const uid = $props.id()
  const panelId = `${uid}-notifications-popover`

  let triggerEl = $state<HTMLButtonElement | null>(null)

  const visibleItems = $derived(
    items.filter((item) => isUnread(item)).slice(0, MAX_POPOVER_ITEMS),
  )
  const badgeText = $derived(unreadCount > 99 ? '99+' : String(unreadCount))
  const triggerLabel = $derived(
    unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications',
  )
</script>

<button
  bind:this={triggerEl}
  type="button"
  class="sidebar-icon-action sidebar-bell-action"
  class:active={open || pageOpen}
  class:has-unread={unreadCount > 0}
  title={triggerLabel}
  aria-label={triggerLabel}
  aria-expanded={open}
  aria-controls={open ? panelId : undefined}
  onclick={onToggle}
>
  <Icon name="bell" size={15} />
  {#if unreadCount > 0}
    <span class="notification-bell-badge" aria-hidden="true">{badgeText}</span>
  {/if}
</button>

{#if open}
  <FloatingMenu
    id={panelId}
    class="notification-popover"
    anchor={triggerEl}
    placement="bottom-start"
    gap={8}
    mode="panel"
    initialFocus="container"
    restoreFocus="escape"
    ariaLabel="Notifications"
    onclose={onClose}
  >
    <div class="notification-popover-shell">
      <div class="notification-popover-header">
        <span class="notification-popover-title">
          Notifications
          {#if unreadCount > 0}
            <span class="notification-popover-count">{unreadCount}</span>
          {/if}
        </span>
        <button
          type="button"
          class="notification-text-action"
          disabled={unreadCount === 0}
          onclick={onMarkAllRead}
        >
          Mark all read
        </button>
      </div>

      <div class="notification-popover-body">
        {#if error}
          <p class="notification-popover-error" role="alert">{error}</p>
        {/if}
        {#if loading && items.length === 0}
          <p class="notification-popover-empty muted small">
            Loading notifications…
          </p>
        {:else if visibleItems.length === 0}
          <p class="notification-popover-empty muted small">
            {unreadCount > 0
              ? 'Open all notifications to view unread items.'
              : items.length === 0
                ? 'No notifications yet.'
                : 'No unread notifications.'}
          </p>
        {:else}
          <ul class="notification-card-list" role="list">
            {#each visibleItems as notification (notification.id)}
              <NotificationCard
                {notification}
                unread={isUnread(notification)}
                compact
                {onSelect}
                {onMarkRead}
              />
            {/each}
          </ul>
          {#if unreadCount > visibleItems.length}
            <p class="notification-popover-more muted small">
              Showing {visibleItems.length} of {unreadCount} unread — view all to see more.
            </p>
          {/if}
        {/if}
      </div>

      <div class="notification-popover-footer">
        <button
          type="button"
          class="notification-view-all"
          onclick={onOpenAll}
        >
          View all notifications
        </button>
      </div>
    </div>
  </FloatingMenu>
{/if}
