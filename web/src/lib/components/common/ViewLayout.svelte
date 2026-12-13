<script lang="ts">
  /*
   * Generic workspace view container (DR-0109, FR-NAV-022, FR-NAV-024,
   * FR-NAV-025): standardizes width presets, container-query responsive
   * padding, single semantic `<h1>` heading outline, single header/body
   * divider (`:has()` suppresses the header rule when a TabList immediately
   * follows), scoped `ViewBackHost` back-button slot + Escape unwinding,
   * live topbar chrome contributions, full-bleed mode, and centered empty
   * states.
   */
  import type { Snippet } from 'svelte'
  import {
    createViewBackHost,
    getViewChrome,
    setViewBackHost,
    type ViewBackAction,
  } from '@/lib/components/navigation/viewChrome.svelte'
  import BackButton from './BackButton.svelte'

  export type ViewLayoutMode = 'standard' | 'full-bleed' | 'centered'
  export type ViewLayoutWidth = 'narrow' | 'standard' | 'wide'

  interface Props {
    layout?: ViewLayoutMode
    width?: ViewLayoutWidth
    /** Plain-text view heading rendered in `<h1>` (or use `titleContent`). */
    title?: string
    /** Explicit ID for the `<h1>` heading (defaults to an auto-generated ID). */
    titleId?: string
    /** Optional `aria-label` on `<h1>` (e.g. when title contains an emoji button). */
    titleLabel?: string
    /** Plain-text subtitle below the heading (or use `subtitleContent`). */
    subtitle?: string
    /** Optional `aria-label` on the outer `<section>` (omit unless needed). */
    ariaLabel?: string
    /** Optional `aria-labelledby` on the outer `<section>`. */
    ariaLabelledBy?: string
    /** Move programmatic focus to `<h1>` when mounted or when `focusKey` changes. */
    focusHeading?: boolean
    /** Reactive key that re-runs `focusHeading` when its value changes. */
    focusKey?: unknown
    /** Bindable reference to the rendered `<h1>` element. */
    headingEl?: HTMLHeadingElement | null
    /** Base Back action for the view (overridable by nested `ViewBackHost` entries). */
    back?: ViewBackAction | null
    /** Live topbar right-side actions snippet while this view is mounted. */
    topbarActions?: Snippet
    /** Live topbar collaborator presence snippet while this view is mounted. */
    topbarPresence?: Snippet
    /** Leading visual beside the header copy (e.g. profile avatar). */
    leading?: Snippet
    /** Custom markup inside `<h1>` (e.g. folder emoji button + label). */
    titleContent?: Snippet
    /** Inline badge/chip rendered beside `<h1>`. */
    titleAside?: Snippet
    /** Custom subtitle/meta block below the title row. */
    subtitleContent?: Snippet
    /** Right-aligned header controls rendered beside the Back button. */
    headerActions?: Snippet
    /** Tab navigation bar rendered directly below the header. */
    tabs?: Snippet
    /** Optional footer bar rendered below the body. */
    footer?: Snippet
    /** Extra class applied to the root wrapper. */
    class?: string
    /** Extra class applied to the body wrapper (e.g. `settings-content`). */
    bodyClass?: string
    /** Optional ARIA role on the body wrapper (e.g. `tabpanel`). */
    bodyRole?: string
    /** Optional `aria-labelledby` on the body wrapper. */
    bodyAriaLabelledBy?: string
    children: Snippet
  }

  let {
    layout = 'standard',
    width = 'standard',
    title,
    titleId,
    titleLabel,
    subtitle,
    ariaLabel,
    ariaLabelledBy,
    focusHeading = false,
    focusKey,
    headingEl = $bindable<HTMLHeadingElement | null>(null),
    back = null,
    topbarActions,
    topbarPresence,
    leading,
    titleContent,
    titleAside,
    subtitleContent,
    headerActions,
    tabs,
    footer,
    class: className = '',
    bodyClass = '',
    bodyRole,
    bodyAriaLabelledBy,
    children,
  }: Props = $props()

  const uid = $props.id()
  const resolvedTitleId = $derived(titleId ?? `${uid}-title`)
  const viewChrome = getViewChrome()
  const backHost = createViewBackHost()
  setViewBackHost(backHost)

  const chromeActionsId = Symbol('view-layout:topbar-actions')
  const chromePresenceId = Symbol('view-layout:topbar-presence')
  const chromeEscapeId = Symbol('view-layout:escape-back')

  const effectiveBack = $derived<ViewBackAction | null>(
    backHost.activeOverride ?? back,
  )

  const hasHeader = $derived(
    Boolean(
      title ||
        titleContent ||
        subtitle ||
        subtitleContent ||
        leading ||
        headerActions ||
        effectiveBack,
    ),
  )

  $effect(() => {
    if (!viewChrome || !topbarActions) return
    return viewChrome.registerTopbarActions(chromeActionsId, topbarActions)
  })

  $effect(() => {
    if (!viewChrome || !topbarPresence) return
    return viewChrome.registerTopbarPresence(chromePresenceId, topbarPresence)
  })

  $effect(() => {
    if (!viewChrome || !effectiveBack) return
    const escapeEnabled = effectiveBack.escape ?? back?.escape ?? false
    if (!escapeEnabled) return
    return viewChrome.registerEscapeBack(chromeEscapeId, effectiveBack)
  })

  $effect(() => {
    void focusKey
    if (layout === 'standard' && focusHeading && headingEl) {
      headingEl.focus()
    }
  })
