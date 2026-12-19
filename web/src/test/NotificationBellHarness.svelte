<script lang="ts">
  import NotificationBell from "@/lib/components/navigation/NotificationBell.svelte";
  import type { UserNotification } from "@/lib/models/workspace/notifications";

  interface Props {
    items: UserNotification[];
    unreadCount: number;
    mobileOpen: boolean;
    onSelect: (item: UserNotification) => void;
  }

  let { items, unreadCount, mobileOpen, onSelect }: Props = $props();
  let open = $state(false);
</script>

<aside class="sidebar" class:mobile-open={mobileOpen}>
  <div class="sidebar-top">
    <div class="sidebar-brand">
      <div class="sidebar-brand-actions">
        <NotificationBell
          {items}
          {unreadCount}
          {open}
          loading={false}
          error=""
          isUnread={() => true}
          onToggle={() => {
            open = !open;
          }}
          onClose={() => {
            open = false;
          }}
          {onSelect}
          onMarkAllRead={() => {}}
          onOpenAll={() => {}}
        />
      </div>
    </div>
  </div>
</aside>
