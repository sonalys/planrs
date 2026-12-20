<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import ViewLayout from '@/lib/components/common/ViewLayout.svelte'
  import NotificationCard from '@/lib/components/navigation/NotificationCard.svelte'
  import type {
    NotificationFilter,
    UserNotification,
  } from '@/lib/models/workspace/notifications'

  export interface PushNotificationsControl {
    supported: boolean
    iosRequiresInstall: boolean
    serverEnabled: boolean | null
    permission: NotificationPermission | 'unsupported'
    subscribed: boolean
    busy: boolean
    testBusy: boolean
    notice: string
    error: string
    onEnable: () => void
    onDisable: () => void
    onSendTest: () => void
  }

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
    onMarkAllRead: () => unknown
    onRefresh: () => void
    onLoadMore: () => void
    pushNotifications?: PushNotificationsControl | null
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
    pushNotifications = null,
  }: Props = $props()

  const uid = $props.id()
  const pushHeadingId = `${uid}-push-title`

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
  let markingAllRead = $state(false)

  const filteredItems = $derived.by(() => {
    if (activeFilter === 'all') return items
    if (activeFilter === 'unread') return items.filter((item) => isUnread(item))
    return items.filter((item) => item.kind === activeFilter)
  })

  const paginated = $derived(hasMore || unreadCount > items.length)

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

  function filterCountLabel(id: NotificationFilter): string | null {
    if (id === 'all') {
      const floor = Math.max(items.length, unreadCount)
      if (floor === 0) return null
      return paginated ? `${floor}+` : String(floor)
    }
    const count = filterCounts[id]
    return count > 0 ? String(count) : null
  }

  const subtitleText = $derived.by(() => {
    const total = items.length
    if (paginated) {
      if (total === 0 && unreadCount > 0) return `${unreadCount} unread`
      return unreadCount > 0
        ? `${total} loaded · ${unreadCount} unread`
        : `${total} loaded · All caught up`
    }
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

  async function handleMarkAllRead(): Promise<void> {
    if (markingAllRead || unreadCount === 0) return
    markingAllRead = true
    try {
      await onMarkAllRead()
      announcement = 'Marked all notifications as read.'
    } catch {
      announcement = 'Could not mark notifications as read.'
    } finally {
      markingAllRead = false
    }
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
      disabled={unreadCount === 0 || markingAllRead}
      onclick={handleMarkAllRead}
    >
      <Icon name="check" size={13} />
      Mark all as read
    </button>
  {/snippet}

  <div class="visually-hidden" aria-live="polite" aria-atomic="true">
    {announcement}
  </div>

  {#if pushNotifications && (pushNotifications.supported || pushNotifications.iosRequiresInstall)}
    <section
      class="card notifications-push-card"
      aria-labelledby={pushHeadingId}
    >
      <div class="notifications-push-head">
        <div class="notifications-push-copy">
          <h2 id={pushHeadingId}>Push notifications</h2>
          <p class="muted small">
            {#if pushNotifications.iosRequiresInstall}
              Add planrs to your Home Screen to enable notifications on iOS.
            {:else if pushNotifications.serverEnabled === false}
              Push notifications are disabled on this server.
            {:else if pushNotifications.permission === 'denied'}
              Notifications are blocked in your browser settings for this site.
            {:else if pushNotifications.subscribed}
              This device receives notifications for mentions, replies, automations, and due recurring tasks.
            {:else}
              Get notified on this device even when planrs is in the background.
            {/if}
          </p>
        </div>
        {#if pushNotifications.supported && pushNotifications.serverEnabled !== false && pushNotifications.permission !== 'denied'}
          {#if pushNotifications.subscribed}
            <div class="notifications-push-actions">
              <button
                type="button"
                class="secondary small"
                onclick={pushNotifications.onSendTest}
                disabled={pushNotifications.busy || pushNotifications.testBusy}
              >
                {pushNotifications.testBusy ? 'Sending…' : 'Send test'}
              </button>
              <button
                type="button"
                class="secondary small"
                onclick={pushNotifications.onDisable}
                disabled={pushNotifications.busy || pushNotifications.testBusy}
              >
                {pushNotifications.busy ? 'Updating…' : 'Disable'}
              </button>
            </div>
          {:else}
            <button
              type="button"
              class="secondary small"
              onclick={pushNotifications.onEnable}
              disabled={pushNotifications.busy}
            >
              {pushNotifications.busy ? 'Enabling…' : 'Enable'}
            </button>
          {/if}
        {/if}
      </div>
      {#if pushNotifications.notice}
        <p class="notifications-push-notice small" role="status">
          {pushNotifications.notice}
        </p>
      {/if}
      {#if pushNotifications.error}
        <p class="error small" role="alert">{pushNotifications.error}</p>
      {/if}
    </section>
  {/if}

  <div
    class="notifications-filters"
    role="group"
    aria-label="Filter notifications"
  >
    {#each FILTER_OPTIONS as option (option.id)}
      {@const countLabel = filterCountLabel(option.id)}
      <button
        type="button"
        class="notifications-filter-chip"
        class:active={activeFilter === option.id}
        aria-pressed={activeFilter === option.id}
        onclick={() => selectFilter(option.id)}
      >
        <span>{option.label}</span>
        {#if countLabel !== null}
          <span class="notifications-filter-count">{countLabel}</span>
        {/if}
      </button>
    {/each}
  </div>

  {#if error}
    <div class="error notifications-feed-error" role="alert">
      <span>{error}</span>
      <button
        type="button"
        class="secondary small"
        disabled={loading}
        onclick={handleRefresh}
      >
        Retry
      </button>
    </div>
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
