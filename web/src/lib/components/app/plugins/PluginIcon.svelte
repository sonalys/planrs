<script lang="ts">
  /*
   * FR-PLUGIN-081 (DR-0084): renders a plugin's bundled data-URI icon inside an
   * <img> (never external URLs), falling back to planrs's generic default
   * `plugin` icon when no icon is provided or decoding fails.
   */
  import Icon from '@/lib/components/common/Icon.svelte'
  import { isSafeBundledIcon } from '@/lib/app/plugins/plugins.svelte'

  interface Props {
    icon?: string | null
    size?: 'sm' | 'md' | 'lg'
  }

  let { icon = null, size = 'md' }: Props = $props()

  let brokenFor = $state<string | null>(null)
  const safeSrc = $derived(
    isSafeBundledIcon(icon) && brokenFor !== icon ? icon.trim() : null,
  )
  const iconPx = $derived(size === 'sm' ? 18 : size === 'lg' ? 28 : 22)
</script>

<span class="plugin-icon-frame" data-size={size} data-fallback={safeSrc ? 'false' : 'true'}>
  {#if safeSrc}
    <img
      src={safeSrc}
      alt=""
      width={iconPx}
      height={iconPx}
      decoding="async"
      onerror={() => {
        brokenFor = icon ?? null
      }}
    />
  {:else}
    <Icon name="plugin" size={iconPx} />
  {/if}
</span>

<style>
  .plugin-icon-frame {
    display: inline-grid;
    place-items: center;
    flex: none;
    inline-size: 2.75rem;
    block-size: 2.75rem;
    border-radius: var(--radius-lg, 10px);
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--muted);
    overflow: hidden;
  }

  .plugin-icon-frame[data-size='sm'] {
    inline-size: 2rem;
    block-size: 2rem;
    border-radius: var(--radius-md, 7px);
  }

  .plugin-icon-frame[data-size='lg'] {
    inline-size: 3.25rem;
    block-size: 3.25rem;
    border-radius: var(--radius-xl, 12px);
  }

  .plugin-icon-frame[data-fallback='true'] {
    background: color-mix(in oklab, var(--accent) 10%, var(--bg));
    color: var(--accent);
  }

  .plugin-icon-frame img {
    display: block;
    inline-size: 100%;
    block-size: 100%;
    object-fit: cover;
  }
</style>
