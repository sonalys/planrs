<script lang="ts">
  import NoticeStack from '@/lib/components/common/NoticeStack.svelte'

  interface Props {
    initialBootError?: string
  }

  let { initialBootError = '' }: Props = $props()

  // svelte-ignore state_referenced_locally
  let bootError = $state(initialBootError)
</script>

<input aria-label="Page title" />
<NoticeStack bind:bootError />
<p data-testid="boot-error">{bootError}</p>
