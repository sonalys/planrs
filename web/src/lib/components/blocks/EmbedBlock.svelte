<script lang="ts">
  import "@/styles/embed-block.css";
  import { tick } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import SegmentedControl, {
    type SegmentedOption,
  } from "@/lib/components/forms/SegmentedControl.svelte";
  import {
    EMBED_ASPECT_RATIOS,
    EMBED_DEFAULT_HEIGHT,
    EMBED_MAX_HEIGHT,
    EMBED_MAX_TITLE_LENGTH,
    EMBED_MIN_HEIGHT,
    embedHost,
    embedProviderLabel,
    isSameOriginUrl,
    normalizeEmbedInput,
    parseEmbedConfig,
    type EmbedAspectRatio,
    type EmbedBlockConfig,
  } from "@/lib/models/page/embed";

  const ASPECT_RATIO_OPTIONS: readonly SegmentedOption<EmbedAspectRatio>[] =
    EMBED_ASPECT_RATIOS.map((ratio) => ({
      value: ratio,
      label: ratio === "auto" ? "Auto" : ratio,
    }));

  interface Props {
    embed: EmbedBlockConfig | null | undefined;

    canWrite?: boolean;

    networkOnline?: boolean;

    onChange?: (next: EmbedBlockConfig) => unknown;
  }

  let {
    embed,
    canWrite = false,
    networkOnline = true,
    onChange,
  }: Props = $props();

  const uid = $props.id();
  const value = $derived(parseEmbedConfig(embed));
  const host = $derived(value ? embedHost(value.url) : "");
  const providerLabel = $derived(embedProviderLabel(value?.provider));
  const hasKnownProvider = $derived(
    Boolean(value?.provider && value.provider !== "generic"),
  );
  const displayTitle = $derived(
    value
      ? (value.title ?? (hasKnownProvider ? providerLabel : host || "Embed"))
      : "",
  );
  const secondaryLabel = $derived.by(() => {
    if (!value?.title) return "";
    if (hasKnownProvider) {
      return providerLabel !== value.title ? providerLabel : "";
    }
    return host && host !== value.title ? host : "";
  });
  const iframeTitle = $derived(
    value ? (value.title ?? `${providerLabel} embed (${host})`) : "",
  );
  const aspectRatio = $derived<EmbedAspectRatio>(value?.aspectRatio ?? "16:9");
  const height = $derived<number>(value?.height ?? EMBED_DEFAULT_HEIGHT);
  const sameOriginBlocked = $derived(
    value
      ? isSameOriginUrl(value.embedUrl) || isSameOriginUrl(value.url)
      : false,
  );

  let editing = $state(false);
  let urlDraft = $state("");
  let titleDraft = $state("");
  let error = $state<string | null>(null);
  let urlInput = $state<HTMLInputElement | null>(null);
  let editBtn = $state<HTMLButtonElement | null>(null);
  let frameEl = $state<HTMLDivElement | null>(null);
  let interacted = false;

  const showForm = $derived(canWrite && (!value || editing));
  $effect(() => {
    if (value || editing) return;
    interacted = false;
  });
  $effect(() => {
    if (!canWrite && editing) {
      editing = false;
      error = null;
    }
  });
  $effect(() => {
    const frame = frameEl;
    if (!frame || typeof window === "undefined") return;
    const updateClip = () => {
      const topbar = document.querySelector<HTMLElement>(".topbar");
      if (!topbar) {
        frame.style.clipPath = "";
        return;
      }
      const topbarRect = topbar.getBoundingClientRect();
      const frameRect = frame.getBoundingClientRect();
      const overlapsHorizontally =
        topbarRect.height > 0 &&
        frameRect.right > topbarRect.left &&
        frameRect.left < topbarRect.right;
      const clipTop = overlapsHorizontally
        ? Math.max(0, Math.ceil(topbarRect.bottom - frameRect.top))
        : 0;
      frame.style.clipPath = clipTop > 0 ? `inset(${clipTop}px 0 0 0)` : "";
    };
    updateClip();
    window.addEventListener("scroll", updateClip, {
      passive: true,
      capture: true,
    });
    window.addEventListener("resize", updateClip, { passive: true });
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(updateClip)
        : null;
    observer?.observe(frame);
    return () => {
      window.removeEventListener("scroll", updateClip, true);
      window.removeEventListener("resize", updateClip);
      observer?.disconnect();
      frame.style.clipPath = "";
    };
  });

  async function restoreEditFocus(): Promise<void> {
    await tick();
    editBtn?.focus();
  }

  async function startEdit(): Promise<void> {
    if (!canWrite || !value) return;
    urlDraft = value.url;
    titleDraft = value.title ?? "";
    error = null;
    editing = true;
    await tick();
    urlInput?.focus();
  }

  function cancelEdit(): void {
    editing = false;
    error = null;
    void restoreEditFocus();
  }

  function handleUrlInput(): void {
    interacted = true;
    if (error) error = null;
  }

  function submitForm(): void {
    if (!canWrite) return;
    const result = normalizeEmbedInput(urlDraft);
    if (!result.ok) {
      error = result.error;
      urlInput?.focus();
      return;
    }
    if (
      isSameOriginUrl(result.config.url) ||
      isSameOriginUrl(result.config.embedUrl)
    ) {
      error = "Cannot embed pages from this site.";
      urlInput?.focus();
      return;
    }

    const trimmedManualTitle = titleDraft.trim();
    const resolvedTitle = trimmedManualTitle
      ? Array.from(trimmedManualTitle)
          .slice(0, EMBED_MAX_TITLE_LENGTH)
          .join("")
          .trim()
      : result.config.title;

    const next: EmbedBlockConfig = {
      url: result.config.url,
      embedUrl: result.config.embedUrl,
      ...(result.config.provider ? { provider: result.config.provider } : {}),
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(value?.aspectRatio ? { aspectRatio: value.aspectRatio } : {}),
      ...(value?.height !== undefined ? { height: value.height } : {}),
    };

    const wasEditing = editing;
    error = null;
    editing = false;
    void onChange?.(next);
    if (wasEditing) {
      void restoreEditFocus();
    }
  }

  function shouldIgnoreUntouchedEmptySubmit(): boolean {
    return !value && urlDraft.trim() === "" && !interacted;
  }

  function handleSubmit(event: SubmitEvent): void {
    event.preventDefault();
    if (shouldIgnoreUntouchedEmptySubmit()) return;
    submitForm();
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape" && editing) {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      cancelEdit();
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (event.isComposing || event.keyCode === 229) return;
    if (shouldIgnoreUntouchedEmptySubmit()) return;
    submitForm();
  }

  function handleFormEscape(event: KeyboardEvent): void {
    if (event.key !== "Escape" || !editing) return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    cancelEdit();
  }

  function selectAspectRatio(nextRatio: EmbedAspectRatio): void {
    if (!canWrite || !value || nextRatio === aspectRatio) return;
    const next: EmbedBlockConfig = {
      ...value,
      aspectRatio: nextRatio,
      ...(nextRatio === "auto"
        ? { height: value.height ?? EMBED_DEFAULT_HEIGHT }
        : {}),
    };
    void onChange?.(next);
  }

  function handleHeightChange(event: Event): void {
    if (!canWrite || !value) return;
    const target = event.currentTarget;
    if (!(target instanceof HTMLInputElement)) return;
    const parsed = Number.parseInt(target.value, 10);
    if (!Number.isFinite(parsed)) {
      target.value = String(height);
      return;
    }
    const clamped = Math.min(
      EMBED_MAX_HEIGHT,
      Math.max(EMBED_MIN_HEIGHT, parsed),
    );
    target.value = String(clamped);
    if (clamped === value.height && aspectRatio === "auto") return;
    void onChange?.({
      ...value,
      aspectRatio: "auto",
      height: clamped,
    });
  }
