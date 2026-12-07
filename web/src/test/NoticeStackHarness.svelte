<script lang="ts">
  import NoticeStack from '@/lib/components/common/NoticeStack.svelte'

  interface Props {
    initialBootError?: string
    initialUpdateAvailable?: boolean
    onUpdate?: () => void
  }

  let {
    initialBootError = '',
    initialUpdateAvailable = false,
    onUpdate,
  }: Props = $props()

  // svelte-ignore state_referenced_locally
  let bootError = $state(initialBootError)
  // svelte-ignore state_referenced_locally
  let updateAvailable = $state(initialUpdateAvailable)
</script>

<input aria-label="Page title" />
<NoticeStack
  bind:bootError
  {updateAvailable}
  {onUpdate}
  onDismissUpdate={() => (updateAvailable = false)}
/>
<p data-testid="boot-error">{bootError}</p>
<p data-testid="update-available">{updateAvailable ? 'yes' : 'no'}</p>