</script>

{#if layout === 'full-bleed'}
  <div
    class={`view-layout-shell ${className}`.trim()}
    data-view-layout="full-bleed"
  >
    {@render children()}
  </div>
{:else if layout === 'centered'}
  <div
    class={`view-layout-shell ${className}`.trim()}
    data-view-layout="centered"
  >
    <section
      class="view-layout-centered"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    >
      {@render children()}
    </section>
  </div>
{:else}
  <div
    class={`view-layout-shell ${className}`.trim()}
    data-view-layout="standard"
  >
    <section
      class="view-layout"
      data-width={width}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    >
      {#if hasHeader}
        <div class="view-layout-header">
          <div class="view-layout-header-main">
            {#if leading}
              <div class="view-layout-leading">
                {@render leading()}
              </div>
            {/if}
            <div class="view-layout-heading">
              {#if title || titleContent}
                <div class="view-layout-title-row">
                  <h1
                    id={resolvedTitleId}
                    class="view-layout-title"
                    tabindex="-1"
                    aria-label={titleLabel}
                    bind:this={headingEl}
                  >
                    {#if titleContent}
                      {@render titleContent()}
                    {:else}
                      {title}
                    {/if}
                  </h1>
                  {#if titleAside}
                    {@render titleAside()}
                  {/if}
                </div>
              {/if}
              {#if subtitleContent}
                <div class="view-layout-subtitle">
                  {@render subtitleContent()}
                </div>
              {:else if subtitle}
                <p class="view-layout-subtitle-text muted small">
                  {subtitle}
                </p>
              {/if}
            </div>
          </div>
          {#if headerActions || effectiveBack}
            <div class="view-layout-actions">
              {#if headerActions}
                {@render headerActions()}
              {/if}
              {#if effectiveBack}
                <BackButton
                  label={effectiveBack.label}
                  ariaLabel={effectiveBack.ariaLabel}
                  title={effectiveBack.title}
                  onclick={effectiveBack.action}
                />
              {/if}
            </div>
          {/if}
        </div>
      {/if}
      {#if tabs}
        <div class="view-layout-tabs">
          {@render tabs()}
        </div>
      {/if}
      <div
        class={`view-layout-body ${bodyClass}`.trim()}
        role={bodyRole}
        aria-labelledby={bodyAriaLabelledBy}
      >
        {@render children()}
      </div>
      {#if footer}
        <div class="view-layout-footer">
          {@render footer()}
        </div>
      {/if}
    </section>
  </div>
{/if}

<style>
  .view-layout-shell {
    inline-size: 100%;
    min-inline-size: 0;
  }

  .view-layout-shell[data-view-layout='standard'] {
    container: view-layout / inline-size;
  }

  .view-layout-shell[data-view-layout='full-bleed'] {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-block-size: 0;
    block-size: 100%;
    overflow: hidden;
  }

  .view-layout-shell[data-view-layout='centered'] {
    display: grid;
    place-items: safe center;
    flex: 1 0 auto;
    padding-block: 40px;
    padding-inline: 24px;
    text-align: center;
  }

  .view-layout-centered {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    max-inline-size: 100%;
  }

  .view-layout {
    --view-max-width: 820px;
    display: flex;
    flex-direction: column;
    inline-size: min(var(--view-max-width), 100%);
    margin-inline: auto;
    padding-block: 40px 96px;
    padding-inline: 28px;
  }

  .view-layout[data-width='narrow'] {
    --view-max-width: 760px;
  }

  .view-layout[data-width='standard'] {
    --view-max-width: 820px;
  }

  .view-layout[data-width='wide'] {
    --view-max-width: 920px;
  }

  .view-layout-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 14px;
    padding-block-end: 18px;
    border-block-end: 1px solid var(--border);
  }

  /* content-based-styling: when a TabList immediately follows the header,
     suppress the header's bottom rule so the tab bar's border is the sole divider. */
  .view-layout-header:has(+ .view-layout-tabs) {
    padding-block-end: 14px;
    border-block-end: 0;
  }

  .view-layout-header-main {
    display: flex;
    align-items: flex-start;
    gap: 14px;
    flex: 1 1 auto;
    min-inline-size: 0;
  }

  .view-layout-header-main:has(> .view-layout-leading) {
    align-items: center;
  }

  .view-layout-leading {
    flex: none;
  }

  .view-layout-heading {
    flex: 1 1 auto;
    min-inline-size: 0;
  }

  .view-layout-title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
    min-inline-size: 0;
  }

  .view-layout-title {
    margin: 0;
    min-inline-size: 0;
    overflow-wrap: anywhere;
    font-size: var(--text-2xl);
    font-weight: 700;
    line-height: 1.2;
  }

  /* Focusable heading for route-entry focus management (`html` guide):
     suppress click/programmatic mouse ring while keeping keyboard focus visible. */
  .view-layout-title:focus:not(:focus-visible) {
    outline: none;
  }

  .view-layout-title:focus-visible {
    outline: var(--focus-ring-width, 2px) solid
      var(--focus-ring-color, var(--accent));
    outline-offset: 2px;
    border-radius: var(--radius-sm);
  }

  .view-layout-subtitle-text {
    margin-block: 6px 0;
    margin-inline: 0;
  }

  .view-layout-subtitle {
    margin-block-start: 4px;
  }

  .view-layout-actions {
    display: flex;
    align-items: center;
    flex: none;
    gap: 8px;
  }

  .view-layout-tabs {
    min-inline-size: 0;
  }

  .view-layout-body {
    display: flex;
    flex-direction: column;
    gap: var(--view-body-gap, 18px);
    min-inline-size: 0;
    padding-block-start: 24px;
  }

  .view-layout-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-block-start: 18px;
  }

  /* size-aware-styling: adapt padding and header wrapping to the actual main
     pane width (including wide sidebars or open TOC) rather than viewport alone. */
  @container view-layout (inline-size <= 760px) {
    .view-layout {
      padding-block: 28px 72px;
      padding-inline: 20px;
    }
  }

  @container view-layout (inline-size <= 520px) {
    .view-layout {
      padding-block: 20px 64px;
      padding-inline: 16px;
    }

    .view-layout-header {
      flex-wrap: wrap;
      gap: 10px 12px;
    }

    .view-layout-actions {
      margin-inline-start: auto;
    }
  }
</style>
