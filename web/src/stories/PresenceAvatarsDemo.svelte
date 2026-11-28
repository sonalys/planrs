<script lang="ts">
  import type { UserId } from '../lib/models/ids'
  import PresenceAvatars from '../lib/components/common/PresenceAvatars.svelte'

  interface Props {
    users: Array<{
      clientId: number
      name: string
      color: string
      id?: UserId
    }>
    slotWidth?: number
    onopenuser?: (id: UserId) => void
  }

  let { users, slotWidth = 240, onopenuser }: Props = $props()
</script>

<div class="presence-demo">
  <div class="presence-demo-topbar">
    <span class="presence-demo-path">
      Projects
      <span class="presence-demo-separator">/</span>
      <strong>Release tracker</strong>
    </span>
    <span class="presence-demo-spacer"></span>
    <div class="presence-demo-slot" style={`width: ${slotWidth}px`}>
      <PresenceAvatars {users} {onopenuser} />
    </div>
    <span class="presence-demo-actions" aria-hidden="true">
      <span>↗</span>
      <span>⋯</span>
    </span>
  </div>
  <p class="presence-demo-caption">
    Avatar area is constrained to {slotWidth}px to mirror the document top bar.
  </p>
</div>

<style>
  .presence-demo {
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: min(620px, 90vw);
  }

  .presence-demo-topbar {
    display: flex;
    align-items: center;
    gap: 12px;
    height: 44px;
    padding: 0 14px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--page);
    box-shadow: var(--shadow);
  }

  .presence-demo-path {
    overflow: hidden;
    color: var(--muted);
    font-size: 13px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .presence-demo-path strong {
    color: var(--text);
    font-weight: 500;
  }

  .presence-demo-separator {
    padding: 0 4px;
    opacity: 0.5;
  }

  .presence-demo-spacer {
    flex: 1 1 auto;
  }

  .presence-demo-slot {
    flex: none;
    min-width: 0;
  }

  .presence-demo-actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 10px;
    color: var(--muted);
    font-size: 14px;
  }

  .presence-demo-caption {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
  }
</style>
