<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { CanvasLink, CanvasObject } from "@/lib/models/canvas/canvas";
  import { CANVAS_BLOCK_LABELS } from "@/lib/models/canvas/canvasBlock";
  import type { CanvasObjectId } from "@/lib/models/ids";
  import {
    builtinMapPinIconName,
    formatCoordinates,
    type MapColor,
    type MapPinInit,
    mapColorCss,
    osmExternalUrl,
    parseLocationInput,
  } from "@/lib/models/map/map";

  interface Props {
    uid: string;
    online: boolean;
    canWrite: boolean;
    objects: readonly CanvasObject[];
    selectionSet: ReadonlySet<string>;
    pinIcon: string;
    pinColor: MapColor;
    linkLabel: (link: CanvasLink) => string;
    hasAddFromPage: boolean;
    onSelectObject: (id: CanvasObjectId, additive: boolean) => void;
    onCreatePin?: (init: MapPinInit) => Promise<CanvasObjectId | null>;
    onAddFromPage?: () => void;
    onCopyCoordinates: (lat: number, lng: number) => void;
  }

  let {
    uid,
    online,
    canWrite,
    objects,
    selectionSet,
    pinIcon,
    pinColor,
    linkLabel,
    hasAddFromPage,
    onSelectObject,
    onCreatePin,
    onAddFromPage,
    onCopyCoordinates,
  }: Props = $props();

  let adding = $state(false);
  let coordsDraft = $state("");
  let nameDraft = $state("");
  let addError = $state("");

  const pins = $derived(objects.filter((object) => object.shape === "pin"));
  const arrows = $derived(objects.filter((object) => object.shape === "arrow"));
  const otherObjects = $derived(
    objects.filter(
      (object) => object.shape !== "pin" && object.shape !== "arrow",
    ),
  );
  const byId = $derived(new Map(objects.map((object) => [object.id, object])));

  function objectName(id: CanvasObjectId | null): string {
    if (!id) return "Object";
    const obj = byId.get(id);
    if (!obj) return "Object";
    if (obj.shape === "pin") {
      if (obj.text) return obj.text;
      if (obj.pin?.coordinates) {
        return formatCoordinates(
          obj.pin.coordinates.lat,
          obj.pin.coordinates.lng,
        );
      }
      return "Unnamed pin";
    }
    if (obj.block) {
      return obj.title?.trim() || obj.text.trim() || CANVAS_BLOCK_LABELS[obj.block.type];
    }
    return obj.text.trim() || obj.shape;
  }

  function submitPin(event: SubmitEvent): void {
    event.preventDefault();
    if (!canWrite || !onCreatePin) return;
    const parsed = parseLocationInput(coordsDraft);
    if (!parsed) {
      addError =
        "Enter coordinates (lat, lng) or a valid OpenStreetMap, Google Maps, or geo: URL.";
      return;
    }
    addError = "";
    void onCreatePin({
      coordinates: { lat: parsed.lat, lng: parsed.lng },
      name: nameDraft.trim(),
      icon: pinIcon,
      color: pinColor,
    }).then((id) => {
      if (id) {
        adding = false;
        coordsDraft = "";
        nameDraft = "";
        onSelectObject(id, false);
      }
    });
  }
</script>

