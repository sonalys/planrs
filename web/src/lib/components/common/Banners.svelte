<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'

  interface Props {
    bootError: string
    editorError: string
    editorNotice: string
    noticeTone: 'success' | 'warning' | 'error'
  }

  let {
    bootError = $bindable(),
    editorError = $bindable(),
    editorNotice,
    noticeTone,
  }: Props = $props()
</script>

<div class="banner-stack" aria-live="polite">
  {#if bootError}
    <div class="banner error-banner">
      {bootError}
      <button class="banner-close" onclick={() => (bootError = '')}>
        <Icon name="close" size={12} />
      </button>
    </div>
  {/if}
  {#if editorError}
    <div class="banner error-banner">
      {editorError}
      <button class="banner-close" onclick={() => (editorError = '')}>
        <Icon name="close" size={12} />
      </button>
    </div>
  {/if}
  {#if editorNotice}
    <div
      class="banner notice-banner"
      class:warning={noticeTone === 'warning'}
      class:error={noticeTone === 'error'}
    >
      {editorNotice}
    </div>
  {/if}
</div>