</script>

<div class="embed-section">
  {#if showForm}
    <article class="embed-card embed-card--editing">
      <form
        class="embed-form"
        aria-labelledby={`${uid}-form-heading`}
        novalidate
        onsubmit={handleSubmit}
      >
        <div class="embed-form-header">
          <Icon name="embed" size={16} />
          <h3 id={`${uid}-form-heading`} class="embed-form-heading">
            {value ? "Edit embed" : "Embed content"}
          </h3>
        </div>

        <div class="embed-field">
          <label for={`${uid}-url`}>Embed URL or iframe snippet</label>
          <p id={`${uid}-url-hint`} class="embed-field-hint">
            Paste an https:// link (YouTube, Vimeo, Loom, CodePen, Figma, or any
            site) or an &lt;iframe&gt; snippet.
          </p>
          <input
            bind:this={urlInput}
            id={`${uid}-url`}
            name="embedUrl"
            type="text"
            inputmode="url"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            enterkeyhint="done"
            required
            placeholder="https://www.youtube.com/watch?v=... or <iframe src=&quot;...&quot;>"
            bind:value={urlDraft}
            aria-invalid={error ? "true" : "false"}
            aria-describedby={error
              ? `${uid}-url-error ${uid}-url-hint`
              : `${uid}-url-hint`}
            oninput={handleUrlInput}
            onkeydown={handleKeydown}
          />
          <p
            id={`${uid}-url-error`}
            class="embed-field-error"
            class:visually-hidden={!error}
            role="alert"
          >
            {error ?? ""}
          </p>
        </div>

        <div class="embed-field">
          <label for={`${uid}-title`}>
            Title <span class="embed-optional">(optional)</span>
          </label>
          <input
            id={`${uid}-title`}
            name="embedTitle"
            type="text"
            maxlength={EMBED_MAX_TITLE_LENGTH}
            enterkeyhint="done"
            placeholder="Descriptive title for screen readers and header"
            bind:value={titleDraft}
            oninput={() => {
              interacted = true;
            }}
            onkeydown={handleKeydown}
          />
        </div>

        <div class="embed-form-actions">
          <button
            type="submit"
            onclick={() => {
              interacted = true;
            }}
            onkeydown={handleFormEscape}
          >
            {value ? "Save embed" : "Embed"}
          </button>
          {#if value}
            <button
              type="button"
              class="secondary"
              onclick={cancelEdit}
              onkeydown={handleFormEscape}
            >
              Cancel
            </button>
          {/if}
        </div>
      </form>
    </article>
  {:else if value}
    <article
      class="embed-card"
      data-provider={value.provider ?? "generic"}
      data-offline={!networkOnline ? "true" : undefined}
    >
      <header class="embed-header">
        <div class="embed-meta">
          <span class="embed-header-icon" aria-hidden="true">
            <Icon name="embed" size={15} />
          </span>
          <span class="embed-title" title={value.url}>{displayTitle}</span>
          {#if secondaryLabel}
            <span class="embed-host" title={value.url}>{secondaryLabel}</span>
          {/if}
        </div>

        <div class="embed-actions">
          {#if canWrite}
            <SegmentedControl
              value={aspectRatio}
              options={ASPECT_RATIO_OPTIONS}
              ariaLabel={`Aspect ratio: ${displayTitle}`}
              onchange={selectAspectRatio}
            />

            {#if aspectRatio === "auto"}
              <label class="embed-height-control" for={`${uid}-height`}>
                <span>Height</span>
                <input
                  id={`${uid}-height`}
                  class="embed-height-input"
                  name="embedHeight"
                  type="number"
                  min={EMBED_MIN_HEIGHT}
                  max={EMBED_MAX_HEIGHT}
                  step="10"
                  value={height}
                  onchange={handleHeightChange}
                />
                <span class="embed-height-unit" aria-hidden="true">px</span>
              </label>
            {/if}

            <button
              bind:this={editBtn}
              type="button"
              class="icon-button borderless embed-icon-btn"
              aria-label={`Edit embed: ${displayTitle}`}
              title="Edit embed"
              onclick={startEdit}
            >
              <Icon name="pencil" size={15} />
            </button>
          {/if}

          <a
            class="icon-button borderless embed-icon-btn embed-open-link"
            href={value.url}
            target="_blank"
            rel="noopener noreferrer"
            referrerpolicy="no-referrer"
            title="Open original"
            aria-label={`Open original: ${displayTitle}`}
          >
            <Icon name="external-link" size={15} />
          </a>
        </div>
      </header>

      {#if networkOnline}
        {#if sameOriginBlocked}
          <div class="embed-offline embed-blocked">
            <span class="embed-offline-icon" aria-hidden="true">
              <Icon name="alert-circle" size={20} />
            </span>
            <p class="embed-offline-message" role="status">
              Embedding pages from this site is not allowed.
            </p>
          </div>
        {:else}
          <div
            bind:this={frameEl}
            class="embed-frame"
            data-ratio={aspectRatio}
            style={aspectRatio === "auto" ? `height: ${height}px;` : undefined}
          >
            <iframe
              class="embed-iframe"
              src={value.embedUrl}
              title={iframeTitle}
              sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
              referrerpolicy="strict-origin-when-cross-origin"
              loading="lazy"
              allow="fullscreen; picture-in-picture"
            ></iframe>
          </div>
        {/if}
      {:else}
        <div class="embed-offline">
          <span class="embed-offline-icon" aria-hidden="true">
            <Icon name="cloud-off" size={20} />
          </span>
          <p class="embed-offline-message" role="status">
            Embedded content requires an internet connection.
          </p>
        </div>
      {/if}
    </article>
  {:else}
    <article class="embed-card embed-card--unavailable">
      <div class="embed-unavailable">
        <Icon name="embed" size={18} />
        <p class="embed-unavailable-text">Embed unavailable</p>
      </div>
    </article>
  {/if}
</div>
