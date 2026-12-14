<script lang="ts">
  import NoticeStack from "@/lib/components/app/NoticeStack.svelte";

  interface Props {
    initialBootError?: string;
    initialUpdateAvailable?: boolean;
    onUpdate?: () => void;
  }

  let {
    initialBootError = "",
    initialUpdateAvailable = false,
    onUpdate,
  }: Props = $props();
  let bootError = $state(initialBootError);
  let updateAvailable = $state(initialUpdateAvailable);
</script>

<input aria-label="Page title" />
<NoticeStack
  bind:bootError
  {updateAvailable}
  {onUpdate}
  onDismissUpdate={() => (updateAvailable = false)}
/>
<p data-testid="boot-error">{bootError}</p>
<p data-testid="update-available">{updateAvailable ? "yes" : "no"}</p>
