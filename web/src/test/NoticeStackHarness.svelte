<script lang="ts">
  import NoticeStack from "@/lib/components/app/NoticeStack.svelte";

  interface Props {
    initialBootError?: string;
    initialUpdateAvailable?: boolean;
    onUpdate?: () => void;
    initialAndroidUpdateAvailable?: boolean;
    androidUpdateMessage?: string;
    androidUpdateActionLabel?: string;
    androidUpdateActionDisabled?: boolean;
    onAndroidUpdate?: () => void;
    initialNotificationPromptAvailable?: boolean;
    onEnableNotifications?: () => void;
  }

  let {
    initialBootError = "",
    initialUpdateAvailable = false,
    onUpdate,
    initialAndroidUpdateAvailable = false,
    androidUpdateMessage = "",
    androidUpdateActionLabel = "Update",
    androidUpdateActionDisabled = false,
    onAndroidUpdate,
    initialNotificationPromptAvailable = false,
    onEnableNotifications,
  }: Props = $props();
  // svelte-ignore state_referenced_locally
  let bootError = $state(initialBootError);
  // svelte-ignore state_referenced_locally
  let updateAvailable = $state(initialUpdateAvailable);
  // svelte-ignore state_referenced_locally
  let androidUpdateAvailable = $state(initialAndroidUpdateAvailable);
  // svelte-ignore state_referenced_locally
  let notificationPromptAvailable = $state(initialNotificationPromptAvailable);
</script>

<input aria-label="Page title" />
<NoticeStack
  bind:bootError
  {updateAvailable}
  {onUpdate}
  onDismissUpdate={() => (updateAvailable = false)}
  {androidUpdateAvailable}
  {androidUpdateMessage}
  {androidUpdateActionLabel}
  {androidUpdateActionDisabled}
  {onAndroidUpdate}
  onDismissAndroidUpdate={() => (androidUpdateAvailable = false)}
  {notificationPromptAvailable}
  {onEnableNotifications}
  onDismissNotificationPrompt={() => (notificationPromptAvailable = false)}
/>
<p data-testid="boot-error">{bootError}</p>
<p data-testid="update-available">{updateAvailable ? "yes" : "no"}</p>
<p data-testid="android-update-available">
  {androidUpdateAvailable ? "yes" : "no"}
</p>
<p data-testid="notification-prompt">
  {notificationPromptAvailable ? "yes" : "no"}
</p>
