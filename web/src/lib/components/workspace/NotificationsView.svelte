<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import ViewLayout from '@/lib/components/common/ViewLayout.svelte'
  import NotificationCard from '@/lib/components/navigation/NotificationCard.svelte'
  import type {
    NotificationFilter,
    UserNotification,
  } from '@/lib/models/workspace/notifications'

  interface Props {
    items: readonly UserNotification[]
    unreadCount: number
    loading: boolean
    loadingMore: boolean
    hasMore: boolean
    error: string
    cursorSyncPending: boolean
    isUnread: (notification: UserNotification) => boolean
    onSelect: (notification: UserNotification) => void
    onMarkRead?: (notification: UserNotification) => void
    onMarkAllRead: () => void
    onRefresh: () => void
    onLoadMore: () => void
    mobileAlertsAvailable?: boolean
    mobileAlertsBusy?: boolean
    onEnableMobileAlerts?: () => void
  }

  let {
    items,
    unreadCount,
    loading,
    loadingMore,
    hasMore,
    error,
    cursorSyncPending,
    isUnread,
    onSelect,
    onMarkRead,
    onMarkAllRead,
    onRefresh,
    onLoadMore,
    mobileAlertsAvailable = false,
    mobileAlertsBusy = false,
    onEnableMobileAlerts,
  }: Props = $props()

  const FILTER_OPTIONS: ReadonlyArray<{
    id: NotificationFilter
    label: string
  }> = [
    { id: 'all', label: 'All' },
    { id: 'unread', label: 'Unread' },
    { id: 'mention', label: 'Mentions' },
    { id: 'comment_reply', label: 'Replies' },
    { id: 'recurring_task_due', label: 'Tasks' },
    { id: 'automation', label: 'Automations' },
  ]

  let activeFilter = $state<NotificationFilter>('all')
  let announcement = $state('')

  const filteredItems = $derived.by(() => {
    if (activeFilter === 'all') return items
    if (activeFilter === 'unread') return items.filter((item) => isUnread(item))
    return items.filter((item) => item.kind === activeFilter)
  })

  const filterCounts = $derived.by(() => {
    const counts: Record<NotificationFilter, number> = {
      all: items.length,
      unread: unreadCount,
      mention: 0,
      comment_reply: 0,
      recurring_task_due: 0,
      automation: 0,
    }
    for (const item of items) {
      counts[item.kind] += 1
    }
    return counts
  })

  const subtitleText = $derived.by(() => {
    const total = items.length
    const noun = total === 1 ? 'notification' : 'notifications'
    return unreadCount > 0
      ? `${total} ${noun} · ${unreadCount} unread`
      : `${total} ${noun} · All caught up`
  })

  function selectFilter(next: NotificationFilter): void {
    activeFilter = next
    const label =
      FILTER_OPTIONS.find((option) => option.id === next)?.label ?? next
    announcement = `Showing ${label.toLowerCase()} notifications.`
  }

  function handleMarkAllRead(): void {
    onMarkAllRead()
    announcement = 'Marked all notifications as read.'
  }

  function handleRefresh(): void {
    onRefresh()
    announcement = 'Refreshing notifications.'
  }
</script>

<ViewLayout
  width="standard"
  title="Notifications"
  subtitle={subtitleText}
  focusHeading
>
  {#snippet headerActions()}
    {#if cursorSyncPending}
      <span
        class="notifications-sync-pill"
        title="Read cursor will sync when back online"
      >
        <Icon name="offline" size={13} />
        Sync pending
      </span>
    {/if}
    {#if mobileAlertsAvailable && onEnableMobileAlerts}
      <button
        type="button"
        class="secondary small button-with-icon"
        disabled={mobileAlertsBusy}
        onclick={onEnableMobileAlerts}
      >
        <Icon name="bell" size={13} />
        {mobileAlertsBusy ? 'Enabling…' : 'Enable mobile alerts'}
      </button>
    {/if}
    <button
      type="button"
      class="secondary small button-with-icon"
      disabled={loading}
      onclick={handleRefresh}
    >
      <Icon name="refresh" size={13} />
      Refresh
    </button>
    <button
      type="button"
      class="secondary small button-with-icon"
      disabled={unreadCount === 0}
      onclick={handleMarkAllRead}
    >
      <Icon name="check" size={13} />
      Mark all as read
    </button>
  {/snippet}

  <div class="visually-hidden" aria-live="polite" aria-atomic="true">
    {announcement}
  </div>

  <div
    class="notifications-filters"
    role="group"
    aria-label="Filter notifications"
  >
    {#each FILTER_OPTIONS as option (option.id)}
      {@const count = filterCounts[option.id]}
      <button
        type="button"
        class="notifications-filter-chip"
        class:active={activeFilter === option.id}
        aria-pressed={activeFilter === option.id}
        onclick={() => selectFilter(option.id)}
      >
        <span>{option.label}</span>
        {#if count > 0}
          <span class="notifications-filter-count">{count}</span>
        {/if}
      </button>
    {/each}
  </div>

  {#if error}
    <div class="error" role="alert">{error}</div>
  {/if}

  {#if loading && items.length === 0}
    <div class="notifications-empty muted">Loading notifications…</div>
  {:else if filteredItems.length === 0}
    <div class="notifications-empty muted">
      {activeFilter === 'all'
        ? 'No notifications yet.'
        : 'No notifications match this filter.'}
    </div>
  {:else}
    <ul class="notifications-page-list" role="list">
      {#each filteredItems as notification (notification.id)}
        <NotificationCard
          {notification}
          unread={isUnread(notification)}
          {onSelect}
          {onMarkRead}
        />
      {/each}
    </ul>
  {/if}

  {#if hasMore}
    <div class="notifications-load-more">
      <button
        type="button"
        class="secondary"
        disabled={loadingMore}
        onclick={onLoadMore}
      >
        {loadingMore ? 'Loading older notifications…' : 'Load older notifications'}
      </button>
    </div>
  {/if}
</ViewLayout>