<div class="map-offline-banner-row">
  <p class="map-card-offline-banner" role="status">
    <Icon name={!online ? "cloud-off" : "alert-circle"} size={15} />
    <span>
      {!online
        ? "Map tiles require an internet connection."
        : "Interactive map requires WebGL."}
    </span>
  </p>
  {#if canWrite}
    <div class="map-offline-toolbar">
      {#if onCreatePin}
        <button
          type="button"
          class="secondary small"
          onclick={() => {
            adding = !adding;
            addError = "";
          }}
        >
          <Icon name="map-pin" size={13} />
          <span>Add pin</span>
        </button>
      {/if}
      {#if hasAddFromPage && onAddFromPage}
        <button
          type="button"
          class="secondary small"
          data-map-add-page
          onclick={onAddFromPage}
        >
          <Icon name="page" size={13} />
          <span>Add from page</span>
        </button>
      {/if}
    </div>
  {/if}
</div>

{#if canWrite && adding}
  <form class="map-offline-add-form" onsubmit={submitPin}>
    <input
      type="text"
      bind:value={nameDraft}
      placeholder="Pin name (optional)"
      aria-label="Pin name"
    />
    <input
      type="text"
      bind:value={coordsDraft}
      placeholder="52.3702, 4.8952 or map URL"
      aria-label="Location"
      aria-invalid={addError ? "true" : "false"}
      aria-describedby={addError ? `${uid}-offline-add-error` : undefined}
      required
    />
    <button type="submit" class="small">Save</button>
    <button
      type="button"
      class="secondary small"
      onclick={() => {
        adding = false;
        addError = "";
      }}
    >
      Cancel
    </button>
    {#if addError}
      <p
        id={`${uid}-offline-add-error`}
        class="map-card-field-error"
        role="alert"
      >
        {addError}
      </p>
    {/if}
  </form>
{/if}

{#if pins.length === 0 && otherObjects.length === 0}
  <p class="muted small map-offline-empty">This map has no items.</p>
{:else}
  {#if pins.length > 0}
    <ul class="map-offline-list" aria-label="Map pins">
      {#each pins as pin (pin.id)}
        {@const meta = pin.pin}
        {#if meta}
          {@const isSelected = selectionSet.has(pin.id)}
          {@const builtinIcon = builtinMapPinIconName(meta.icon)}
          <li class="map-offline-pin" class:selected={isSelected}>
            <button
              type="button"
              class="map-offline-pin-main"
              onclick={(event) => onSelectObject(pin.id, event.shiftKey)}
            >
              <span
                class="map-reader-badge"
                style:--map-pin-bg={mapColorCss(meta.color)}
              >
                {#if builtinIcon}
                  <Icon name={builtinIcon} size={16} />
                {:else}
                  <span>{meta.icon}</span>
                {/if}
              </span>
              <span class="map-offline-pin-text">
                <span class="map-offline-pin-name">
                  {pin.text || "Unnamed pin"}
                </span>
                <span class="map-offline-pin-coords">
                  {#if meta.links.coordinates}
                    {meta.coordinatesStatus === "redacted"
                      ? "Redacted"
                      : meta.coordinatesStatus === "offline"
                        ? "Not available offline"
                        : linkLabel(meta.links.coordinates)}
                  {:else if meta.coordinates}
                    {formatCoordinates(
                      meta.coordinates.lat,
                      meta.coordinates.lng,
                    )}
                  {:else}
                    Invalid location
                  {/if}
                </span>
              </span>
            </button>
            <div class="map-offline-pin-actions">
              {#if meta.coordinates}
                <button
                  type="button"
                  class="icon-button borderless map-mini-icon-btn"
                  aria-label="Copy coordinates"
                  title="Copy coordinates"
                  onclick={() =>
                    meta.coordinates &&
                    onCopyCoordinates(
                      meta.coordinates.lat,
                      meta.coordinates.lng,
                    )}
                >
                  <Icon name="copy" size={14} />
                </button>
                <a
                  href={osmExternalUrl(
                    meta.coordinates.lat,
                    meta.coordinates.lng,
                  )}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerpolicy="no-referrer"
                  class="icon-button borderless map-mini-icon-btn map-card-external-link"
                  aria-label="Open in OpenStreetMap"
                  title="Open in OpenStreetMap"
                >
                  <Icon name="external-link" size={14} />
                </a>
              {/if}
            </div>
          </li>
        {/if}
      {/each}
    </ul>
  {/if}

  {#if otherObjects.length > 0}
    <ul class="map-offline-links" aria-label="Map shapes and blocks">
      {#each otherObjects as item (item.id)}
        {@const isSelected = selectionSet.has(item.id)}
        <li class="map-offline-link-item" class:selected={isSelected}>
          <button
            type="button"
            class="map-offline-link-btn"
            aria-pressed={isSelected}
            onclick={(event) => onSelectObject(item.id, event.shiftKey)}
          >
            <span>{objectName(item.id)}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if arrows.length > 0}
    <ul class="map-offline-links" aria-label="Map arrows">
      {#each arrows as arrow (arrow.id)}
        {@const isSelected = selectionSet.has(arrow.id)}
        <li class="map-offline-link-item" class:selected={isSelected}>
          <button
            type="button"
            class="map-offline-link-btn"
            aria-pressed={isSelected}
            onclick={(event) => onSelectObject(arrow.id, event.shiftKey)}
          >
            <span
              class="map-unplaced-dot"
              style:background={mapColorCss(
                arrow.customStrokeColor ?? arrow.stroke,
              )}
            ></span>
            <span>
              {objectName(arrow.start)}
              {arrow.arrowHeads === "both"
                ? " ↔ "
                : arrow.arrowHeads === "none"
                  ? " — "
                  : " → "}
              {objectName(arrow.end)}
              {arrow.text ? ` (${arrow.text})` : ""}
            </span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
{/if}
