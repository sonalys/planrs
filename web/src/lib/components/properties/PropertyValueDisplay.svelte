<script lang="ts">
  import LinkPreviewCard from "@/lib/components/media/LinkPreviewCard.svelte";
  import { tryDocumentId, tryUserId } from "@/lib/models/ids";
  import type { DocumentId, UserId } from "@/lib/models/ids";
  import {
    linkBlockLayout,
    linkDisplay,
    linkText,
    parseLinkValue,
    type LinkValue,
  } from "@/lib/models/page/link";
  import {
    isColorValue,
    normalizeColor,
    propertyLabel,
  } from "@/lib/models/page/properties";
  import { OFFLINE_PLACEHOLDER_ATTRIBUTE } from "@/lib/editor/offlinePlaceholder";
  import {
    brokenReferenceInfo,
    CIRCULAR_REFERENCE,
    MISSING_REASON,
    OFFLINE_REASON,
    OFFLINE_REFERENCE,
    REDACTED_REASON,
    REDACTED_REFERENCE,
    referenceValueKey,
    TRASHED_REASON,
  } from "@/lib/models/page/references";

  interface DocumentOption {
    id: DocumentId;
    title: string;
  }

  interface UserOption {
    id: UserId;
    username: string;
  }

  interface Props {
    value: unknown;
    documents: DocumentOption[];
    users?: UserOption[];
    referenceValues?: Record<string, string>;
    onOpenDocument: (
      id: DocumentId,
      section?: string | null,
      property?: string | null,
    ) => void;
    onOpenUser?: (id: UserId) => void;

    referenceTarget?: DocumentId | null;

    referenceProperty?: string;

    redacted?: boolean;

    unavailableOffline?: boolean;

    onToggleBoolean?: (value: boolean) => void;

    booleanLabel?: string;

    referenceAccess?: (
      id: DocumentId,
    ) =>
      | "readable"
      | "unreadable"
      | "unknown"
      | "offline"
      | "trashed"
      | "missing";

    linkLoading?: boolean;

    compactLinks?: boolean;

    markKey?: string;
  }

  let {
    value,
    documents,
    users = [],
    referenceValues = {},
    onOpenDocument,
    onOpenUser,
    referenceTarget = null,
    referenceProperty = "title",
    redacted = false,
    unavailableOffline = false,
    referenceAccess,
    onToggleBoolean,
    booleanLabel,
    linkLoading = false,
    compactLinks = false,
    markKey,
  }: Props = $props();

  type PropertyType =
    | "string"
    | "url"
    | "reference"
    | "user"
    | "integer"
    | "float"
    | "boolean"
    | "date"
    | "list"
    | "dict"
    | "coordinates"
    | "color"
    | "enum";

  const PROPERTY_TYPES: PropertyType[] = [
    "string",
    "url",
    "reference",
    "user",
    "integer",
    "float",
    "boolean",
    "date",
    "list",
    "dict",
    "coordinates",
    "color",
    "enum",
  ];

  function entryOf(input: unknown): {
    type: PropertyType;
    value: unknown;
    itemType: PropertyType;
  } {
    if (input && typeof input === "object" && !Array.isArray(input)) {
      const record = input as Record<string, unknown>;
      if (
        typeof record.type === "string" &&
        PROPERTY_TYPES.includes(record.type as PropertyType)
      ) {
        const itemType =
          typeof record.item_type === "string" &&
          PROPERTY_TYPES.includes(record.item_type as PropertyType)
            ? (record.item_type as PropertyType)
            : "string";
        return {
          type: record.type as PropertyType,
          value: record.value,
          itemType,
        };
      }
    }
    return { type: "string", value: input, itemType: "string" };
  }

  let entry = $derived(entryOf(value));
  let reference = $derived(
    redacted || unavailableOffline || entry.type === "reference"
      ? null
      : referenceTarget,
  );

  function documentTitle(id: DocumentId | null): string {
    if (!id) return "Untitled";
    return (
      documents.find((document) => document.id === id)?.title ?? "Untitled"
    );
  }

  function hasDocument(id: DocumentId): boolean {
    return documents.some((document) => document.id === id);
  }

  function referenceStatus(
    id: DocumentId,
    label: string,
  ): "readable" | "redacted" | "offline" | "trashed" | "missing" {
    const access = referenceAccess?.(id);
    if (label === OFFLINE_REFERENCE || access === "offline") return "offline";
    if (access === "trashed") return "trashed";
    if (access === "missing") return "missing";
    if (referenceAccess) {
      return access === "readable" ? "readable" : "redacted";
    }
    return hasDocument(id) ? "readable" : "redacted";
  }

  function isoDate(input: unknown): string {
    return typeof input === "string" ? input : "";
  }

  function scalarText(type: PropertyType, input: unknown): string {
    if (type === "reference") {
      const id = referenceId(input);
      return id ? documentTitle(id) : "";
    }
    if (type === "user") {
      const id = userId(input);
      return id ? `@${userName(id)}` : "";
    }
    if (type === "coordinates") {
      const point = input as { lat?: unknown; lng?: unknown } | null;
      return typeof point?.lat === "number" && typeof point?.lng === "number"
        ? `${point.lat}, ${point.lng}`
        : "";
    }
    if (type === "date") return isoDate(input);
    if (type === "boolean") return input === true ? "true" : "false";
    if (type === "url") {
      const link = parseLinkValue(input);
      return link ? linkText(link) : "";
    }
    if (input === undefined || input === null) return "";
    return typeof input === "string" ? input : String(input);
  }

  function referenceId(input: unknown): DocumentId | null {
    if (!input || typeof input !== "object") return null;
    const id = (input as { $ref?: unknown }).$ref;
    return tryDocumentId(id);
  }

  function referenceSectionOf(input: unknown): string | null {
    if (!input || typeof input !== "object") return null;
    const section = (input as { section?: unknown }).section;
    return typeof section === "string" && section !== "" ? section : null;
  }

  function referencePropertyOf(input: unknown): string | null {
    if (!input || typeof input !== "object") return null;
    const property = (input as { property?: unknown }).property;
    return typeof property === "string" && property !== "" ? property : null;
  }

  function resolvedReferenceValue(input: unknown): {
    label: string;
    redacted: boolean;
    circular: boolean;
    brokenSuffix: string | null;
    brokenReason: string | null;
  } {
    const id = referenceId(input);
    const section = referenceSectionOf(input);
    const property = referencePropertyOf(input);
    const resolved = id
      ? referenceValues[referenceValueKey(id, section, property)]
      : undefined;
    if (resolved === REDACTED_REFERENCE) {
      return {
        label: REDACTED_REFERENCE,
        redacted: true,
        circular: false,
        brokenSuffix: null,
        brokenReason: null,
      };
    }
    if (resolved === CIRCULAR_REFERENCE) {
      return {
        label: CIRCULAR_REFERENCE,
        redacted: false,
        circular: true,
        brokenSuffix: null,
        brokenReason: null,
      };
    }
    const broken = brokenReferenceInfo(resolved);
    if (broken) {
      const baseLabel = id
        ? property
          ? propertyLabel(property)
          : documentTitle(id)
        : "";
      return {
        label: baseLabel,
        redacted: false,
        circular: false,
        brokenSuffix: broken.suffix,
        brokenReason: broken.reason,
      };
    }
    if (resolved !== undefined && resolved !== "") {
      return {
        label: resolved,
        redacted: false,
        circular: false,
        brokenSuffix: null,
        brokenReason: null,
      };
    }
    if (!id) {
      return {
        label: "",
        redacted: false,
        circular: false,
        brokenSuffix: null,
        brokenReason: null,
      };
    }
    if (property) {
      return {
        label: propertyLabel(property),
        redacted: false,
        circular: false,
        brokenSuffix: null,
        brokenReason: null,
      };
    }
    return {
      label: documentTitle(id),
      redacted: false,
      circular: false,
      brokenSuffix: null,
      brokenReason: null,
    };
  }

  function userId(input: unknown): UserId | null {
    if (!input || typeof input !== "object") return null;
    const id = (input as { $user?: unknown }).$user;
    return tryUserId(id);
  }

  function userName(id: UserId | null): string {
    if (!id) return "";
    return users.find((user) => user.id === id)?.username ?? id;
  }

  function showsCard(link: LinkValue, whole: boolean): boolean {
    return (
      whole &&
      !compactLinks &&
      linkDisplay(link) === "preview" &&
      (link.preview !== undefined || linkLoading)
    );
  }

  function swatchColor(input: unknown): string | null {
    if (typeof input !== "string") return null;
    const color = normalizeColor(input);
    return isColorValue(color) ? color : null;
  }

  function listValues(input: unknown): unknown[] {
    return Array.isArray(input) ? input : [];
  }

  function dictValues(input: unknown): Array<[string, unknown]> {
    return input && typeof input === "object" && !Array.isArray(input)
      ? Object.entries(input as Record<string, unknown>)
      : [];
  }

  function isEmpty(input: unknown): boolean {
    if (input === undefined || input === null || input === "") return true;
    if (Array.isArray(input)) return input.length === 0;
    if (typeof input === "object") return Object.keys(input).length === 0;
    return false;
  }

  function openReference(
    event: MouseEvent,
    id: DocumentId,
    section: string | null = null,
    property: string | null = null,
  ): void {
    event.preventDefault();
    event.stopPropagation();
    if (section !== null || property !== null) {
      onOpenDocument(id, section, property);
      return;
    }
    onOpenDocument(id);
  }

  function openUser(event: MouseEvent, id: UserId): void {
    if (!onOpenUser) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenUser(id);
  }
