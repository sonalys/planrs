<script lang="ts">
  import type { Snippet } from "svelte";
  import type { AwarenessPresence } from "@/lib/collab/awareness";
  import CanvasBlock, {
    type CanvasMapConfig,
    type CanvasMapRectConverter,
  } from "@/lib/components/canvas/CanvasBlock.svelte";
  import type {
    CanvasObjectsClipboardPayload,
    MapObjectsClipboardPayload,
  } from "@/lib/editor/pageClipboard";
  import type {
    CanvasChange,
    CanvasInk,
    CanvasLink,
    CanvasObject,
    CanvasObjectInit,
    Point,
  } from "@/lib/models/canvas/canvas";
  import type {
    CanvasObjectId,
    DocumentId,
    MapObjectId,
    UserId,
  } from "@/lib/models/ids";
  import {
    MAP_DEFAULT_HEIGHT,
    MAP_DEFAULT_STYLE,
    type MapChange,
    type MapCoordinates,
    type MapDisplayConfig,
    type MapLinkInit,
    type MapLinkableProperty,
    type MapObject,
    type MapPinInit,
    type MapStyle,
    type MapViewportBounds,
    mapLinkToCanvasObject,
    mapPinToCanvasObject,
    normalizeMapDisplay,
  } from "@/lib/models/map/map";
  import type { ImageBlockConfig } from "@/lib/models/types";

  interface Props {
    sectionId: string;
    objects: readonly (MapObject | CanvasObject)[];
    height?: number;
    display?: MapDisplayConfig;
    canWrite?: boolean;
    networkOnline?: boolean;
    people?: AwarenessPresence[];
    style?: MapStyle;
    linkLabel?: (link: CanvasLink) => string;
    onstyle?: (style: MapStyle) => void;
    ondisplaychange?: (patch: Partial<MapDisplayConfig>) => void;
    oncreatepin?: (init: MapPinInit) => Promise<MapObjectId | null>;
    oncreatelink?: (init: MapLinkInit) => Promise<MapObjectId | null>;
    oncreate?: (values: CanvasObjectInit) => Promise<CanvasObjectId | null>;
    onchange?: (changes: MapChange[]) => void;
    oncanvaschange?: (changes: CanvasChange[]) => void;
    onremove?: (ids: MapObjectId[]) => void;
    onduplicate?: (ids: MapObjectId[]) => Promise<MapObjectId[]>;
    oncopyobjects?: (
      ids: MapObjectId[],
    ) => { payload: string; plain: string } | null;
    onpasteobjects?: (
      payload: MapObjectsClipboardPayload,
      options: {
        center: MapCoordinates | null;
        viewportBounds: MapViewportBounds | null;
        step: number;
      },
    ) => Promise<MapObjectId[]>;
    onpastefiles?: (
      files: File[],
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    ondropfiles?: (
      files: File[],
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onpasteimageblocks?: (
      images: ImageBlockConfig[],
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onpastelink?: (
      href: string,
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
    ) => void;
    onheight?: (height: number) => void;
    onlink?: (
      objectId: MapObjectId | null,
      property: MapLinkableProperty,
      anchor: string,
    ) => void;
    onunlink?: (objectId: MapObjectId, property: MapLinkableProperty) => void;
    openDocumentReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void;
    onopenuser?: (id: UserId) => void;
    onexit?: (direction: -1 | 1, sideways?: boolean) => boolean | undefined;
    onblockend?: () => boolean;
    linkForm?: Snippet;
    selectRequest?: {
      ids: MapObjectId[];
      key: number;
      fit?: boolean;
      openProperties?: boolean;
    } | null;
    canUndo?: boolean;
    canRedo?: boolean;
    onundo?: () => void;
    onredo?: () => void;
    sharePlacementActive?: boolean;
    sharePlacementBusy?: boolean;
    onshareplace?: (
      atScreen: Point,
      toStoredRect: CanvasMapRectConverter,
      zoom: number,
    ) => void;
  }

  let {
    sectionId,
    objects = [],
    height = MAP_DEFAULT_HEIGHT,
    display,
    canWrite = false,
    networkOnline = true,
    people = [],
    style: externalStyle,
    linkLabel = (link) => link.property,
    onstyle,
    ondisplaychange,
    oncreatepin,
    oncreatelink,
    oncreate,
    onchange,
    oncanvaschange,
    onremove,
    onduplicate,
    oncopyobjects,
    onpasteobjects,
    onpastefiles,
    ondropfiles,
    onpasteimageblocks,
    onpastelink,
    onheight,
    onlink,
    onunlink,
    openDocumentReference,
    onopenuser,
    onexit,
    onblockend,
    linkForm,
    selectRequest = null,
    canUndo = false,
    canRedo = false,
    onundo,
    onredo,
    sharePlacementActive = false,
    sharePlacementBusy = false,
    onshareplace,
  }: Props = $props();

  let ownStyle = $state<MapStyle>({ ...MAP_DEFAULT_STYLE });
  const activeStyle = $derived(externalStyle ?? ownStyle);
  const normalizedDisplay = $derived(normalizeMapDisplay(display));

  function isLegacyMapObject(
    item: MapObject | CanvasObject,
  ): item is MapObject {
    return "kind" in item && (item.kind === "pin" || item.kind === "link");
  }

  const canvasObjects = $derived.by<CanvasObject[]>(() =>
    objects.map((item) => {
      if (!isLegacyMapObject(item)) return item;
      return item.kind === "pin"
        ? mapPinToCanvasObject(item)
        : mapLinkToCanvasObject(item);
    }),
  );

  function toMapChange(change: CanvasChange): MapChange | null {
    const v = change.values;
    const out: MapChange["values"] = {};
    if (v.coordinates !== undefined) out.coordinates = v.coordinates;
    if (v.name !== undefined) out.name = v.name;
    else if (v.text !== undefined) out.name = v.text;
    if (v.icon !== undefined) out.icon = v.icon;
    if (v.color !== undefined) out.color = v.color;
    else if (v.stroke !== undefined) out.color = v.stroke;
    if (
      v.stroke_style === "solid" ||
      v.stroke_style === "dashed" ||
      v.stroke_style === "dotted"
    ) {
      out.stroke_style = v.stroke_style;
    }
    if (v.arrow !== undefined) out.arrow = v.arrow;
    if (v.start) out.start = v.start as unknown as MapObjectId;
    if (v.end) out.end = v.end as unknown as MapObjectId;
    return Object.keys(out).length > 0
      ? { id: change.id as unknown as MapObjectId, values: out }
      : null;
  }

  async function handleCreate(
    init: CanvasObjectInit,
  ): Promise<CanvasObjectId | null> {
    if (oncreate) return oncreate(init);
    if (init.shape === "arrow" && init.start && init.end && oncreatelink) {
      const id = await oncreatelink({
        start: init.start as unknown as MapObjectId,
        end: init.end as unknown as MapObjectId,
        color: init.stroke ?? activeStyle.linkColor,
        stroke_style:
          init.stroke_style === "dashed" || init.stroke_style === "dotted"
            ? init.stroke_style
            : activeStyle.linkStrokeStyle,
        arrow: activeStyle.linkArrow,
      });
      return id as unknown as CanvasObjectId | null;
    }
    return null;
  }

  function handleChange(changes: CanvasChange[]): void {
    if (oncanvaschange) {
      oncanvaschange(changes);
      return;
    }
    if (!onchange) return;
    const mapped = changes
      .map(toMapChange)
      .filter((entry): entry is MapChange => entry !== null);
    if (mapped.length > 0) onchange(mapped);
  }

  const mapConfig = $derived<CanvasMapConfig>({
    display: normalizedDisplay,
    networkOnline,
    pinStyle: { icon: activeStyle.pinIcon, color: activeStyle.pinColor },
    onPinStyle: (patch: { icon?: string; color?: CanvasInk }) => {
      const next: MapStyle = {
        ...activeStyle,
        ...(patch.icon !== undefined ? { pinIcon: patch.icon } : {}),
        ...(patch.color !== undefined ? { pinColor: patch.color } : {}),
      };
      ownStyle = next;
      onstyle?.(next);
    },
    onDisplayChange: ondisplaychange,
    onCreatePin: oncreatepin
      ? async (init) =>
          (await oncreatepin(init)) as unknown as CanvasObjectId | null
      : undefined,
    onPinLink: onlink
      ? (objectId, property, anchor) =>
          onlink(objectId as unknown as MapObjectId | null, property, anchor)
      : undefined,
    onPinUnlink: onunlink
      ? (objectId, property) =>
          onunlink(objectId as unknown as MapObjectId, property)
      : undefined,
    onOpenLinkedSource: openDocumentReference
      ? (docId, property) => openDocumentReference(docId, null, property)
      : undefined,
    onPasteMapObjects: onpasteobjects
      ? async (
          payload: MapObjectsClipboardPayload | CanvasObjectsClipboardPayload,
          options,
        ) => {
          if (
            "objects" in payload &&
            payload.objects.every((entry) => "kind" in entry || !("type" in entry))
          ) {
            return (await onpasteobjects(
              payload as MapObjectsClipboardPayload,
              {
                center: options.center,
                viewportBounds: options.viewportBounds,
                step: options.step,
              },
            )) as unknown as CanvasObjectId[];
          }
          return [];
        }
      : undefined,
    onDuplicateMap: onduplicate
      ? async (ids) =>
          (await onduplicate(
            ids as unknown as MapObjectId[],
          )) as unknown as CanvasObjectId[]
      : undefined,
    onPasteFilesMap: onpastefiles,
    onDropFilesMap: ondropfiles,
    onPasteImageBlocksMap: onpasteimageblocks,
    onPasteLinkMap: onpastelink,
    onSharePlaceMap: onshareplace,
  });

  const mappedSelectRequest = $derived(
    selectRequest
      ? {
          ids: selectRequest.ids as unknown as CanvasObjectId[],
          key: selectRequest.key,
          fit: selectRequest.fit,
          openProperties: selectRequest.openProperties,
        }
      : null,
  );
</script>

<CanvasBlock
  {sectionId}
  objects={canvasObjects}
  {height}
  {canWrite}
  {people}
  {linkLabel}
  oncreate={handleCreate}
  onchange={handleChange}
  onremove={(ids) => onremove?.(ids as unknown as MapObjectId[])}
  onduplicate={async (ids) =>
    onduplicate
      ? ((await onduplicate(
          ids as unknown as MapObjectId[],
        )) as unknown as CanvasObjectId[])
      : []}
  onlayer={() => {}}
  onheight={(nextHeight) => onheight?.(nextHeight)}
  onlink={() => {}}
  onunlink={() => {}}
  {onopenuser}
  {onexit}
  {onblockend}
  {linkForm}
  oncopyobjects={oncopyobjects
    ? (ids) => oncopyobjects(ids as unknown as MapObjectId[])
    : undefined}
  selectRequest={mappedSelectRequest}
  map={mapConfig}
  {canUndo}
  {canRedo}
  {onundo}
  {onredo}
  {sharePlacementActive}
  {sharePlacementBusy}
/>
