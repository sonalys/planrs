<script lang="ts" module>
  import type { Point } from "@/lib/models/canvas/canvas";
  import type { CanvasObjectId } from "@/lib/models/ids";

  export type CanvasMenuState = Point & {
    view: "menu" | "properties" | "surface";
    yBottom?: number;
    dot?: { arrow: CanvasObjectId; index: number; at: Point };
  };

  export type PanelTab = "card" | "text" | "image" | "link" | "position";
</script>

<script lang="ts">
  import { tick, untrack, type Component } from "svelte";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { IconName } from "@/lib/components/common/icons";
  import type { DocumentId } from "@/lib/models/ids";
  import { topbarMinTop } from "@/lib/utils/floatingPanel";
  import {
    arrowLineStyle,
    CANVAS_ARROW_STYLES,
    CANVAS_FONT_SIZES,
    CANVAS_INKS,
    CANVAS_MIN_SIZE,
    CANVAS_PROPERTY_LABELS,
    CANVAS_STROKE_WIDTHS,
    type CanvasArrowHeads,
    type CanvasArrowStyle,
    type CanvasChange,
    type CanvasInk,
    type CanvasLayerMove,
    type CanvasLink,
    type CanvasObject,
    type CanvasPinLinkableProperty,
    type CanvasProperty,
    type CanvasStyle,
    type CanvasValues,
    type Rect,
    type Viewport,
    canvasPaint,
    roundCanvas,
  } from "@/lib/models/canvas/canvas";
  import {
    builtinMapPinIconName,
    formatCoordinates,
    formatDecimalCoordinates,
    isCanvasInk,
    MAP_COLORS,
    MAP_PIN_ICONS,
    MAP_PROPERTY_LABELS,
    MAX_MAP_LABEL_LENGTH,
    type MapColor,
    type MapInk,
    mapColorCss,
    osmExternalUrl,
    parseLocationInput,
  } from "@/lib/models/map/map";
  import {
    CANVAS_BLOCK_LABELS,
    CANVAS_BLOCK_MIN_SIZE,
    CANVAS_IMAGE_FITS,
    type CanvasImageDownload,
    type CanvasImageFit,
    type CanvasLinkConfig,
    canvasImageFit,
    canvasImageNaturalSize,
    canvasLinkLayout,
    isFramelessCanvasBlock,
  } from "@/lib/models/canvas/canvasBlock";
  import { isAndroidNative, saveAndroidBlobFile } from "@/lib/utils/androidBridge";
  import {
    blockContentBox,
    isBlockObject,
    isLocked,
    type Tool,
  } from "./canvasGestures";

  interface Props {
    uid: string;
    canWrite: boolean;
    tool: Tool;
    shapeTool: boolean;
    menu: CanvasMenuState | null;
    actionsOpen: boolean;
    surfaceMenuOpen?: boolean;
    menuOpen: boolean;
    canPaste?: boolean;
    onPasteAt?: (screen: Point) => void;
    editedArrow: CanvasObject | null;
    single: CanvasObject | null;
    selected: CanvasObject[];
    selectedShapes: CanvasObject[];
    selectionBounds?: Rect | null;
    viewport?: Viewport | null;
    expanded?: boolean;
    style: CanvasStyle;
    barHeight: number;
    canRenameSingle: boolean;
    canGroup: boolean;
    canUngroup: boolean;
    nextPanelCollapsed: boolean;
    panelTab: PanelTab;
    linkLabel: (link: CanvasLink) => string;
    linkAnchor: (property: CanvasProperty) => string;
    getRoot: () => HTMLDivElement | null;
    getSurface: () => HTMLDivElement | null;
    onAct: (action: () => void) => void;
    onRemoveDots: (indexes: number[] | "all") => void;
    onOpenProperties: () => void;
    onRenameSelected: () => void;
    onGroupSelected: () => void;
    onUngroupSelected: () => void;
    onDuplicateSelected: () => void;
    onLayer: (ids: CanvasObjectId[], move: CanvasLayerMove) => void;
    onRemoveSelected: () => void;
    onSelectTab: (tab: PanelTab) => void;
    onClosePanel: (event?: MouseEvent) => void;
    onApplyStyle: (values: Partial<CanvasStyle>) => void;
    onChange: (changes: CanvasChange[], options?: { fit?: boolean }) => void;
    onImageFit?: (objectId: CanvasObjectId, fit: CanvasImageFit) => void;
    imageDownload?: CanvasImageDownload | null;
    getImageNaturalSize?: (
      object: CanvasObject,
    ) => { width: number; height: number } | null;
    onLinkLayout?: (
      objectId: CanvasObjectId,
      link: CanvasLinkConfig,
      layout: "side" | "stacked",
    ) => void;
    onLink: (
      objectId: CanvasObjectId,
      property: CanvasProperty,
      anchor: string,
      at: Point,
    ) => void;
    onUnlink: (objectId: CanvasObjectId, property: CanvasProperty) => void;
    isMapMode?: boolean;
    pinStyle?: { icon: string; color: CanvasInk };
    onApplyPinStyle?: (patch: { icon?: string; color?: CanvasInk }) => void;
    onPinLink?: (
      objectId: CanvasObjectId,
      property: CanvasPinLinkableProperty,
      anchor: string,
    ) => void;
    onPinUnlink?: (
      objectId: CanvasObjectId,
      property: CanvasPinLinkableProperty,
    ) => void;
    pinLinkAnchor?: (property: CanvasPinLinkableProperty) => string;
    onCopyPinCoordinates?: (lat: number, lng: number) => void;
    onOpenLinkedSource?: (docId: DocumentId, property: string) => void;
  }

  let {
    uid,
    canWrite,
    tool,
    shapeTool,
    menu,
    actionsOpen,
    surfaceMenuOpen = false,
    menuOpen,
    canPaste = false,
    onPasteAt,
    editedArrow,
    single,
    selected,
    selectedShapes,
    selectionBounds = null,
    viewport = null,
    expanded = false,
    style,
    barHeight,
    canRenameSingle,
    canGroup,
    canUngroup,
    nextPanelCollapsed,
    panelTab,
    linkLabel,
    linkAnchor,
    getRoot,
    getSurface,
    onAct,
    onRemoveDots,
    onOpenProperties,
    onRenameSelected,
    onGroupSelected,
    onUngroupSelected,
    onDuplicateSelected,
    onLayer,
    onRemoveSelected,
    onSelectTab,
    onClosePanel,
    onApplyStyle,
    onChange,
    onImageFit,
    imageDownload = null,
    getImageNaturalSize,
    onLinkLayout,
    onLink,
    onUnlink,
    isMapMode = false,
    pinStyle,
    onApplyPinStyle,
    onPinLink,
    onPinUnlink,
    pinLinkAnchor,
    onCopyPinCoordinates,
    onOpenLinkedSource,
  }: Props = $props();

  const ANCHOR_POS =
    typeof CSS !== "undefined" && CSS.supports?.("position-area: block-end");
  const toolAnchorName = $derived(
    `--canvas-tool-${uid.replace(/[^a-zA-Z0-9_-]/g, "")}-${tool}`,
  );
  const isToolPresetPanel = $derived(
    canWrite &&
      !menuOpen &&
      (shapeTool || tool === "arrow" || tool === "pin") &&
      !nextPanelCollapsed,
  );
  const nameInputId = $derived(`${uid}-pin-name`);
  const locationInputId = $derived(`${uid}-pin-location`);
  const locationErrorId = $derived(`${uid}-pin-location-error`);
  const arrowLabelInputId = $derived(`${uid}-arrow-label`);

  const singlePin = $derived(
    single?.shape === "pin" && single.pin ? single : null,
  );
  const selectedPins = $derived(
    selected.filter((object) => object.shape === "pin" && Boolean(object.pin)),
  );
  const onlyPins = $derived(
    menuOpen && selected.length > 0 && selectedPins.length === selected.length,
  );
  const isSingleLegacyLink = $derived(
    menuOpen &&
      single !== null &&
      single.shape === "arrow" &&
      single.arrowHeads !== undefined,
  );
  const onlyLegacyLinks = $derived(
    menuOpen &&
      selected.length > 0 &&
      selected.every(
        (object) => object.shape === "arrow" && object.arrowHeads !== undefined,
      ),
  );
  const showPinPanel = $derived(
    (isToolPresetPanel && tool === "pin") ||
      (menuOpen && (singlePin !== null || onlyPins)),
  );

  let nameDraft = $state("");
  let locationDraft = $state("");
  let locationError = $state("");
  let syncedObjectId = $state<CanvasObjectId | null>(null);
  let syncedName = $state("");
  let syncedCoords = $state("");
  let syncedPanelOpen = $state(false);
  type EmojiPickerProps = {
    x: number;
    y: number;
    anchor?: HTMLElement | null;
    showRemove?: boolean;
    ariaLabel?: string;
    onpick: (emoji: string) => void;
    onclose: () => void;
  };
  let EmojiPickerComponent = $state<Component<EmojiPickerProps> | null>(null);
  let emojiAnchor = $state<{
    x: number;
    y: number;
    anchor: HTMLElement;
    target: "selection" | "next";
  } | null>(null);
  let emojiTriggerEl: HTMLElement | null = null;
  let emojiClosing = false;
  let emojiOpenToken = 0;

  export function isEmojiPickerOpen(): boolean {
    return emojiAnchor !== null || emojiClosing;
  }

  let panelEl = $state<HTMLDivElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let pinNameInputEl = $state<HTMLInputElement | null>(null);
  let fallbackLeft = $state<number | null>(null);
  let fallbackTop = $state<number | null>(null);
  let fallbackVisible = $state(true);
  let floatingLeft = $state<number | null>(null);
  let floatingTop = $state<number | null>(null);
  let floatingMaxHeight = $state<number | null>(null);
  let floatingVisible = $state(true);

  export function focusMenu(): void {
    menuEl?.focus({ preventScroll: true });
  }

  export function focusPanel(): void {
    panelEl?.focus({ preventScroll: true });
  }

  export function focusPinName(): boolean {
    if (!pinNameInputEl || pinNameInputEl.disabled) return false;
    pinNameInputEl.focus({ preventScroll: true });
    pinNameInputEl.select();
    return true;
  }
  function viewportMinTop(isExpanded = expanded): number {
    return isExpanded ? 8 : topbarMinTop(0, 8);
  }
  $effect(() => {
    const isExpanded = expanded;
    if (!isToolPresetPanel || !panelEl || ANCHOR_POS) {
      fallbackLeft = null;
      fallbackTop = null;
      fallbackVisible = true;
      return;
    }
    const node = panelEl;
    const activeTool = tool;
    const place = () => {
      const candidates = [
        ...(getRoot()?.querySelectorAll<HTMLElement>(
          `[data-canvas-tool="${activeTool}"]`,
        ) ?? []),
      ];
      const anchor =
        candidates.find((el) => el.offsetParent !== null) ??
        candidates[0] ??
        null;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const minTop = viewportMinTop(isExpanded);
      const hasLayout = rect.width > 0 || rect.height > 0;
      const anchorInView =
        !hasLayout ||
        (rect.bottom > minTop &&
          rect.top < window.innerHeight &&
          rect.right > 0 &&
          rect.left < window.innerWidth);
      fallbackVisible = anchorInView;
      if (!anchorInView) return;
      const width = node.offsetWidth || 248;
      const height = node.offsetHeight || 280;
      const left = Math.max(
        8,
        Math.min(
          rect.left + rect.width / 2 - width / 2,
          window.innerWidth - width - 8,
        ),
      );
      const below = rect.bottom + 10;
      const top =
        below + height > window.innerHeight - 8
          ? Math.max(minTop, rect.top - 10 - height)
          : Math.max(minTop, below);
      fallbackLeft = Math.round(left);
      fallbackTop = Math.round(top);
    };
    place();
    let frame = 0;
    const schedule = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    };
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(schedule)
        : null;
    observer?.observe(node);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  });

  function placeFloatingPanel(): void {
    const activeMenu = menuOpen ? menu : null;
    const node = panelEl;
    if (!activeMenu || !node) {
      floatingLeft = null;
      floatingTop = null;
      floatingMaxHeight = null;
      floatingVisible = true;
      return;
    }
    const surface = getSurface();
    if (!surface) return;
    const rect = surface.getBoundingClientRect();
    const minTop = viewportMinTop(expanded);
    const hasLayout = rect.width > 0 || rect.height > 0;
    const inView =
      !hasLayout ||
      (rect.bottom > minTop &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth);
    floatingVisible = inView;
    if (!inView) return;
    const width = node.offsetWidth || 248;
    const borderY = Math.max(0, node.offsetHeight - node.clientHeight);
    const naturalHeight =
      floatingMaxHeight !== null
        ? Math.max(node.scrollHeight + borderY, node.offsetHeight)
        : node.offsetHeight;
    const height = naturalHeight || 280;
    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(minTop, window.innerHeight - height - margin);

    if (hasLayout && selectionBounds && viewport) {
      const gap = 12;
      const objLeft =
        rect.left + selectionBounds.x * viewport.zoom + viewport.x;
      const objRight =
        rect.left +
        (selectionBounds.x + selectionBounds.width) * viewport.zoom +
        viewport.x;
      const objTop = rect.top + selectionBounds.y * viewport.zoom + viewport.y;
      const objBottom =
        rect.top +
        (selectionBounds.y + selectionBounds.height) * viewport.zoom +
        viewport.y;

      const rightX = objRight + gap;
      const leftX = objLeft - gap - width;
      const fitsRight = rightX + width <= window.innerWidth - margin;
      const fitsLeft = leftX >= margin;
      const centerOnLeft =
        (objLeft + objRight) / 2 < rect.left + rect.width / 2;

      const sideTop = () => {
        const anchorTop = Math.max(minTop, objTop);
        const bottomRoom = window.innerHeight - margin - anchorTop;
        const topRoom = objBottom - minTop;
        const preferred =
          bottomRoom < height && topRoom > bottomRoom
            ? objBottom - height
            : anchorTop;
        return Math.max(minTop, Math.min(preferred, maxTop));
      };

      if (fitsRight && (centerOnLeft || !fitsLeft)) {
        floatingMaxHeight = null;
        floatingLeft = Math.round(Math.max(margin, Math.min(rightX, maxLeft)));
        floatingTop = Math.round(sideTop());
        return;
      }
      if (fitsLeft) {
        floatingMaxHeight = null;
        floatingLeft = Math.round(Math.max(margin, Math.min(leftX, maxLeft)));
        floatingTop = Math.round(sideTop());
        return;
      }

      const belowTop = objBottom + gap;
      const aboveTop = objTop - gap - height;
      const belowRoom = window.innerHeight - margin - belowTop;
      const aboveRoom = objTop - gap - minTop;
      const alignedLeft = Math.max(margin, Math.min(objLeft, maxLeft));
      if (belowRoom >= height || (belowRoom >= aboveRoom && belowRoom >= 160)) {
        floatingLeft = Math.round(alignedLeft);
        if (belowRoom < height) {
          floatingTop = Math.round(Math.max(minTop, belowTop));
          floatingMaxHeight = Math.floor(belowRoom);
        } else {
          floatingMaxHeight = null;
          floatingTop = Math.round(
            Math.max(minTop, Math.min(belowTop, maxTop)),
          );
        }
        return;
      }
      if (aboveRoom >= height || aboveRoom >= 160) {
        floatingLeft = Math.round(alignedLeft);
        if (aboveRoom < height) {
          floatingTop = Math.round(minTop);
          floatingMaxHeight = Math.floor(aboveRoom);
        } else {
          floatingMaxHeight = null;
          floatingTop = Math.round(
            Math.max(minTop, Math.min(aboveTop, maxTop)),
          );
        }
        return;
      }

      floatingMaxHeight = null;
      const rightRoom = window.innerWidth - margin - objRight;
      const leftRoom = objLeft - margin;
      floatingLeft = Math.round(rightRoom >= leftRoom ? maxLeft : margin);
      floatingTop = Math.round(sideTop());
      return;
    }

    floatingMaxHeight = null;
    const rawLeft = rect.left + activeMenu.x;
    const anchorTop = rect.top + activeMenu.y;
    const anchorBottom = rect.top + (activeMenu.yBottom ?? activeMenu.y);
    const bottomRoom = window.innerHeight - margin - anchorTop;
    const topRoom = anchorBottom - minTop;
    const preferredTop =
      bottomRoom < height && topRoom > bottomRoom
        ? anchorBottom - height
        : anchorTop;
    floatingLeft = Math.round(Math.max(margin, Math.min(rawLeft, maxLeft)));
    floatingTop = Math.round(Math.max(minTop, Math.min(preferredTop, maxTop)));
  }
  $effect(() => {
    const node = menuOpen ? panelEl : null;
    if (!node) return;
    let frame = 0;
    const schedule = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        placeFloatingPanel();
      });
    };
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(schedule)
        : null;
    observer?.observe(node);
    window.addEventListener("resize", placeFloatingPanel);
    window.addEventListener("scroll", placeFloatingPanel, true);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", placeFloatingPanel);
      window.removeEventListener("scroll", placeFloatingPanel, true);
    };
  });
  $effect(() => {
    if (!menuOpen || !panelEl) {
      untrack(() => placeFloatingPanel());
      return;
    }
    void menu;
    void selectionBounds;
    void viewport;
    void expanded;
    void panelTab;
    untrack(() => placeFloatingPanel());
  });
  const menuDot = $derived.by(() => {
    const dot = menu?.dot;
    if (!dot || editedArrow?.id !== dot.arrow) return null;
    const point = editedArrow.points[dot.index];
    return point && point.x === dot.at.x && point.y === dot.at.y
      ? dot.index
      : null;
  });

  $effect(() => {
    const isOpen = menuOpen;
    if (!isOpen && !syncedPanelOpen) return;
    const currentId = single?.id ?? null;
    const nextName = single?.text ?? "";
    const coords = singlePin?.pin?.coordinates ?? null;
    const nextCoords = coords
      ? formatDecimalCoordinates(coords.lat, coords.lng)
      : "";
    if (
      currentId !== syncedObjectId ||
      nextName !== syncedName ||
      nextCoords !== syncedCoords ||
      (isOpen && !syncedPanelOpen)
    ) {
      syncedObjectId = currentId;
      syncedName = nextName;
      syncedCoords = nextCoords;
      nameDraft = nextName;
      locationDraft = nextCoords;
      locationError = "";
    }
    syncedPanelOpen = isOpen;
  });

  $effect(() => {
    void single?.id;
    if (!showPinPanel) {
      emojiOpenToken += 1;
      emojiAnchor = null;
    }
    return () => {
      emojiOpenToken += 1;
    };
  });

  const panelTitle = $derived(
    !menuOpen
      ? tool === "pin"
        ? "Next pin"
        : "Next object"
      : selected.length > 1
        ? `${selected.length} objects`
        : single?.block
          ? CANVAS_BLOCK_LABELS[single.block.type]
          : single?.shape === "pin"
            ? "Pin"
            : (single?.shape ?? "").replace(/^./, (letter) =>
                letter.toUpperCase(),
              ),
  );
  const onlyArrows = $derived(
    menuOpen ? selectedShapes.length === 0 : tool === "arrow",
  );
  const hasArrows = $derived(
    menuOpen
      ? selected.some((object) => object.shape === "arrow")
      : tool === "arrow",
  );
  const onlyText = $derived(
    menuOpen
      ? selected.length > 0 &&
          selected.every((object) => object.shape === "text")
      : tool === "text",
  );
  const hasCorners = $derived(
    menuOpen
      ? selected.some(
          (object) =>
            object.shape === "rectangle" || object.shape === "block",
        )
      : tool === "rectangle",
  );
  const onlyBlocks = $derived(
    menuOpen && selected.length > 0 && selected.every(isBlockObject),
  );
  const onlyFrameless = $derived(
    menuOpen &&
      selected.length > 0 &&
      selected.every((object) => isFramelessCanvasBlock(object.block)),
  );
  const canLinkSingle = $derived(
    menuOpen &&
      single !== null &&
      single.shape !== "arrow" &&
      single.shape !== "pin",
  );
  const selectedImageFit = $derived.by(() => {
    if (!canWrite || !onImageFit || selected.length === 0) return null;
    const images: Array<{ id: CanvasObjectId; fit: CanvasImageFit }> = [];
    for (const object of selected) {
      if (object.block?.type !== "image") return null;
      images.push({ id: object.id, fit: canvasImageFit(object.block) });
    }
    const first = images[0];
    if (!first) return null;
    const same = images.every((entry) => entry.fit === first.fit);
    return { images, fit: same ? first.fit : null };
  });
  const panelImage = $derived(menuOpen ? selectedImageFit : null);
  const panelLink = $derived.by(() => {
    const block = menuOpen && onLinkLayout && single ? single.block : null;
    if (block?.type !== "link" || !block.link || !single) return null;
    const box = blockContentBox(single, barHeight);
    return {
      id: single.id,
      link: block.link,
      layout: canvasLinkLayout(block.link, box.width, box.height),
    };
  });
  const panelScale = $derived.by(() => {
    if (!menuOpen || !single || !isBlockObject(single)) return null;
    const vs = single.visualScale ?? 1;
    const logicalScale = roundCanvas(single.scale / vs);
    return {
      scale: logicalScale,
      visualScale: vs,
      fixed: Math.abs(logicalScale - 1) < 0.005 || isLocked(single, "scale"),
    };
  });
  const panelStyle = $derived(
    menuOpen && selected[0]
      ? ((selectedShapes.find(
          (object) =>
            object.shape !== "pin" && !isFramelessCanvasBlock(object.block),
        ) ??
          selectedShapes.find((object) => object.shape !== "pin") ??
          selectedShapes[0] ??
          selected[0]) as CanvasStyle)
      : style,
  );
  const arrowStyleValue = $derived<CanvasArrowStyle>(
    menuOpen
      ? (selected.find((object) => object.shape === "arrow")?.arrow_style ??
          style.arrow_style)
      : style.arrow_style,
  );
  const textStyle = $derived(
    menuOpen
      ? ((selectedShapes.find(
          (object) => !isBlockObject(object) && object.shape !== "pin",
        ) ?? panelStyle) as CanvasStyle)
      : style,
  );
  const showBlockValueLink = $derived(
    canLinkSingle &&
      single !== null &&
      isBlockObject(single) &&
      (Boolean(single.links.text) ||
        single.block?.type === "list" ||
        single.block?.type === "dict"),
  );
  const currentPinColor = $derived<MapColor>(
    !menuOpen
      ? (pinStyle?.color ?? style.stroke)
      : (selectedPins[0]?.pin?.color ??
          selected[0]?.customStrokeColor ??
          selected[0]?.stroke ??
          pinStyle?.color ??
          style.stroke),
  );
  const currentPinIcon = $derived<string>(
    !menuOpen
      ? (pinStyle?.icon ?? "pin")
      : (selectedPins[0]?.pin?.icon ?? pinStyle?.icon ?? "pin"),
  );
  const currentArrowHeads = $derived<CanvasArrowHeads>(
    selected.find((object) => object.shape === "arrow")?.arrowHeads ?? "end",
  );

  function isPinPropLocked(
    object: CanvasObject | null,
    property: CanvasPinLinkableProperty,
  ): boolean {
    if (!canWrite || !object) return true;
    if (object.shape === "pin" && object.pin) {
      return object.pin.locked.includes(property);
    }
    if (property === "name") return isLocked(object, "text");
    if (property === "color") return isLocked(object, "stroke");
    return false;
  }

  function pinStatusNote(object: CanvasObject): string | null {
    const pin = object.pin;
    if (!pin) return null;
    if (pin.coordinatesStatus === "redacted") {
      return "Linked location is redacted.";
    }
    if (pin.coordinatesStatus === "offline") {
      return "Linked location is not available offline.";
    }
    if (pin.coordinatesStatus === "waiting") {
      return "Waiting for linked coordinates…";
    }
    if (pin.coordinatesStatus === "invalid") {
      return pin.links.coordinates
        ? "Linked property does not hold valid coordinates."
        : "Coordinates are missing or invalid.";
    }
    return null;
  }

  function commitPinOrArrowName(): void {
    if (!single) return;
    if (single.shape === "pin") {
      if (isPinPropLocked(single, "name")) return;
      const trimmed = nameDraft.trim();
      if (trimmed === single.text) return;
      onChange([{ id: single.id, values: { name: trimmed } }]);
      return;
    }
    if (single.shape === "arrow") {
      if (isPinPropLocked(single, "name")) return;
      const trimmed = nameDraft.trim();
      if (trimmed === single.text) return;
      onChange([
        {
          id: single.id,
          values:
            single.arrowHeads !== undefined
              ? { name: trimmed }
              : { text: trimmed },
        },
      ]);
    }
  }

  function commitPinLocation(): void {
    if (!singlePin || !singlePin.pin || isPinPropLocked(singlePin, "coordinates")) {
      return;
    }
    const parsed = parseLocationInput(locationDraft);
    if (!parsed) {
      locationError =
        "Enter coordinates (lat, lng) or a valid OpenStreetMap, Google Maps, or geo: URL.";
      return;
    }
    locationError = "";
    const existing = singlePin.pin.coordinates;
    if (
      existing &&
      Math.abs(existing.lat - parsed.lat) < 1e-6 &&
      Math.abs(existing.lng - parsed.lng) < 1e-6
    ) {
      return;
    }
    onChange(
      [
        {
          id: singlePin.id,
          values: { coordinates: { lat: parsed.lat, lng: parsed.lng } },
        },
      ],
      { fit: true },
    );
  }

  function handlePinNameKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      nameDraft = single?.text ?? "";
      onClosePanel();
      return;
    }
    if (event.key !== "Enter") return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    commitPinOrArrowName();
  }

  function handlePinLocationKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      const coords = singlePin?.pin?.coordinates ?? null;
      locationDraft = coords
        ? formatDecimalCoordinates(coords.lat, coords.lng)
        : "";
      locationError = "";
      onClosePanel();
      return;
    }
    if (event.key !== "Enter") return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    commitPinLocation();
  }

  function choosePinColor(color: MapInk): void {
    if (!menuOpen) {
      onApplyPinStyle?.({ color });
      return;
    }
    const changes: CanvasChange[] = [];
    for (const object of selected) {
      if (object.shape === "pin") {
        if (isPinPropLocked(object, "color")) continue;
        changes.push({ id: object.id, values: { color } });
      } else if (object.shape === "arrow" && object.arrowHeads !== undefined) {
        if (isPinPropLocked(object, "color")) continue;
        changes.push({ id: object.id, values: { color } });
      } else {
        if (isLocked(object, "stroke")) continue;
        changes.push({ id: object.id, values: { stroke: color } });
      }
    }
    if (changes.length > 0) onChange(changes);
  }

  function choosePinIcon(icon: string): void {
    if (!menuOpen) {
      onApplyPinStyle?.({ icon });
      return;
    }
    const changes: CanvasChange[] = [];
    for (const pin of selectedPins) {
      if (isPinPropLocked(pin, "icon")) continue;
      changes.push({ id: pin.id, values: { icon } });
    }
    if (changes.length > 0) onChange(changes);
  }

  function chooseArrowHeads(arrow: CanvasArrowHeads): void {
    const changes: CanvasChange[] = selected
      .filter(
        (object) => object.shape === "arrow" && object.arrowHeads !== undefined,
      )
      .map((object) => ({ id: object.id, values: { arrow } }));
    if (changes.length > 0) onChange(changes);
  }

  function reverseLegacyLink(): void {
    if (!canWrite || !single || single.shape !== "arrow") return;
    if (!single.start || !single.end) return;
    onChange([
      {
        id: single.id,
        values: {
          start: single.end,
          end: single.start,
          start_anchor: single.end_anchor,
          end_anchor: single.start_anchor,
        },
      },
    ]);
  }

  function restoreEmojiFocus(): void {
    if (emojiTriggerEl?.isConnected) {
      emojiTriggerEl.focus({ preventScroll: true });
    } else {
      panelEl?.focus({ preventScroll: true });
    }
  }

  function closeEmojiPicker(restoreFocus = true): void {
    emojiClosing = true;
    emojiAnchor = null;
    void tick().then(() => {
      emojiClosing = false;
      if (restoreFocus) restoreEmojiFocus();
    });
  }

  async function openEmojiPicker(
    event: MouseEvent,
    target: "selection" | "next",
  ): Promise<void> {
    const button = event.currentTarget as HTMLElement;
    if (emojiAnchor && emojiAnchor.anchor === button) {
      closeEmojiPicker(true);
      return;
    }
    emojiTriggerEl = button;
    const token = ++emojiOpenToken;
    const rect = button.getBoundingClientRect();
    const x = Math.max(8, Math.min(rect.left, window.innerWidth - 344));
    const y = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 390));
    if (!EmojiPickerComponent) {
      const mod = await import("@/lib/components/common/EmojiPicker.svelte");
      if (token !== emojiOpenToken) return;
      EmojiPickerComponent = mod.default as Component<EmojiPickerProps>;
    }
    if (token !== emojiOpenToken) return;
    if (!showPinPanel) return;
    emojiAnchor = { x, y, anchor: button, target };
  }

  function handlePickEmoji(emoji: string): void {
    const target = emojiAnchor?.target ?? "selection";
    const nextIcon = emoji.trim() === "" ? "pin" : emoji.trim();
    closeEmojiPicker(true);
    if (target === "next") {
      onApplyPinStyle?.({ icon: nextIcon });
    } else {
      choosePinIcon(nextIcon);
    }
  }

  function chooseImageFit(value: string): void {
    if (!selectedImageFit) return;
    const next = value as CanvasImageFit;
    for (const entry of selectedImageFit.images) {
      if (entry.fit !== next) onImageFit?.(entry.id, next);
    }
  }

  function handleImageDownload(
    event: MouseEvent,
    download: CanvasImageDownload,
  ): void {
    if (isAndroidNative()) {
      event.preventDefault();
      void fetch(download.url, { credentials: "include" })
        .then((response) => (response.ok ? response.blob() : null))
        .then((data) => {
          if (data) return saveAndroidBlobFile(data, download.filename);
          return false;
        })
        .catch(() => {});
    }
    onClosePanel();
  }

  function chooseLinkLayout(value: string): void {
    if (!panelLink || value === panelLink.layout) return;
    onLinkLayout?.(panelLink.id, panelLink.link, value as "side" | "stacked");
  }

  function resetScale(): void {
    if (!single || !panelScale || panelScale.fixed) return;
    onChange([
      {
        id: single.id,
        values: {
          width: roundCanvas(single.width / panelScale.scale),
          height: roundCanvas(single.height / panelScale.scale),
          scale: panelScale.visualScale,
        },
      },
    ]);
  }

  function commitPositionValue(
    property: "x" | "y" | "width" | "height",
    input: HTMLInputElement,
  ): void {
    if (!single || single.shape === "arrow" || single.shape === "pin") return;
    const vs =
      isMapMode && (property === "width" || property === "height")
        ? (single.visualScale ?? 1)
        : 1;
    const currentDisplay = single[property] / vs;
    const currentRounded = Math.round(currentDisplay);
    const parsed = Number(input.value);
    if (!Number.isFinite(parsed)) {
      input.value = String(currentRounded);
      return;
    }
    let next = roundCanvas(parsed);
    const logicalScale = single.scale / (single.visualScale ?? 1);
    const natural =
      single.block?.type === "image" && canvasImageFit(single.block) === "fit"
        ? (getImageNaturalSize?.(single) ??
          canvasImageNaturalSize(single.block))
        : null;
    if (property === "width") {
      const min =
        natural !== null
          ? CANVAS_MIN_SIZE
          : isBlockObject(single)
            ? CANVAS_BLOCK_MIN_SIZE.width * logicalScale
            : CANVAS_MIN_SIZE;
      next = Math.max(min, next);
    } else if (property === "height") {
      const min =
        natural !== null
          ? CANVAS_MIN_SIZE
          : isBlockObject(single)
            ? CANVAS_BLOCK_MIN_SIZE.height * logicalScale
            : CANVAS_MIN_SIZE;
      next = Math.max(min, next);
    }
    input.value = String(Math.round(next));
    if (next === roundCanvas(currentDisplay)) return;
    if (
      natural &&
      (property === "width" || property === "height") &&
      !isLocked(single, property === "width" ? "height" : "width")
    ) {
      const paired = property === "width" ? "height" : "width";
      const ratio =
        property === "width"
          ? natural.height / natural.width
          : natural.width / natural.height;
      const pairedNext = Math.max(CANVAS_MIN_SIZE, roundCanvas(next * ratio));
      onChange([
        {
          id: single.id,
          values: {
            [property]: roundCanvas(next * vs),
            [paired]: roundCanvas(pairedNext * vs),
          },
        },
      ]);
      return;
    }
    onChange([{ id: single.id, values: { [property]: roundCanvas(next * vs) } }]);
  }

  const LAYERS: Array<{ move: CanvasLayerMove; label: string; glyph: string }> =
    [
      { move: "back", label: "Send to back", glyph: "⤓" },
      { move: "backward", label: "Send backward", glyph: "↓" },
      { move: "forward", label: "Bring forward", glyph: "↑" },
      { move: "front", label: "Bring to front", glyph: "⤒" },
    ];

  const POSITION_PROPERTIES = $derived<
    ReadonlyArray<{
      key: "x" | "y" | "width" | "height";
      label: string;
    }>
  >(
    isMapMode
      ? [
          { key: "width", label: "Width" },
          { key: "height", label: "Height" },
        ]
      : [
          { key: "x", label: "X" },
          { key: "y", label: "Y" },
          { key: "width", label: "Width" },
          { key: "height", label: "Height" },
        ],
  );
  const ARROW_HEAD_CHOICES: ReadonlyArray<{
    value: CanvasArrowHeads;
    label: string;
    icon: IconName;
  }> = [
    { value: "none", label: "Line (no arrow)", icon: "map-link-none" },
    { value: "end", label: "One-way arrow", icon: "map-link-end" },
    { value: "both", label: "Two-way arrow", icon: "map-link-both" },
  ];

  type Choice = {
    value: string;
    label: string;
    title?: string;
    icon?: IconName;
  };
  const STROKE_STYLES: ReadonlyArray<
    Choice & { value: CanvasValues["stroke_style"] }
  > = [
    { value: "none", label: "No border", icon: "border-none" },
    { value: "solid", label: "Solid border", icon: "border-solid" },
    { value: "dashed", label: "Dashed border", icon: "border-dashed" },
    { value: "dotted", label: "Dotted border", icon: "border-dotted" },
  ];
  const ARROW_BENDS: ReadonlyArray<Choice & { value: CanvasArrowStyle }> =
    CANVAS_ARROW_STYLES.map((entry) => ({
      value: entry.value,
      label: entry.label,
      title: `${entry.label} — ${entry.key}`,
      icon: entry.icon,
    }));
  const CORNERS: ReadonlyArray<Choice> = [
    { value: "round", label: "Rounded corners", icon: "corner-round" },
    { value: "sharp", label: "Straight corners", icon: "corner-sharp" },
  ];
  const TEXT_ALIGNS: ReadonlyArray<Choice> = [
    { value: "left", label: "Align text left" },
    { value: "center", label: "Align text centre" },
    { value: "right", label: "Align text right" },
  ];
  const TEXT_VALIGNS: ReadonlyArray<Choice> = [
    { value: "top", label: "Align text top" },
    { value: "middle", label: "Align text middle" },
    { value: "bottom", label: "Align text bottom" },
  ];
  const IMAGE_FITS: ReadonlyArray<Choice & { value: CanvasImageFit }> =
    CANVAS_IMAGE_FITS.map((choice) => ({
      ...choice,
      icon: `image-${choice.value}` as const,
    }));
  const LINK_LAYOUTS: ReadonlyArray<Choice & { value: "side" | "stacked" }> = [
    { value: "side", label: "Image beside text", icon: "layout-side" },
    { value: "stacked", label: "Image on top", icon: "layout-stacked" },
  ];
  const STROKE_CHOICES: ReadonlyArray<{ name: CanvasInk; label: string }> =
    CANVAS_INKS;
  const FILL_CHOICES: ReadonlyArray<{
    name: CanvasInk | "transparent";
    label: string;
  }> = [{ name: "transparent", label: "None" }, ...CANVAS_INKS];

  function splitLinkLabel(
    label: string,
  ): { page: string; property: string } | null {
    const index = label.lastIndexOf(" · ");
    if (index <= 0) return null;
    return { page: label.slice(0, index), property: label.slice(index + 3) };
  }

  function handleTablistKeydown(
    event: KeyboardEvent,
    tabs: ReadonlyArray<{ id: string }>,
  ): void {
    if (tabs.length < 2) return;
    const target = event.currentTarget as HTMLElement;
    const buttons = [
      ...target.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    const currentIndex = buttons.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    if (currentIndex < 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight")
      nextIndex = (currentIndex + 1) % buttons.length;
    else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    } else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = buttons.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const nextTab = tabs[nextIndex];
    if (nextTab) onSelectTab(nextTab.id as PanelTab);
    buttons[nextIndex]?.focus({ preventScroll: true });
  }
</script>

{#snippet inlineLink(property: "stroke" | "fill" | "text_color")}
  {#if canLinkSingle && single}
    {@const link = single.links[property]}
    {@const formattedLink = link ? linkLabel(link) : null}
    {@const splitLink = formattedLink ? splitLinkLabel(formattedLink) : null}
    <span class="canvas-field-link" class:linked={Boolean(link)}>
      {#if formattedLink}
        <span
          class="canvas-inline-link-label"
          class:split={Boolean(splitLink)}
          title={formattedLink}
        >
          {#if splitLink}
            <span class="canvas-data-page">{splitLink.page}</span><span
              class="canvas-data-prop"
            >
              {` · ${splitLink.property}`}
            </span>
          {:else}
            {formattedLink}
          {/if}
        </span>
      {/if}
      <button
        type="button"
        class="canvas-data-link"
        class:active={Boolean(link)}
        aria-label={`Link ${CANVAS_PROPERTY_LABELS[property]} to a page property`}
        title={link
          ? `Linked to ${formattedLink} — click to change`
          : `Link ${CANVAS_PROPERTY_LABELS[property].toLowerCase()} to a page property`}
        data-canvas-link={property}
        onclick={() =>
          onLink(single.id, property, linkAnchor(property), {
            x: single.x,
            y: single.y,
          })}
      >
        <Icon name="link" size={12} />
      </button>
      {#if link}
        <button
          type="button"
          class="canvas-data-link"
          aria-label={`Unlink ${CANVAS_PROPERTY_LABELS[property]}`}
          title="Unlink and keep the value"
          onclick={() => onUnlink(single.id, property)}
        >
          <Icon name="close" size={12} />
        </button>
      {/if}
    </span>
  {/if}
{/snippet}

{#snippet inks(part: "stroke" | "fill" | "text_color")}
  {@const field =
    part === "stroke"
      ? "Stroke"
      : part === "fill"
        ? "Background"
        : "Text colour"}
  {@const paintPart = part === "fill" ? "fill" : "stroke"}
  {@const currentInk =
    part === "text_color" ? textStyle.text_color : panelStyle[part]}
  <div class="canvas-swatches" role="group" aria-label={field}>
    {#each part === "fill" ? FILL_CHOICES : STROKE_CHOICES as choice (choice.name)}
      {@const current = currentInk === choice.name}
      <button
        type="button"
        class="canvas-swatch color-swatch"
        aria-pressed={current}
        aria-label={`${field} ${choice.label.toLowerCase()}`}
        title={choice.label}
        data-ink={choice.name}
        style:--swatch={canvasPaint(choice.name, paintPart)}
        onclick={() =>
          onApplyStyle(
            part === "stroke"
              ? { stroke: choice.name as CanvasInk }
              : part === "fill"
                ? { fill: choice.name }
                : { text_color: choice.name as CanvasInk },
          )}
      ></button>
    {/each}
  </div>
{/snippet}

{#snippet strokeWidthField()}
  <div class="canvas-field">
    <span class="canvas-field-name">Width</span>
    <div class="canvas-swatches">
      {#each CANVAS_STROKE_WIDTHS as width (width)}
        <button
          type="button"
          class="canvas-width"
          class:active={panelStyle.stroke_width === width}
          aria-pressed={panelStyle.stroke_width === width}
          aria-label={`Stroke width ${width}`}
          title={`Stroke width ${width}`}
          onclick={() => onApplyStyle({ stroke_width: width })}
        >
          <span style:height={`${width}px`}></span>
        </button>
      {/each}
    </div>
  </div>
{/snippet}

{#snippet choices(
  property:
    | "stroke_style"
    | "arrow_style"
    | "corner"
    | "text_align"
    | "text_valign"
    | "fit"
    | "layout",
  options: ReadonlyArray<Choice>,
  current: string,
  choose?: (value: string) => void,
)}
  <div class="canvas-swatches">
    {#each options as choice (choice.value)}
      <button
        type="button"
        class="canvas-width canvas-choice"
        class:active={current === choice.value}
        aria-pressed={current === choice.value}
        aria-label={choice.label}
        title={!menuOpen && choice.title ? choice.title : choice.label}
        data-choice={`${property}:${choice.value}`}
        onclick={() =>
          choose
            ? choose(choice.value)
            : onApplyStyle({ [property]: choice.value })}
      >
        {#if choice.icon}
          <Icon name={choice.icon} />
        {:else}
          <span></span>
        {/if}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet textLinkBlock(target: CanvasObject)}
  {@const link = target.links.text}
  {@const formattedLink = link ? linkLabel(link) : null}
  {@const splitLink = formattedLink ? splitLinkLabel(formattedLink) : null}
  <div class="canvas-field wide canvas-link-section">
    <div class="canvas-field-head">
      <span class="canvas-field-name">Link</span>
      <span class="canvas-field-link" class:linked={Boolean(link)}>
        <button
          type="button"
          class="canvas-data-link"
          class:active={Boolean(link)}
          aria-label="Link Text to a page property"
          title={link
            ? "Change the linked property"
            : "Link to a page property"}
          data-canvas-link="text"
          onclick={() =>
            onLink(target.id, "text", linkAnchor("text"), {
              x: target.x,
              y: target.y,
            })}
        >
          <Icon name="link" size={12} />
        </button>
        {#if link}
          <button
            type="button"
            class="canvas-data-link"
            aria-label="Unlink Text"
            title="Unlink and keep the value"
            onclick={() => onUnlink(target.id, "text")}
          >
            <Icon name="close" size={12} />
          </button>
        {/if}
      </span>
    </div>
    <div class="canvas-data-row" class:linked={Boolean(link)}>
      <span
        class="canvas-data-value"
        class:split={Boolean(splitLink)}
        title={formattedLink ?? undefined}
      >
        {#if splitLink}
          <span class="canvas-data-page">{splitLink.page}</span><span
            class="canvas-data-prop"
          >
            {` · ${splitLink.property}`}
          </span>
        {:else}
          {formattedLink ?? "Not linked"}
        {/if}
      </span>
    </div>
    <p class="canvas-panel-note">
      Stays in sync with the page — edits update the page when writable.
    </p>
  </div>
{/snippet}

{#snippet pinInlineLink(
  object: CanvasObject,
  property: CanvasPinLinkableProperty,
  link: CanvasLink | undefined,
)}
  {#if canWrite && onPinLink}
    {@const formatted = link ? linkLabel(link) : null}
    <span class="map-field-link" class:linked={Boolean(link)}>
      {#if link && formatted}
        {#if onOpenLinkedSource}
          <button
            type="button"
            class="map-inline-link-source"
            title={`Open ${formatted}`}
            onclick={() => onOpenLinkedSource(link.$ref, link.property)}
          >
            {formatted}
          </button>
        {:else}
          <span class="map-inline-link-label" title={formatted}>
            {formatted}
          </span>
        {/if}
      {/if}
      <button
        type="button"
        class="canvas-data-link"
        class:active={Boolean(link)}
        aria-label={`Link ${MAP_PROPERTY_LABELS[property]} to a page property`}
        title={link
          ? `Linked to ${formatted} — click to change`
          : `Link ${MAP_PROPERTY_LABELS[property].toLowerCase()} to a page property`}
        data-map-link={property}
        onclick={() =>
          onPinLink(
            object.id,
            property,
            pinLinkAnchor
              ? pinLinkAnchor(property)
              : `[data-map-link="${property}"]`,
          )}
      >
        <Icon name="link" size={12} />
      </button>
      {#if link && onPinUnlink}
        <button
          type="button"
          class="canvas-data-link"
          aria-label={`Unlink ${MAP_PROPERTY_LABELS[property]}`}
          title="Unlink and keep the value"
          onclick={() => onPinUnlink(object.id, property)}
        >
          <Icon name="close" size={12} />
        </button>
      {/if}
    </span>
  {/if}
{/snippet}

{#snippet pinColorSwatches(disabled: boolean)}
  <div class="canvas-swatches" role="group" aria-label="Color">
    {#each MAP_COLORS as choice (choice.name)}
      <button
        type="button"
        class="canvas-swatch color-swatch"
        aria-pressed={currentPinColor === choice.name}
        aria-label={`Color ${choice.label.toLowerCase()}`}
        title={choice.label}
        data-map-color={choice.name}
        style:--swatch={`var(--ink-${choice.name}-stroke)`}
        {disabled}
        onclick={() => choosePinColor(choice.name)}
      ></button>
    {/each}
    {#if !isCanvasInk(currentPinColor)}
      <span
        class="canvas-swatch color-swatch map-custom-swatch"
        title={`Linked color ${currentPinColor}`}
        style:--swatch={currentPinColor}
        aria-label={`Linked color ${currentPinColor}`}
      ></span>
    {/if}
  </div>
{/snippet}

{#snippet pinIconPicker(disabled: boolean, emojiTarget: "selection" | "next")}
  <div class="map-icon-grid" role="group" aria-label="Pin icon">
    {#each MAP_PIN_ICONS as entry (entry.id)}
      <button
        type="button"
        class="map-icon-choice"
        class:active={currentPinIcon === entry.id}
        aria-pressed={currentPinIcon === entry.id}
        aria-label={`Icon ${entry.label}`}
        title={entry.label}
        data-map-icon={entry.id}
        {disabled}
        onclick={() => choosePinIcon(entry.id)}
      >
        <Icon name={entry.icon} size={14} />
      </button>
    {/each}
    <button
      type="button"
      class="map-icon-choice map-icon-emoji-btn"
      class:active={builtinMapPinIconName(currentPinIcon) === null}
      aria-label="Choose emoji icon"
      title="Choose emoji icon"
      data-map-icon-emoji
      {disabled}
      onclick={(event) => void openEmojiPicker(event, emojiTarget)}
    >
      {#if builtinMapPinIconName(currentPinIcon) === null}
        <span class="map-icon-emoji-glyph" aria-hidden="true">
          {currentPinIcon}
        </span>
      {:else}
        <Icon name="smile" size={14} />
      {/if}
    </button>
  </div>
{/snippet}

{#if surfaceMenuOpen && menu && canPaste && onPasteAt}
  {@const surfaceRect = getSurface()?.getBoundingClientRect()}
  <FloatingMenu
    bind:element={menuEl}
    class="canvas-menu floating"
    point={{
      x: (surfaceRect?.left ?? 0) + menu.x,
      y: (surfaceRect?.top ?? 0) + menu.y,
    }}
    placement="bottom-start"
    mode="menu"
    initialFocus="container"
    restoreFocus="escape"
    returnFocusTo={() => getSurface()}
    ariaLabel={isMapMode ? "Map actions" : "Canvas actions"}
    blockContextMenu
    onclose={() => onClosePanel()}
  >
    <button
      type="button"
      role="menuitem"
      data-canvas-paste-action
      onclick={() => {
        const point = { x: menu.x, y: menu.y };
        onAct(() => onPasteAt(point));
      }}
    >
      <Icon name="clipboard" size={14} />
      <span>Paste</span>
      <kbd>Ctrl V</kbd>
    </button>
  </FloatingMenu>
{/if}

{#if actionsOpen && menu}
  {@const surfaceRect = getSurface()?.getBoundingClientRect()}
  <FloatingMenu
    bind:element={menuEl}
    class="canvas-menu floating"
    point={{
      x: (surfaceRect?.left ?? 0) + menu.x,
      y: (surfaceRect?.top ?? 0) + menu.y,
    }}
    placement="bottom-start"
    mode="menu"
    initialFocus="container"
    restoreFocus="escape"
    returnFocusTo={() => getSurface()}
    ariaLabel="Object actions"
    blockContextMenu
    onclose={() => onClosePanel()}
  >
    {#if canWrite}
      {#if menuDot !== null}
        <button
          type="button"
          role="menuitem"
          onclick={() => {
            const dot = menuDot;
            if (dot !== null) onAct(() => onRemoveDots([dot]));
          }}
        >
          <Icon name="close" size={14} />
          <span>Remove dot</span>
        </button>
      {/if}
      {#if editedArrow && editedArrow.points.length > 0}
        <button
          type="button"
          role="menuitem"
          onclick={() => onAct(() => onRemoveDots("all"))}
        >
          <Icon name="arrow" size={14} />
          <span>Remove all dots</span>
        </button>
        <span class="canvas-menu-divider" role="separator"></span>
      {/if}
      <button type="button" role="menuitem" onclick={onOpenProperties}>
        <Icon name="palette" size={14} />
        <span>Properties…</span>
      </button>
      {#if selectedImageFit}
        {#if selectedImageFit.fit !== "fit"}
          <button
            type="button"
            role="menuitem"
            onclick={() => onAct(() => chooseImageFit("fit"))}
          >
            <Icon name="image-fit" size={14} />
            <span>Fit image</span>
          </button>
        {/if}
        {#if selectedImageFit.fit !== "fill"}
          <button
            type="button"
            role="menuitem"
            onclick={() => onAct(() => chooseImageFit("fill"))}
          >
            <Icon name="image-fill" size={14} />
            <span>Fill with image</span>
          </button>
        {/if}
      {/if}
    {/if}
    {#if imageDownload}
      <a
        href={imageDownload.url}
        download={imageDownload.filename}
        role="menuitem"
        class="canvas-menu-link"
        title={`Download ${imageDownload.alt}`}
        onclick={(event) => handleImageDownload(event, imageDownload)}
      >
        <Icon name="download" size={14} />
        <span>Download</span>
      </a>
    {/if}
    {#if canWrite}
      {#if singlePin?.pin?.coordinates}
        {@const pinCoords = singlePin.pin.coordinates}
        {#if onCopyPinCoordinates}
          <button
            type="button"
            role="menuitem"
            onclick={() =>
              onAct(() => onCopyPinCoordinates(pinCoords.lat, pinCoords.lng))}
          >
            <Icon name="copy" size={14} />
            <span>Copy coordinates</span>
          </button>
        {/if}
        <a
          href={osmExternalUrl(pinCoords.lat, pinCoords.lng)}
          target="_blank"
          rel="noopener noreferrer"
          referrerpolicy="no-referrer"
          role="menuitem"
          class="map-menu-link"
          onclick={() => onClosePanel()}
        >
          <Icon name="external-link" size={14} />
          <span>Open in OpenStreetMap</span>
        </a>
      {/if}
      {#if canRenameSingle}
        <button type="button" role="menuitem" onclick={onRenameSelected}>
          <Icon name="pencil" size={14} />
          <span>Rename</span>
        </button>
      {/if}
      {#if canGroup}
        <button
          type="button"
          role="menuitem"
          onclick={() => onAct(onGroupSelected)}
        >
          <Icon name="list" size={14} />
          <span>Group</span>
          <kbd>Ctrl G</kbd>
        </button>
      {/if}
      {#if canUngroup}
        <button
          type="button"
          role="menuitem"
          onclick={() => onAct(onUngroupSelected)}
        >
          <Icon name="list" size={14} />
          <span>Ungroup</span>
          <kbd>Ctrl ⇧ G</kbd>
        </button>
      {/if}
      <button
        type="button"
        role="menuitem"
        onclick={() => onAct(onDuplicateSelected)}
      >
        <Icon name="copy" size={14} />
        <span>Duplicate</span>
        <kbd>Ctrl D</kbd>
      </button>
      <span class="canvas-menu-divider" role="separator"></span>
      {#each LAYERS.toReversed() as layer (layer.move)}
        <button
          type="button"
          role="menuitem"
          onclick={() =>
            onAct(() =>
              onLayer(
                selected.map((object) => object.id),
                layer.move,
              ),
            )}
        >
          <span class="canvas-menu-glyph" aria-hidden="true">
            {layer.glyph}
          </span>
          <span>{layer.label}</span>
        </button>
      {/each}
      <span class="canvas-menu-divider" role="separator"></span>
      <button
        type="button"
        role="menuitem"
        class="danger"
        onclick={() => onAct(onRemoveSelected)}
      >
        <Icon name="trash" size={14} />
        <span>Delete</span>
        <kbd>Del</kbd>
      </button>
    {/if}
  </FloatingMenu>
{/if}

{#if (canWrite && (menuOpen || ((shapeTool || tool === "arrow" || tool === "pin") && !nextPanelCollapsed))) || (isMapMode && !canWrite && menuOpen && singlePin !== null)}
  {@const tabs = showPinPanel
    ? []
    : [
        { id: "card", label: "Card", show: !onlyText && !onlyFrameless },
        { id: "text", label: "Text", show: !onlyArrows && !onlyBlocks },
        {
          id: "image",
          label: "Image",
          show: onlyFrameless || panelImage !== null,
        },
        { id: "link", label: "Link", show: panelLink !== null },
        {
          id: "position",
          label: "Position",
          show:
            menuOpen &&
            single !== null &&
            single.shape !== "arrow" &&
            single.shape !== "pin",
        },
      ].filter((entry) => entry.show)}
  {@const tab = tabs.some((entry) => entry.id === panelTab)
    ? panelTab
    : ((tabs[0]?.id as PanelTab | undefined) ?? "card")}
  <div
    bind:this={panelEl}
    class="canvas-panel"
    class:map-panel={showPinPanel || isMapMode}
    class:floating={menuOpen}
    class:tool-preset-panel={!menuOpen}
    role="group"
    tabindex="-1"
    aria-label={menuOpen
      ? singlePin
        ? "Pin properties"
        : "Object properties"
      : tool === "pin"
        ? "Style of the next pin"
        : "Style of the next object"}
    style:position-anchor={!menuOpen ? toolAnchorName : undefined}
    style:left={menuOpen
      ? floatingLeft !== null
        ? `${floatingLeft}px`
        : menu
          ? `${menu.x}px`
          : undefined
      : fallbackLeft !== null
        ? `${fallbackLeft}px`
        : undefined}
    style:top={menuOpen
      ? floatingTop !== null
        ? `${floatingTop}px`
        : menu
          ? `${menu.y}px`
          : undefined
      : fallbackTop !== null
        ? `${fallbackTop}px`
        : undefined}
    style:max-height={menuOpen && floatingMaxHeight !== null
      ? `${floatingMaxHeight}px`
      : undefined}
    style:visibility={menuOpen
      ? !floatingVisible || floatingLeft === null
        ? "hidden"
        : undefined
      : !ANCHOR_POS &&
          isToolPresetPanel &&
          (fallbackLeft === null || !fallbackVisible)
        ? "hidden"
        : undefined}
  >
    <div class="canvas-panel-head">
      <strong>{panelTitle}</strong>
      <button
        type="button"
        class="canvas-panel-close"
        aria-label={menuOpen ? "Close properties" : "Hide style panel"}
        title={menuOpen ? "Close properties (Esc)" : "Hide style panel"}
        onclick={onClosePanel}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
    {#if showPinPanel}
      <div class="canvas-tabpanel">
        {#if !menuOpen && tool === "pin"}
          <div class="canvas-field wide">
            <span class="canvas-field-name">Icon</span>
            {@render pinIconPicker(false, "next")}
          </div>
          <div class="canvas-field wide">
            <span class="canvas-field-name">Color</span>
            {@render pinColorSwatches(false)}
          </div>
        {:else if singlePin && singlePin.pin}
          {@const pinMeta = singlePin.pin}
          {#if !canWrite}
            <div class="map-reader-card">
              <div class="map-reader-pin-row">
                <span
                  class="map-reader-badge"
                  style:--map-pin-bg={mapColorCss(pinMeta.color)}
                >
                  {#if builtinMapPinIconName(pinMeta.icon)}
                    <Icon
                      name={builtinMapPinIconName(pinMeta.icon) ?? "pin-dot"}
                      size={16}
                    />
                  {:else}
                    <span>{pinMeta.icon}</span>
                  {/if}
                </span>
                <span class="map-reader-name">
                  {singlePin.text || "Unnamed pin"}
                </span>
              </div>

              {#if pinMeta.links.coordinates}
                {@const coordLink = pinMeta.links.coordinates}
                <div class="map-reader-meta">
                  {#if pinMeta.coordinatesStatus === "redacted"}
                    <span class="muted small">Linked location is redacted.</span>
                  {:else if onOpenLinkedSource}
                    <button
                      type="button"
                      class="map-card-source-link"
                      onclick={() =>
                        onOpenLinkedSource(coordLink.$ref, coordLink.property)}
                    >
                      <Icon name="link" size={12} />
                      <span>{linkLabel(coordLink)}</span>
                    </button>
                  {:else}
                    <span class="muted small">{linkLabel(coordLink)}</span>
                  {/if}
                </div>
              {:else if pinMeta.coordinates}
                <p class="map-reader-coords">
                  {formatCoordinates(
                    pinMeta.coordinates.lat,
                    pinMeta.coordinates.lng,
                  )}
                </p>
              {/if}

              {#if pinMeta.links.name && onOpenLinkedSource}
                {@const nameLink = pinMeta.links.name}
                <div class="map-reader-meta">
                  <button
                    type="button"
                    class="map-card-source-link"
                    onclick={() =>
                      onOpenLinkedSource(nameLink.$ref, nameLink.property)}
                  >
                    <Icon name="link" size={12} />
                    <span>{linkLabel(nameLink)}</span>
                  </button>
                </div>
              {/if}

              {#if pinMeta.coordinates}
                {@const coords = pinMeta.coordinates}
                <div class="map-panel-actions">
                  {#if onCopyPinCoordinates}
                    <button
                      type="button"
                      class="secondary small"
                      onclick={() =>
                        onCopyPinCoordinates(coords.lat, coords.lng)}
                    >
                      <Icon name="copy" size={13} />
                      <span>Copy coordinates</span>
                    </button>
                  {/if}
                  <a
                    href={osmExternalUrl(coords.lat, coords.lng)}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerpolicy="no-referrer"
                    class="map-panel-ext-link"
                  >
                    <Icon name="external-link" size={13} />
                    <span>Open in OSM</span>
                  </a>
                </div>
              {/if}
            </div>
          {:else}
            <div class="canvas-field wide">
              <div class="canvas-field-head">
                <label class="canvas-field-name" for={nameInputId}>Name</label>
                {@render pinInlineLink(singlePin, "name", pinMeta.links.name)}
              </div>
              <input
                bind:this={pinNameInputEl}
                id={nameInputId}
                type="text"
                class="map-panel-input"
                bind:value={nameDraft}
                maxlength={MAX_MAP_LABEL_LENGTH}
                placeholder="Pin name"
                disabled={isPinPropLocked(singlePin, "name")}
                onblur={commitPinOrArrowName}
                onkeydown={handlePinNameKeydown}
              />
            </div>

            <div class="canvas-field wide">
              <div class="canvas-field-head">
                <label class="canvas-field-name" for={locationInputId}>
                  Location
                </label>
                {@render pinInlineLink(
                  singlePin,
                  "coordinates",
                  pinMeta.links.coordinates,
                )}
              </div>
              <div class="map-location-input-row">
                <input
                  id={locationInputId}
                  type="text"
                  class="map-panel-input"
                  bind:value={locationDraft}
                  placeholder="52.3702, 4.8952 or map URL"
                  autocomplete="off"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck={false}
                  disabled={isPinPropLocked(singlePin, "coordinates")}
                  aria-invalid={locationError ? "true" : "false"}
                  aria-describedby={locationError ? locationErrorId : undefined}
                  oninput={() => {
                    if (locationError) locationError = "";
                  }}
                  onblur={() => {
                    if (locationDraft.trim() !== "") commitPinLocation();
                  }}
                  onkeydown={handlePinLocationKeydown}
                />
                {#if pinMeta.coordinates}
                  {@const coords = pinMeta.coordinates}
                  {#if onCopyPinCoordinates}
                    <button
                      type="button"
                      class="icon-button borderless map-mini-icon-btn"
                      aria-label="Copy coordinates"
                      title="Copy coordinates"
                      onclick={() =>
                        onCopyPinCoordinates(coords.lat, coords.lng)}
                    >
                      <Icon name="copy" size={14} />
                    </button>
                  {/if}
                  <a
                    href={osmExternalUrl(coords.lat, coords.lng)}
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
              {#if locationError}
                <p
                  id={locationErrorId}
                  class="map-card-field-error"
                  role="alert"
                >
                  {locationError}
                </p>
              {:else if pinStatusNote(singlePin)}
                <p class="map-card-field-hint" role="status">
                  {pinStatusNote(singlePin)}
                </p>
              {/if}
            </div>

            <div class="canvas-field wide">
              <div class="canvas-field-head">
                <span class="canvas-field-name">Icon</span>
                {@render pinInlineLink(singlePin, "icon", pinMeta.links.icon)}
              </div>
              {@render pinIconPicker(
                isPinPropLocked(singlePin, "icon"),
                "selection",
              )}
            </div>

            <div class="canvas-field wide">
              <div class="canvas-field-head">
                <span class="canvas-field-name">Color</span>
                {@render pinInlineLink(singlePin, "color", pinMeta.links.color)}
              </div>
              {@render pinColorSwatches(isPinPropLocked(singlePin, "color"))}
            </div>
          {/if}
        {:else if onlyPins && canWrite}
          <div class="canvas-field wide">
            <span class="canvas-field-name">Icon</span>
            {@render pinIconPicker(false, "selection")}
          </div>
          <div class="canvas-field wide">
            <span class="canvas-field-name">Color</span>
            {@render pinColorSwatches(false)}
          </div>
        {/if}
      </div>
    {:else}
    {#if tabs.length > 1}
      <!-- svelte-ignore a11y_interactive_supports_focus -->
      <div
        class="canvas-tabs"
        role="tablist"
        aria-label="Properties"
        onkeydown={(event) => handleTablistKeydown(event, tabs)}
      >
        {#each tabs as entry (entry.id)}
          <button
            type="button"
            id={`${uid}-tab-${entry.id}`}
            role="tab"
            aria-selected={tab === entry.id}
            tabindex={tab === entry.id ? 0 : -1}
            class:active={tab === entry.id}
            onclick={() => onSelectTab(entry.id as PanelTab)}
          >
            {entry.label}
          </button>
        {/each}
      </div>
    {/if}

    <div
      class="canvas-tabpanel"
      role="tabpanel"
      aria-labelledby={tabs.length > 1 ? `${uid}-tab-${tab}` : undefined}
    >
      {#if tab === "card"}
        {#if menuOpen && isMapMode && single?.shape === "arrow"}
          <div class="canvas-field wide">
            <div class="canvas-field-head">
              <label class="canvas-field-name" for={arrowLabelInputId}>
                Label
              </label>
              {#if isSingleLegacyLink}
                {@render pinInlineLink(single, "name", single.links.text)}
              {/if}
            </div>
            <input
              id={arrowLabelInputId}
              type="text"
              class="map-panel-input"
              bind:value={nameDraft}
              maxlength={MAX_MAP_LABEL_LENGTH}
              placeholder="Optional label"
              disabled={isPinPropLocked(single, "name")}
              onblur={commitPinOrArrowName}
              onkeydown={handlePinNameKeydown}
            />
          </div>
        {/if}
        {#if onlyArrows && hasArrows && !onlyLegacyLinks}
                    <div class="canvas-field">
            <span class="canvas-field-name">Bend</span>
            {@render choices("arrow_style", ARROW_BENDS, arrowStyleValue)}
          </div>
        {/if}
        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <span class="canvas-field-name">Stroke</span>
            {#if isSingleLegacyLink && single}
              {@render pinInlineLink(single, "color", single.links.stroke)}
            {:else}
              {@render inlineLink("stroke")}
            {/if}
          </div>
          {#if onlyLegacyLinks}
            {@render pinColorSwatches(
              isSingleLegacyLink && single
                ? isPinPropLocked(single, "color")
                : false,
            )}
          {:else}
            {@render inks("stroke")}
          {/if}
        </div>
        {#if !onlyArrows && !onlyText}
          <div class="canvas-field wide">
            <div class="canvas-field-head">
              <span class="canvas-field-name">Background</span>
              {@render inlineLink("fill")}
            </div>
            {@render inks("fill")}
          </div>
        {/if}
        {#if !onlyText}
          {#if !onlyLegacyLinks}
            {@render strokeWidthField()}
          {/if}
          <div class="canvas-field">
            <span class="canvas-field-name">Border</span>
            {@render choices(
              "stroke_style",
              onlyArrows
                ? STROKE_STYLES.filter((choice) => choice.value !== "none")
                : STROKE_STYLES,
              onlyArrows
                ? arrowLineStyle(panelStyle.stroke_style)
                : panelStyle.stroke_style,
            )}
          </div>
        {/if}
        {#if onlyLegacyLinks}
          <div class="canvas-field wide">
            <span class="canvas-field-name">Arrow</span>
            <div class="canvas-swatches">
              {#each ARROW_HEAD_CHOICES as choice (choice.value)}
                <button
                  type="button"
                  class="canvas-width canvas-choice"
                  class:active={currentArrowHeads === choice.value}
                  aria-pressed={currentArrowHeads === choice.value}
                  aria-label={choice.label}
                  title={choice.label}
                  onclick={() => chooseArrowHeads(choice.value)}
                >
                  <Icon name={choice.icon} />
                </button>
              {/each}
            </div>
          </div>
          {#if isSingleLegacyLink}
            <div class="map-panel-actions">
              <button
                type="button"
                class="secondary small"
                onclick={reverseLegacyLink}
              >
                <Icon name="refresh" size={13} />
                <span>Reverse</span>
              </button>
            </div>
          {/if}
        {/if}
        {#if hasArrows && !onlyArrows}
                    <div class="canvas-field">
            <span class="canvas-field-name">Bend</span>
            {@render choices("arrow_style", ARROW_BENDS, arrowStyleValue)}
          </div>
        {/if}
        {#if hasCorners}
          <div class="canvas-field">
            <span class="canvas-field-name">Corners</span>
            {@render choices("corner", CORNERS, panelStyle.corner)}
          </div>
        {/if}
        {#if showBlockValueLink && single}
          {@render textLinkBlock(single)}
        {/if}
      {:else if tab === "text"}
                <div class="canvas-field wide">
          <div class="canvas-field-head">
            <span class="canvas-field-name">Color</span>
            {@render inlineLink("text_color")}
          </div>
          {@render inks("text_color")}
        </div>
        <div class="canvas-field">
          <span class="canvas-field-name">Size</span>
          <div class="canvas-swatches" role="group" aria-label="Text size">
            {#each CANVAS_FONT_SIZES as size (size.value)}
              <button
                type="button"
                class="canvas-width canvas-size-choice"
                class:active={textStyle.font_size === size.value}
                aria-pressed={textStyle.font_size === size.value}
                aria-label={size.label}
                title={size.label}
                data-choice={`font_size:${size.value}`}
                onclick={() => onApplyStyle({ font_size: size.value })}
              >
                {size.short}
              </button>
            {/each}
          </div>
        </div>
        <div class="canvas-field">
          <span class="canvas-field-name">Horizontal</span>
          {@render choices("text_align", TEXT_ALIGNS, textStyle.text_align)}
        </div>
        <div class="canvas-field">
          <span class="canvas-field-name">Vertical</span>
          {@render choices("text_valign", TEXT_VALIGNS, textStyle.text_valign)}
        </div>
        {#if canLinkSingle && single}
                    {@render textLinkBlock(single)}
        {/if}
      {:else if tab === "image"}
        {#if panelImage}
          <div class="canvas-field">
            <span class="canvas-field-name">Fit</span>
            {@render choices(
              "fit",
              IMAGE_FITS,
              panelImage.fit ?? "",
              chooseImageFit,
            )}
          </div>
        {/if}
        <div class="canvas-field wide">
          <div class="canvas-field-head">
            <span class="canvas-field-name">Stroke</span>
            {@render inlineLink("stroke")}
          </div>
          {@render inks("stroke")}
        </div>
        {@render strokeWidthField()}
        <div class="canvas-field">
          <span class="canvas-field-name">Border</span>
          {@render choices(
            "stroke_style",
            STROKE_STYLES,
            panelStyle.stroke_style,
          )}
        </div>
        <div class="canvas-field">
          <span class="canvas-field-name">Corners</span>
          {@render choices("corner", CORNERS, panelStyle.corner)}
        </div>
        {#if imageDownload}
          <div class="canvas-panel-actions">
            <a
              href={imageDownload.url}
              download={imageDownload.filename}
              class="canvas-panel-action-link"
              title={`Download ${imageDownload.alt}`}
              onclick={(event) => handleImageDownload(event, imageDownload)}
            >
              <Icon name="download" size={13} />
              <span>Download</span>
            </a>
          </div>
        {/if}
      {:else if tab === "link" && panelLink}
        <div class="canvas-field">
          <span class="canvas-field-name">Card</span>
          {@render choices(
            "layout",
            LINK_LAYOUTS,
            panelLink.layout,
            chooseLinkLayout,
          )}
        </div>
      {:else if tab === "position" && single}
        {@const posScale = isMapMode ? (single.visualScale ?? 1) : 1}
                <div class="canvas-position-grid">
          {#each POSITION_PROPERTIES as field (field.key)}
            {@const fieldScale =
              field.key === "width" || field.key === "height" ? posScale : 1}
            <label class="canvas-pos-field">
              <span class="canvas-field-name">{field.label}</span>
              <input
                type="number"
                class="canvas-pos-input"
                aria-label={field.label}
                value={Math.round(single[field.key] / fieldScale)}
                disabled={isLocked(single, field.key)}
                onchange={(event) =>
                  commitPositionValue(field.key, event.currentTarget)}
                onkeydown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitPositionValue(field.key, event.currentTarget);
                    event.currentTarget.blur();
                  }
                }}
              />
            </label>
          {/each}
        </div>
        {#if panelScale}
                    <div class="canvas-field">
            <span class="canvas-field-name">Scale</span>
            <div class="canvas-scale">
              <span class="canvas-scale-value" data-canvas-scale>
                {Math.round(panelScale.scale * 100)}%
              </span>
              <button
                type="button"
                class="canvas-scale-reset"
                disabled={panelScale.fixed}
                onclick={resetScale}
              >
                Reset to 100%
              </button>
            </div>
          </div>
        {/if}
      {/if}
    </div>
    {/if}
  </div>
{/if}

{#if emojiAnchor && EmojiPickerComponent}
  {@const activeEmoji = emojiAnchor}
  <EmojiPickerComponent
    x={activeEmoji.x}
    y={activeEmoji.y}
    anchor={activeEmoji.anchor}
    ariaLabel="Choose pin emoji"
    onpick={handlePickEmoji}
    onclose={() => closeEmojiPicker(true)}
  />
{/if}
