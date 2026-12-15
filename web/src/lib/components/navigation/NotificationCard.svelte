<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { IconName } from '@/lib/components/common/icons'
  import {
    formatCommentFullTime,
    formatCommentTime,
  } from '@/lib/models/page/comments'
  import type {
    NotificationKind,
    UserNotification,
  } from '@/lib/models/workspace/notifications'

  interface Props {
    notification: UserNotification
    unread: boolean
    compact?: boolean
    onSelect: (notification: UserNotification) => void
    onMarkRead?: (notification: UserNotification) => void
  }

  let {
    notification,
    unread,
    compact = false,
    onSelect,
    onMarkRead,
  }: Props = $props()

  const KIND_META: Record<
    NotificationKind,
    { label: string; icon: IconName }
  > = {
    mention: { label: 'Mention', icon: 'user' },
    comment_reply: { label: 'Reply', icon: 'reply' },
    recurring_task_due: { label: 'Task due', icon: 'clock' },
    automation: { label: 'Automation', icon: 'bolt' },
  }

  const meta = $derived(KIND_META[notification.kind])
  const relativeTime = $derived(formatCommentTime(notification.created_at))
  const fullTime = $derived(formatCommentFullTime(notification.created_at))
  const actionLabel = $derived(notification.action.label?.trim() || '')
</script>

<li class="notification-card-item" class:unread class:compact>
  <button
    type="button"
    class="notification-card"
    class:unread
    class:compact
    data-notification-id={notification.id}
    data-notification-kind={notification.kind}
    onclick={() => onSelect(notification)}
  >
    <span class={`notification-card-icon kind-${notification.kind}`}>
      <Icon name={meta.icon} size={14} />
    </span>
    <span class="notification-card-content">
      <span class="notification-card-top">
        <span class="notification-card-title">
          {#if unread}
            <span class="visually-hidden">Unread: </span>
          {/if}
          {notification.title}
        </span>
        <span class="notification-card-meta">
          {#if relativeTime}
            <time
              class="notification-card-time"
              datetime={notification.created_at}
              title={fullTime || undefined}
            >
              {relativeTime}
            </time>
          {/if}
          {#if unread}
            <span class="notification-unread-dot" aria-hidden="true"></span>
          {/if}
        </span>
      </span>
      {#if notification.body}
        <span class="notification-card-body">{notification.body}</span>
      {/if}
      <span class="notification-card-tags">
        <span class={`notification-kind-pill kind-${notification.kind}`}>
          {meta.label}
        </span>
        {#if actionLabel}
          <span class="notification-card-cta">
            {actionLabel}
            <Icon name="chevron-right" size={12} />
          </span>
        {/if}
      </span>
    </span>
  </button>
  {#if unread && onMarkRead}
    <button
      type="button"
      class="notification-mark-read-btn"
      title="Mark as read"
      aria-label={`Mark "${notification.title}" as read`}
      onclick={(event) => {
        event.stopPropagation()
        onMarkRead(notification)
      }}
    >
      <Icon name="check" size={14} />
    </button>
  {/if}
</li>
