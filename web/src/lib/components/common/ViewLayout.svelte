<script lang="ts">
  import type { Snippet } from "svelte";
  import {
    createViewBackHost,
    getViewChrome,
    setViewBackHost,
    type ViewBackAction,
  } from "@/lib/components/navigation/viewChrome.svelte";

  export type ViewLayoutMode = "standard" | "full-bleed" | "centered";
  export type ViewLayoutWidth = "narrow" | "standard" | "wide";
  export type ViewLayoutHeaderAlign = "start" | "center";

  interface Props {
    layout?: ViewLayoutMode;
    width?: ViewLayoutWidth;
    headerAlign?: ViewLayoutHeaderAlign;

    title?: string;

    titleId?: string;

    titleLabel?: string;

    subtitle?: string;

    ariaLabel?: string;

    ariaLabelledBy?: string;

    focusHeading?: boolean;

    focusKey?: unknown;

    headingEl?: HTMLHeadingElement | null;

    back?: ViewBackAction | null;

    topbarActions?: Snippet;

    topbarPresence?: Snippet;

    leading?: Snippet;

    titleContent?: Snippet;

    titleAside?: Snippet;

    subtitleContent?: Snippet;

    headerActions?: Snippet;

    tabs?: Snippet;

    footer?: Snippet;

    class?: string;

    bodyClass?: string;

    bodyRole?: string;

    bodyAriaLabelledBy?: string;
    children: Snippet;
  }

  let {
    layout = "standard",
    width = "standard",
    headerAlign = "start",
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
    class: className = "",
    bodyClass = "",
    bodyRole,
    bodyAriaLabelledBy,
    children,
  }: Props = $props();

  const uid = $props.id();
  const resolvedTitleId = $derived(titleId ?? `${uid}-title`);
  const viewChrome = getViewChrome();
  const backHost = createViewBackHost();
  setViewBackHost(backHost);

  const chromeActionsId = Symbol("view-layout:topbar-actions");
  const chromePresenceId = Symbol("view-layout:topbar-presence");
  const chromeEscapeId = Symbol("view-layout:escape-back");

  const effectiveBack = $derived<ViewBackAction | null>(
    backHost.activeOverride ?? back,
  );

  const hasHeader = $derived(
    Boolean(
      title ||
        titleContent ||
        subtitle ||
        subtitleContent ||
        leading ||
        headerActions,
    ),
  );

  $effect(() => {
    if (!viewChrome || !topbarActions) return;
    return viewChrome.registerTopbarActions(chromeActionsId, topbarActions);
  });

  $effect(() => {
    if (!viewChrome || !topbarPresence) return;
    return viewChrome.registerTopbarPresence(chromePresenceId, topbarPresence);
  });

  $effect(() => {
    if (!viewChrome || !effectiveBack) return;
    const escapeEnabled = effectiveBack.escape ?? back?.escape ?? false;
    if (!escapeEnabled) return;
    return viewChrome.registerEscapeBack(chromeEscapeId, effectiveBack);
  });

  $effect(() => {
    void focusKey;
    if (layout === "standard" && focusHeading && headingEl) {
      headingEl.focus({ preventScroll: true });
    }
  });
</script>

{#if layout === "full-bleed"}
  <div
    class={`view-layout-shell ${className}`.trim()}
    data-view-layout="full-bleed"
  >
    {@render children()}
  </div>
{:else if layout === "centered"}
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
        <div
          class="view-layout-header"
          data-align={headerAlign === "center" ? "center" : undefined}
        >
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
          {#if headerActions}
            <div class="view-layout-actions">
              {@render headerActions()}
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

  .view-layout-shell[data-view-layout="standard"] {
    container: view-layout / inline-size;
  }

  .view-layout-shell[data-view-layout="full-bleed"] {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-block-size: 0;
    block-size: 100%;
    overflow: hidden;
  }

  .view-layout-shell[data-view-layout="centered"] {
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

  .view-layout[data-width="narrow"] {
    --view-max-width: 760px;
  }

  .view-layout[data-width="standard"] {
    --view-max-width: 820px;
  }

  .view-layout[data-width="wide"] {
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

  .view-layout-title:focus,
  .view-layout-title:focus-visible {
    outline: none;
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

  .view-layout-header[data-align="center"] {
    flex-direction: column;
    align-items: center;
    gap: 12px;
    text-align: center;
  }

  .view-layout-header[data-align="center"]:has(> .view-layout-actions) {
    padding-block-end: 10px;
  }

  .view-layout-header[data-align="center"] .view-layout-header-main {
    justify-content: center;
    inline-size: 100%;
  }

  .view-layout-header[data-align="center"] .view-layout-title-row {
    justify-content: center;
  }

  .view-layout-header[data-align="center"] .view-layout-title {
    text-wrap: balance;
  }

  .view-layout-header[data-align="center"] .view-layout-actions {
    justify-content: center;
    flex-wrap: wrap;
    gap: 6px;
    margin-inline: auto;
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

    .view-layout-header[data-align="center"] .view-layout-actions {
      margin-inline: auto;
    }
  }
</style>