</script>

{#snippet scalar(type: PropertyType, input: unknown, interactive = true)}
  {#if type === "reference"}
    {@const id = referenceId(input)}
    {@const section = referenceSectionOf(input)}
    {@const property = referencePropertyOf(input)}
    {@const resolved = resolvedReferenceValue(input)}
    {@const status = id ? referenceStatus(id, resolved.label) : "readable"}
    {#if input === REDACTED_REFERENCE || resolved.redacted}
      <span
        class="property-reference-broken property-reference-redacted"
        title={REDACTED_REASON}
      >
        {REDACTED_REFERENCE}
      </span>
    {:else if resolved.circular}
      <span
        class="property-reference-broken property-reference-circular"
        title="This reference points back to itself."
      >
        {CIRCULAR_REFERENCE}
      </span>
    {:else if id && status === "offline"}
      <span
        class="property-reference-offline muted"
        title={OFFLINE_REASON}
        {...{ [OFFLINE_PLACEHOLDER_ATTRIBUTE]: "" }}
      >
        {OFFLINE_REFERENCE}
      </span>
    {:else if id && status === "trashed"}
      <span
        class="property-reference-broken property-reference-trashed"
        title={TRASHED_REASON}
      >
        {resolved.label && resolved.label !== "Untitled"
          ? `${resolved.label} (In Trash)`
          : "Broken reference · Page (In Trash)"}
      </span>
    {:else if id && status === "missing"}
      <span
        class="property-reference-broken property-reference-missing"
        title={MISSING_REASON}
      >
        Broken reference · Page not found
      </span>
    {:else if id && status === "redacted"}
      <span
        class="property-reference-broken property-reference-redacted"
        title={REDACTED_REASON}
      >
        {REDACTED_REFERENCE}
      </span>
    {:else if resolved.brokenReason !== null}
      <span
        class="property-reference-broken"
        title={resolved.brokenReason}
      >
        {resolved.label
          ? `${resolved.label}${resolved.brokenSuffix ?? ""}`
          : `Broken reference${resolved.brokenSuffix ?? ""}`}
      </span>
    {:else if id && reference}
      <span>{resolved.label}</span>
    {:else if id}
      <a
        class="property-display-link"
        href={`#/p/${id}`}
        draggable="false"
        data-doc-ref={id}
        data-doc-section={section ?? undefined}
        data-doc-property={property ?? undefined}
        onclick={(event) => {
          openReference(event, id, section, property);
        }}
      >
        {resolved.label}
      </a>
    {:else}
      <span class="muted">—</span>
    {/if}
  {:else if type === "user"}
    {#if !userId(input)}
      <span class="muted">—</span>
    {:else if reference}
      {@const id = userId(input)}
      <span class="property-user" data-user-id={id ?? undefined}>
        @{userName(id)}
      </span>
    {:else if onOpenUser}
      {@const id = userId(input)}
      <button
        type="button"
        class="property-user property-user-link"
        data-user-id={id ?? undefined}
        onclick={(event) => {
          if (id) openUser(event, id);
        }}
      >
        @{userName(id)}
      </button>
    {:else}
      <span class="property-user" data-user-id={userId(input) ?? undefined}>
        @{userName(userId(input))}
      </span>
    {/if}
  {:else if type === "boolean"}
    {#if reference !== null}
      <span>{input === true ? "true" : "false"}</span>
    {:else}
      <input
        type="checkbox"
        class="property-boolean"
        checked={input === true}
        disabled={!interactive || !onToggleBoolean}
        aria-label={booleanLabel ?? "Boolean value"}
        onclick={(event) => event.stopPropagation()}
        onchange={(event) => onToggleBoolean?.(event.currentTarget.checked)}
      />
    {/if}
  {:else if type === "url"}
    {@const link = parseLinkValue(input)}
        {#if !link}
      <span class="muted">—</span>
    {:else if reference}
      <span>{linkText(link)}</span>
    {:else if showsCard(link, interactive)}
      <LinkPreviewCard
        {link}
        loading={linkLoading}
        layout={linkBlockLayout(link)}
      />
    {:else}
      <a
        class="property-display-link"
        href={link.href}
        target="_blank"
        rel="noopener noreferrer"
        referrerpolicy="no-referrer"
        draggable="false"
        aria-busy={(interactive && linkLoading) || undefined}
        onclick={(event) => event.stopPropagation()}
      >
        {linkText(link)}
      </a>
    {/if}
  {:else if type === "color" && swatchColor(input) !== null}
    <span class="property-color">
      <span
        class="color-swatch"
        style:--swatch={swatchColor(input)}
        aria-hidden="true"
      ></span>
      <span>{swatchColor(input)}</span>
    </span>
  {:else if type === "enum"}
    {#if isEmpty(input)}
      <span class="muted">—</span>
    {:else}
      <span class="property-enum-badge">{scalarText(type, input)}</span>
    {/if}
  {:else}
    <span class:muted={isEmpty(input)}>{scalarText(type, input) || "—"}</span>
  {/if}
{/snippet}

{#snippet typedValue(
  val: { type: PropertyType; value: unknown; itemType: PropertyType },
  interactive = true,
  activeMarkKey?: string,
  depth = 0,
)}
  {#if val.type === "list"}
    {@const items = listValues(val.value)}
    {#if items.length === 0}
      <span class="muted">Empty</span>
    {:else}
      <span class="property-display-list">
        {#each items as item, index (index)}
          <span class="property-display-chip">
            {@render scalar(val.itemType, item, false)}
          </span>
        {/each}
      </span>
    {/if}
  {:else if val.type === "dict"}
    {@const entries = dictValues(val.value)}
    {#if entries.length === 0}
      <span class="muted">Empty</span>
    {:else if depth >= 12}
      <span>{JSON.stringify(val.value)}</span>
    {:else}
            <span
        class="property-display-dict"
        class:property-display-dict-nested={depth > 0}
      >
        {#each entries as [key, item] (key)}
          {@const marked = activeMarkKey === key ? "" : undefined}
          <span class="property-display-key" data-marked={marked}>{key}</span>
          <span data-marked={marked}>
            {#if item && typeof item === "object" && !Array.isArray(item) && "type" in item}
              {@const child = entryOf(item)}
              {@render typedValue(child, false, undefined, depth + 1)}
            {:else if Array.isArray(item)}
              {@render typedValue(
                { type: "list", itemType: "string", value: item },
                false,
                undefined,
                depth + 1,
              )}
            {:else if item && typeof item === "object"}
              {@render typedValue(
                { type: "dict", itemType: "string", value: item },
                false,
                undefined,
                depth + 1,
              )}
            {:else}
              <span>
                {item === undefined || item === null || item === ""
                  ? "—"
                  : String(item)}
              </span>
            {/if}
          </span>
        {/each}
      </span>
    {/if}
  {:else}
    {@render scalar(val.type, val.value, interactive)}
  {/if}
{/snippet}

{#snippet content()}
  {#if unavailableOffline}
    <span
      class="property-reference-offline muted"
      title={OFFLINE_REASON}
      {...{ [OFFLINE_PLACEHOLDER_ATTRIBUTE]: "" }}
    >
      {OFFLINE_REFERENCE}
    </span>
  {:else if redacted}
    <span
      class="property-reference-broken property-reference-redacted"
      title={REDACTED_REASON}
    >
      {REDACTED_REFERENCE}
    </span>
  {:else}
    {@render typedValue(entry, true, markKey, 0)}
  {/if}
{/snippet}

<span
  class="property-display"
  class:property-display-reference={reference !== null}
>
  {#if reference}
    <a
      class="property-display-link"
      href={`#/p/${reference}`}
      draggable="false"
      data-doc-ref={reference}
      data-doc-property={referenceProperty}
      onclick={(event) => openReference(event, reference)}
    >
      {@render content()}
    </a>
  {:else}
    {@render content()}
  {/if}
</span>
