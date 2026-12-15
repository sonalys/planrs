<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import { avatarColor } from "@/lib/utils/avatar";
  import type { UserId } from "@/lib/models/ids";
  import type { WhoAmI } from "@/lib/models/types";
  import type { SettingsTab } from "@/lib/navigation/router";

  interface Props {
    session: WhoAmI | null;
    displayUsername: () => string;
    openUserProfile: (userId: UserId | null | undefined) => void;
    openSettings: (tab: SettingsTab) => void;
  }

  let { session, displayUsername, openUserProfile, openSettings }: Props =
    $props();
</script>

<div class="sidebar-account">
  <div class="sidebar-user-row">
    <button
      type="button"
      class="sidebar-user"
      title={session ? "Your profile and account" : undefined}
      disabled={!session}
      onclick={() => openUserProfile(session?.user_id)}
    >
      <span
        class="avatar"
        aria-hidden="true"
        style:background={session ? avatarColor(session.user_id) : null}
        style:color={session ? "#fff" : null}
      >
        <MemberAvatar
          name={displayUsername()}
          avatarUrl={session?.avatar_url}
        />
      </span>
      <span class="sidebar-user-name">
        {displayUsername()}
      </span>
    </button>
    {#if session}
      <button
        type="button"
        class="sidebar-icon-action sidebar-settings-action"
        title="Settings"
        aria-label="Settings"
        onclick={() => openSettings("user")}
      >
        <Icon name="settings" size={15} />
      </button>
    {/if}
  </div>
</div>
