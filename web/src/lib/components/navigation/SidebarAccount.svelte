<script lang="ts">
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import { avatarColor } from "@/lib/utils/avatar";
  import type { UserId } from "@/lib/models/ids";
  import type { WhoAmI } from "@/lib/models/types";

  interface Props {
    session: WhoAmI | null;
    displayUsername: () => string;
    openUserProfile: (userId: UserId | null | undefined) => void;
  }

  let { session, displayUsername, openUserProfile }: Props = $props();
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
  </div>
</div>
