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
import {
  clearMapCanvasCache,
  clearMapObjectCache,
  MAP_STYLE_KEY,
  mapState,
} from './map.svelte'

let selectKey = 0

export function chooseMapStyle(style: MapStyle): void {
  mapState.nextStyle = style
  cacheJson(MAP_STYLE_KEY, style)
}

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

export async function setMapDisplayFields(
  sectionId: string,
  patch: Partial<MapDisplayConfig>,
): Promise<void> {
  if (!requirePageWrite()) return
  if (findPageSection(sectionId)?.type !== 'map') return
  const fields = mapDisplayPatchToCrdtFields(patch)
  if (Object.keys(fields).length === 0) return
  writePageBlocks((page, made) => made(setBlockFields(page, sectionId, fields)))
}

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

export function forgetMapState(sectionId: string): void {
  clearMapObjectCache(sectionId)
  clearMapCanvasCache(sectionId)
  if (mapState.linkEditor?.sectionId === sectionId) {
    mapState.linkEditor = null
  }
}
