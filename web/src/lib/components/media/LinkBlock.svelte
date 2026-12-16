<script lang="ts">
  import "@/styles/link-block.css";
  import type { DocumentId } from "@/lib/models/ids";
  import {
    linkBlockAlign,
    linkBlockLayout,
    linkHost,
    parseLinkValue,
    type LinkCardAlign,
    type LinkCardLayout,
    type LinkShownAs,
  } from "@/lib/models/page/link";
  import type { LinkBlockConfig } from "@/lib/models/types";
  import {
    PAGE_CLIPBOARD_MIME,
    serializePageClipboard,
  } from "@/lib/editor/pageClipboard";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import CopyLinkButton from "./CopyLinkButton.svelte";
  import LinkActionSheet from "./LinkActionSheet.svelte";
  import LinkLayoutChoice from "./LinkLayoutChoice.svelte";
  import LinkPreviewCard from "./LinkPreviewCard.svelte";
  import { watchLongPress } from "@/lib/utils/longPress";

  interface Props {
    link: LinkBlockConfig | null | undefined;

    loading?: boolean;

    canWrite?: boolean;

    online?: boolean;

    onShowAsLink?: () => void;

    onLoadPreview?: () => void;

    onLayoutChange?: (layout: LinkCardLayout) => void;

    onAlignChange?: (align: LinkCardAlign) => unknown;

    blobUrl?: (id: DocumentId) => string;

    loadImage?: boolean;
  }

  let {
    link,
    loading = false,
    canWrite = false,
    online = true,
    onShowAsLink,
    onLoadPreview,
    onLayoutChange,
    onAlignChange,
    blobUrl,
    loadImage = true,
  }: Props = $props();

  const ALIGNMENTS = [
    { value: "left", label: "Align left" },
    { value: "center", label: "Align centre" },
    { value: "right", label: "Align right" },
  ] as const satisfies ReadonlyArray<{ value: LinkCardAlign; label: string }>;

  const uid = $props.id();
  const value = $derived(parseLinkValue(link));
  const layout = $derived(linkBlockLayout(link));
  const align = $derived(linkBlockAlign(link));
  const name = $derived(
    value ? (value.preview?.title ?? linkHost(value.href)) : "",
  );
  const choices = $derived<LinkShownAs[]>([
    ...(onShowAsLink ? (["link"] as const) : []),
    ...(onLayoutChange ? (["side", "stacked"] as const) : []),
  ]);
  const canLoadPreview = $derived(
    Boolean(onLoadPreview && value && !value.preview && !loading && online),
  );
  const canAlign = $derived(
    canWrite && value !== null && onAlignChange !== undefined,
  );
  const canChange = $derived(
    canWrite && (choices.length > 0 || canLoadPreview || canAlign),
  );
  const copiedBlock = $derived<Record<string, string>>(
    value
      ? {
          [PAGE_CLIPBOARD_MIME]: serializePageClipboard([
            {
              type: "link",
              link: {
                href: value.href,
                ...(value.preview ? { preview: value.preview } : {}),
                ...(layout === "stacked" ? { layout } : {}),
                ...(align !== "left" ? { align } : {}),
              },
            },
          ]),
        }
      : {},
  );

  function choose(choice: LinkShownAs): void {
    if (choice === "link") onShowAsLink?.();
    else onLayoutChange?.(choice);
  }

  function chooseAlign(next: LinkCardAlign): void {
    if (next !== align) void onAlignChange?.(next);
  }

  let alignOpen = $state(false);
  let alignToggle = $state<HTMLButtonElement | null>(null);
  let section = $state<HTMLElement | null>(null);

  function toggleAlign(): void {
    alignOpen = !alignOpen;
  }
  $effect(() => {
    if (!canAlign && alignOpen) alignOpen = false;
  });
  let sheetOpen = $state(false);

  function holdCard(node: HTMLElement): { destroy: () => void } {
    const stop = watchLongPress(node, {
      accept: (target) =>
        value &&
        target.closest("article.link-card") &&
        !target.closest("button")
          ? true
          : null,
      onLongPress: () => {
        sheetOpen = true;
      },
    });
    return { destroy: stop };
  }
</script>

{#snippet actions()}
  {#if value}
    <button
      type="button"
      class="link-card-more"
      aria-label={`More actions: ${name}`}
      aria-haspopup="dialog"
      onclick={() => (sheetOpen = true)}
    >
      <Icon name="more" size={20} />
    </button>
  {/if}
  {#if value}
    <CopyLinkButton href={value.href} formats={copiedBlock} />
  {/if}
  {#if canChange}
    <span class="link-actions-divider" aria-hidden="true"></span>
  {/if}
  {#if canWrite && choices.length > 0}
    <LinkLayoutChoice
      current={layout}
      {choices}
      label={`Show ${name} as`}
      onchoose={choose}
    />
  {/if}
  {#if canAlign}
    <button
      type="button"
      class="link-align-toggle"
      bind:this={alignToggle}
      aria-label={`Alignment: ${name}`}
      title="Alignment"
      aria-expanded={alignOpen}
      aria-controls={alignOpen ? `${uid}-align` : undefined}
      onclick={toggleAlign}
    >
      <span class="align-glyph" data-align={align} aria-hidden="true"></span>
    </button>
    {#if alignOpen}
      <FloatingMenu
        id={`${uid}-align`}
        class="link-align-panel"
        anchor={alignToggle}
        placement="top-end"
        gap={6}
        mode="group"
        initialFocus="none"
        restoreFocus="escape"
        keepFocus={[section]}
        ariaLabel={`Alignment: ${name}`}
        onclose={() => {
          alignOpen = false;
        }}
      >
        <span class="link-align-name" id={`${uid}-align-name`}>Align</span>
                <div
          class="link-align-choices"
          role="group"
          aria-labelledby={`${uid}-align-name`}
        >
          {#each ALIGNMENTS as choice (choice.value)}
            <button
              type="button"
              class="link-align-choice"
              aria-pressed={align === choice.value}
              aria-label={choice.label}
              title={choice.label}
              onclick={() => chooseAlign(choice.value)}
            >
              <span
                class="align-glyph"
                data-align={choice.value}
                aria-hidden="true"
              ></span>
            </button>
          {/each}
        </div>
      </FloatingMenu>
    {/if}
  {/if}
  {#if canWrite && canLoadPreview}
    <button
      type="button"
      aria-label={`Load preview: ${name}`}
      onclick={onLoadPreview}
    >
      Load preview
    </button>
  {/if}
{/snippet}

<div class="link-section" bind:this={section} use:holdCard>
  {#if value}
    <LinkPreviewCard
      link={value}
      {loading}
      {layout}
      {actions}
      {blobUrl}
      {loadImage}
    />
  {:else}
    <p class="link-section-unavailable">Link unavailable</p>
  {/if}
</div>

{#if sheetOpen && value}
  <LinkActionSheet
    title={name}
    href={value.href}
    current={layout}
    choices={canWrite ? choices : []}
    canLoadPreview={canWrite && canLoadPreview}
    copyFormats={copiedBlock}
    {align}
    alignable={canAlign}
    onchoose={choose}
    onalign={chooseAlign}
    onloadpreview={onLoadPreview}
    onclose={() => (sheetOpen = false)}
  />
{/if}
