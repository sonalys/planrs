<script lang="ts">
  /*
   * FR-PLUGIN-064: an installation's log, newest last, filtered by level,
   * with earlier lines on request and new lines added while it is open.
   * New lines are said at most once in a while, in one polite status, never
   * line by line.
   */
  import { onMount, tick } from 'svelte'
  import Select, { type SelectOption } from '@/lib/components/forms/Select.svelte'
  import { PluginLogFeed } from '@/lib/app/plugins/plugins.svelte'

  const LEVEL_OPTIONS: SelectOption[] = [
    { value: '', label: 'All' },
    { value: 'error', label: 'Errors' },
    { value: 'warn', label: 'Warnings and up' },
    { value: 'info', label: 'Info and up' },
    { value: 'debug', label: 'Debug and up' },
  ]

  interface Props {
    installationId: string
    /** How the heading names it: its alias. */
    alias: string
  }

  let { installationId, alias }: Props = $props()

  const uid = $props.id()
  // svelte-ignore state_referenced_locally
  const feed = new PluginLogFeed(installationId)
  let follow = $state(true)
  let status = $state('')
  let list = $state<HTMLElement | null>(null)

  const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' })

  function timeText(at: string): string {
    const date = new Date(at)
    return Number.isNaN(date.getTime()) ? at : when.format(date)
  }

  onMount(() => {
    void feed.start()
    return () => feed.stop()
  })

  /** How long new lines are gathered before they are said. */
  const ANNOUNCE_AFTER_MS = 2000
  let announceTimer: ReturnType<typeof setTimeout> | null = null
  $effect(() => {
    if (feed.added === 0 || announceTimer !== null) return
    announceTimer = setTimeout(() => {
      announceTimer = null
      const count = feed.added
      feed.added = 0
      if (count > 0) status = count === 1 ? '1 new line' : `${count} new lines`
    }, ANNOUNCE_AFTER_MS)
    return () => {
      if (announceTimer !== null) clearTimeout(announceTimer)
      announceTimer = null
    }
  })

  // Follow new lines: keep the view at the end as lines come.
  $effect(() => {
    void feed.lines.length
    if (!follow) return
    void tick().then(() => {
      if (list) list.scrollTop = list.scrollHeight
    })
  })

  async function loadEarlier(): Promise<void> {
    const before = list ? list.scrollHeight - list.scrollTop : 0
    await feed.loadEarlier()
    await tick()
    // Keep the lines that were shown where they were.
    if (list) list.scrollTop = list.scrollHeight - before
  }
</script>

<section class="plugin-log" aria-labelledby={`${uid}-title`}>
  <div class="plugin-log-head">
    <h4 id={`${uid}-title`}>Log of {alias}</h4>
    <div class="plugin-log-level-filter">
      <label for={`${uid}-level`}>Level</label>
      <Select
        id={`${uid}-level`}
        value={feed.level}
        ariaLabel="Level"
        options={LEVEL_OPTIONS}
        onchange={(next) => void feed.setLevel(next)}
      />
    </div>
    <div class="plugin-log-follow">
      <input id={`${uid}-follow`} type="checkbox" bind:checked={follow} />
      <label for={`${uid}-follow`}>Follow new lines</label>
    </div>
  </div>

  {#if feed.error}
    <p class="error small" role="alert">{feed.error}</p>
  {/if}

  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="plugin-log-lines"
    bind:this={list}
    tabindex="0"
    role="region"
    aria-label={`Lines of ${alias}'s log`}
  >
    {#if feed.hasEarlier}
      <button
        type="button"
        class="secondary small"
        disabled={feed.loadingEarlier}
        onclick={() => void loadEarlier()}
      >
        {feed.loadingEarlier ? 'Loading' : 'Load earlier lines'}
      </button>
    {/if}
    {#if feed.loading && feed.lines.length === 0}
      <p class="muted small">Loading the log</p>
    {:else if feed.lines.length === 0}
      <p class="muted small">No lines{feed.level ? ' at this level' : ''}.</p>
    {:else}
      <ol class="plugin-log-list">
        {#each feed.lines as line (line.id)}
          <li class="plugin-log-line" data-level={line.level}>
            <time datetime={line.at}>{timeText(line.at)}</time>
            <span class="plugin-log-level">{line.level}</span>
            <span class="plugin-log-source">{line.source === 'host' ? 'server' : 'plugin'}</span>
            <span class="plugin-log-message">{line.message}</span>
          </li>
        {/each}
      </ol>
    {/if}
  </div>
  <p class="visually-hidden" role="status">{status}</p>
</section>

<style>
  .plugin-log {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .plugin-log-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .plugin-log-head h4 {
    margin: 0;
    margin-inline-end: auto;
  }

  .plugin-log-level-filter {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .plugin-log-follow {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .plugin-log-lines {
    max-block-size: 20rem;
    overflow: auto;
    overscroll-behavior: contain;
    font-family: var(--mono);
    font-size: 0.8rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 6px);
    background: var(--bg);
    padding: 0.5rem;
  }

  .plugin-log-list {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .plugin-log-line {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding-block: 0.1rem;
  }

  .plugin-log-level {
    font-weight: 600;
    text-transform: uppercase;
  }

  .plugin-log-line[data-level='error'] .plugin-log-level {
    color: var(--bad);
  }

  .plugin-log-source {
    opacity: 0.75;
  }

  .plugin-log-message {
    flex: 1 1 20rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
