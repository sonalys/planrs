<script lang="ts">
  import Banners from '../lib/components/common/Banners.svelte'

  interface Props {
    initialBoot?: string
    initialEditor?: string
    initialNotice?: string
    noticeTone?: 'success' | 'warning' | 'error'
  }

  let {
    initialBoot = '',
    initialEditor = '',
    initialNotice = '',
    noticeTone = 'success',
  }: Props = $props()

  // The harness only needs the initial values; the component owns the updates.
  // svelte-ignore state_referenced_locally
  let bootError = $state(initialBoot)
  // svelte-ignore state_referenced_locally
  let editorError = $state(initialEditor)
  // svelte-ignore state_referenced_locally
  let editorNotice = $state(initialNotice)
</script>

<Banners bind:bootError bind:editorError {editorNotice} {noticeTone} />

<p data-testid="boot-error">{bootError}</p>
<p data-testid="editor-error">{editorError}</p>
