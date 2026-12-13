import { cacheJson } from '@/lib/api/offline'
import { setBlockFields } from '@/lib/api/wasm'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { writePageBlocks } from '@/lib/app/page/pageDocument.svelte'
import { findPageSection } from '@/lib/app/page/pageSections.svelte'
import type { MapObjectId } from '@/lib/models/ids'
import {
  clampMapHeight,
  type MapDisplayConfig,
  type MapStyle,
  mapDisplayPatchToCrdtFields,
} from '@/lib/models/map/map'
import { MAP_STYLE_KEY, mapState } from './map.svelte'

/**
 * Map height persistence, selection/refit requests, and device style
 * preferences (`FR-MAP-026`, `FR-MAP-027`, `FR-COLLAB-091`).
 */

let selectKey = 0

/** Remember pin/link style chosen in the style panel on this device only. */
export function chooseMapStyle(style: MapStyle): void {
  mapState.nextStyle = style
  cacheJson(MAP_STYLE_KEY, style)
}

/**
 * FR-MAP-026, FR-COLLAB-091: persist the resized map height in `map:fields`
 * (`<sectionId>|height`) without recording a page history step.
 */
export async function setMapHeight(
  sectionId: string,
  height: number,
): Promise<void> {
  if (!requirePageWrite()) return
  if (findPageSection(sectionId)?.type !== 'map') return
  const clamped = clampMapHeight(height)
  writePageBlocks((page, made) =>
    made(setBlockFields(page, sectionId, { height: clamped })),
  )
}

/**
 * FR-MAP-038, FR-COLLAB-091: persist map display configuration overrides in
 * `map:fields` without recording a page history step; fields equal to defaults
 * are cleared (`null`) so stored maps stay minimal.
 */
export async function setMapDisplayFields(
  sectionId: string,
  patch: Partial<MapDisplayConfig>,
): Promise<void> {
  if (!requirePageWrite()) return
  if (findPageSection(sectionId)?.type !== 'map') return
  const fields = mapDisplayPatchToCrdtFields(patch)
  if (Object.keys(fields).length === 0) return
  writePageBlocks((page, made) =>
    made(setBlockFields(page, sectionId, fields)),
  )
}

/** Ask the map to select `ids` (and optionally refit bounds to include them). */
export function requestMapSelection(
  sectionId: string,
  ids: MapObjectId[],
  options: { fit?: boolean; openProperties?: boolean } = {},
): void {
  selectKey += 1
  mapState.selectRequest = {
    sectionId,
    ids,
    key: selectKey,
    ...(options.fit ? { fit: true } : {}),
    ...(options.openProperties ? { openProperties: true } : {}),
  }
}

/** Drop open link editor state when a map block leaves the page. */
export function forgetMapState(sectionId: string): void {
  if (mapState.linkEditor?.sectionId === sectionId) {
    mapState.linkEditor = null
  }
}
