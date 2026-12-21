import type { MapObjectId } from '@/lib/models/ids'
import { wrapLng } from './mapGeometry'
import type { MapColor, MapLinkObject } from './mapTypes'
import type { MapViewportSize } from './mapVirtualizer'

export const MAP_LOD_CLUSTER_MIN_COUNT = 3
export const MAP_LOD_CLUSTER_RADIUS_PX = 24
export const MAP_LOD_DOT_DISTANCE_PX = 24
export const MAP_LOD_LABEL_PADDING_PX = 3
export const MAP_LOD_LINK_LABEL_MIN_SEGMENT_PX = 72

const MAP_LOD_LINK_LABEL_SEGMENT_CLEARANCE_PX = 24

const MAP_LOD_CLUSTER_MERGE_DISTANCE_PX = 34
const MAP_LOD_CLUSTER_DOT_CLEARANCE_PX = 8

const MAP_LOD_LABEL_HEIGHT_PX = 20
const MAP_LOD_LABEL_OFFSET_Y_PX = 4
const MAP_LOD_LABEL_MIN_WIDTH_PX = 34
const MAP_LOD_LABEL_MAX_WIDTH_PX = 144
const MAP_LOD_LABEL_CHAR_WIDTH_PX = 6.8
const MAP_LOD_LABEL_HORIZONTAL_PADDING_PX = 16

const MAP_LOD_LINK_LABEL_HEIGHT_PX = 22
const MAP_LOD_LINK_LABEL_MIN_WIDTH_PX = 36
const MAP_LOD_LINK_LABEL_MAX_WIDTH_PX = 156
const MAP_LOD_LINK_LABEL_CHAR_WIDTH_PX = 7.2
const MAP_LOD_LINK_LABEL_HORIZONTAL_PADDING_PX = 18

const MAP_LOD_FULL_PIN_HALF_W_PX = 19
const MAP_LOD_FULL_PIN_HEIGHT_PX = 42
const MAP_LOD_DOT_HALF_PX = 10

const MAP_LOD_LABEL_GRID_CELL_W = 160
const MAP_LOD_LABEL_GRID_CELL_H = 36
const GRID_KEY_OFFSET = 524_288
const GRID_KEY_STRIDE = 1_048_576

export interface MapLodPinInput {
  readonly id: MapObjectId
  readonly x: number
  readonly y: number
  readonly lat: number
  readonly lng: number
  readonly name: string
  readonly color: MapColor
  readonly protected: boolean
}

export interface MapLodCluster {
  readonly id: string
  readonly pinIds: readonly MapObjectId[]
  readonly count: number
  readonly x: number
  readonly y: number
  readonly lat: number
  readonly lng: number
  readonly bounds: [[number, number], [number, number]]
  readonly color: MapColor
  readonly ariaLabel: string
}

export type MapPinRenderMode = 'full' | 'dot'

export interface MapLodState {
  readonly clusterPinIds: ReadonlyMap<MapObjectId, string>
  readonly clusters: readonly MapLodCluster[]
  readonly dotPinIds: ReadonlySet<MapObjectId>
  readonly labeledPinIds: ReadonlySet<MapObjectId>
}

export interface MapLodResult extends MapLodState {
  readonly visiblePinModes: ReadonlyMap<MapObjectId, MapPinRenderMode>
  readonly clustersById: ReadonlyMap<string, MapLodCluster>
}

export interface MapLodObstacle {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
}

export interface MapLodObstaclePin {
  readonly x: number
  readonly y: number
  readonly mode: MapPinRenderMode
  readonly label: string
}

export interface MapLodObstacleCluster {
  readonly x: number
  readonly y: number
  readonly count: number
}

export interface MapLodLinkLabelInput {
  readonly key: string
  readonly midX: number
  readonly midY: number
  readonly name: string
  readonly fullLength: number
  readonly clippedLength: number
  readonly protected: boolean
}

export type MapLinkEndpointTarget =
  | { readonly kind: 'pin'; readonly id: MapObjectId }
  | { readonly kind: 'cluster'; readonly id: string }

export interface ResolvedMapLink {
  readonly key: string
  readonly link: MapLinkObject
  readonly startTarget: MapLinkEndpointTarget
  readonly endTarget: MapLinkEndpointTarget
  readonly count: number
  readonly aggregated: boolean
  readonly selected: boolean
}

export const EMPTY_MAP_LOD_STATE: MapLodState = {
  clusterPinIds: new Map(),
  clusters: [],
  dotPinIds: new Set(),
  labeledPinIds: new Set(),
}

interface RawCluster {
  indices: number[]
  cx: number
  cy: number
}

interface ScreenRect {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

interface MutableResolvedMapLink {
  key: string
  link: MapLinkObject
  startTarget: MapLinkEndpointTarget
  endTarget: MapLinkEndpointTarget
  count: number
  aggregated: boolean
  selected: boolean
}

function gridKey(cx: number, cy: number): number {
  return (cx + GRID_KEY_OFFSET) * GRID_KEY_STRIDE + (cy + GRID_KEY_OFFSET)
}

function addToSpatialGrid<T>(
  grid: Map<number, T[]>,
  x: number,
  y: number,
  cellSize: number,
  value: T,
): void {
  const cx = Math.floor(x / cellSize)
  const cy = Math.floor(y / cellSize)
  const key = gridKey(cx, cy)
  const bucket = grid.get(key)
  if (bucket) {
    bucket.push(value)
  } else {
    grid.set(key, [value])
  }
}

function queryRadiusIndices(
  grid: ReadonlyMap<number, number[]>,
  candidates: readonly MapLodPinInput[],
  assigned: Uint8Array,
  originX: number,
  originY: number,
  cellSize: number,
  radiusSq: number,
): number[] {
  const cx = Math.floor(originX / cellSize)
  const cy = Math.floor(originY / cellSize)
  const out: number[] = []
  for (let gx = cx - 1; gx <= cx + 1; gx += 1) {
    for (let gy = cy - 1; gy <= cy + 1; gy += 1) {
      const bucket = grid.get(gridKey(gx, gy))
      if (!bucket) continue
      for (const idx of bucket) {
        if (assigned[idx]) continue
        const candidate = candidates[idx]
        if (!candidate) continue
        const dx = candidate.x - originX
        const dy = candidate.y - originY
        if (dx * dx + dy * dy <= radiusSq) {
          out.push(idx)
        }
      }
    }
  }
  return out
}

function centroidOfIndices(
  candidates: readonly MapLodPinInput[],
  indices: readonly number[],
): { cx: number; cy: number } {
  let sx = 0
  let sy = 0
  for (const idx of indices) {
    const p = candidates[idx]
    if (!p) continue
    sx += p.x
    sy += p.y
  }
  const n = indices.length || 1
  return { cx: sx / n, cy: sy / n }
}

function dominantColor(members: readonly MapLodPinInput[]): MapColor {
  const counts = new Map<MapColor, number>()
  let best = members[0]?.color ?? 'blue'
  let bestCount = 0
  for (const member of members) {
    const next = (counts.get(member.color) ?? 0) + 1
    counts.set(member.color, next)
    if (next > bestCount) {
      bestCount = next
      best = member.color
    }
  }
  return best
}

function buildCluster(
  id: string,
  members: readonly MapLodPinInput[],
): MapLodCluster {
  const first = members[0]
  const refLng = first?.lng ?? 0
  let sumX = 0
  let sumY = 0
  let sumLat = 0
  let sumLngDelta = 0
  let minLat = Number.POSITIVE_INFINITY
  let maxLat = Number.NEGATIVE_INFINITY
  let minLngDelta = Number.POSITIVE_INFINITY
  let maxLngDelta = Number.NEGATIVE_INFINITY
  const pinIds: MapObjectId[] = []

  for (const member of members) {
    pinIds.push(member.id)
    sumX += member.x
    sumY += member.y
    sumLat += member.lat
    const delta = ((((member.lng - refLng) % 360) + 540) % 360) - 180
    sumLngDelta += delta
    if (member.lat < minLat) minLat = member.lat
    if (member.lat > maxLat) maxLat = member.lat
    if (delta < minLngDelta) minLngDelta = delta
    if (delta > maxLngDelta) maxLngDelta = delta
  }

  const count = members.length
  const lng = wrapLng(refLng + sumLngDelta / count)
  const lat = sumLat / count
  const minLng = refLng + minLngDelta
  const maxLng = refLng + maxLngDelta

  return {
    id,
    pinIds,
    count,
    x: sumX / count,
    y: sumY / count,
    lat,
    lng,
    bounds: [
      [minLng, minLat],
      [maxLng, maxLat],
    ],
    color: dominantColor(members),
    ariaLabel: `Cluster of ${count} pins`,
  }
}

function clusterObstacleRect(cluster: MapLodObstacleCluster): ScreenRect {
  const halfW = cluster.count >= 100 ? 24 : cluster.count >= 10 ? 18 : 16
  const halfH = cluster.count >= 100 ? 20 : cluster.count >= 10 ? 18 : 16
  return {
    minX: cluster.x - halfW,
    minY: cluster.y - halfH,
    maxX: cluster.x + halfW,
    maxY: cluster.y + halfH,
  }
}

function fullPinObstacleRect(x: number, y: number): ScreenRect {
  return {
    minX: x - MAP_LOD_FULL_PIN_HALF_W_PX,
    minY: y - MAP_LOD_FULL_PIN_HEIGHT_PX,
    maxX: x + MAP_LOD_FULL_PIN_HALF_W_PX,
    maxY: y,
  }
}

function dotPinObstacleRect(x: number, y: number): ScreenRect {
  return {
    minX: x - MAP_LOD_DOT_HALF_PX,
    minY: y - MAP_LOD_DOT_HALF_PX,
    maxX: x + MAP_LOD_DOT_HALF_PX,
    maxY: y + MAP_LOD_DOT_HALF_PX,
  }
}

function estimateLabelRect(x: number, y: number, name: string): ScreenRect {
  const rawWidth =
    Math.ceil(name.length * MAP_LOD_LABEL_CHAR_WIDTH_PX) +
    MAP_LOD_LABEL_HORIZONTAL_PADDING_PX
  const width = Math.max(
    MAP_LOD_LABEL_MIN_WIDTH_PX,
    Math.min(MAP_LOD_LABEL_MAX_WIDTH_PX, rawWidth),
  )
  const halfW = width / 2
  const minY = y + MAP_LOD_LABEL_OFFSET_Y_PX
  return {
    minX: x - halfW,
    minY,
    maxX: x + halfW,
    maxY: minY + MAP_LOD_LABEL_HEIGHT_PX,
  }
}

function estimateLinkLabelWidth(name: string): number {
  const rawWidth =
    Math.ceil(name.length * MAP_LOD_LINK_LABEL_CHAR_WIDTH_PX) +
    MAP_LOD_LINK_LABEL_HORIZONTAL_PADDING_PX
  return Math.max(
    MAP_LOD_LINK_LABEL_MIN_WIDTH_PX,
    Math.min(MAP_LOD_LINK_LABEL_MAX_WIDTH_PX, rawWidth),
  )
}

function estimateLinkLabelRect(
  midX: number,
  midY: number,
  width: number,
): ScreenRect {
  const halfW = width / 2
  const halfH = MAP_LOD_LINK_LABEL_HEIGHT_PX / 2
  return {
    minX: midX - halfW,
    minY: midY - halfH,
    maxX: midX + halfW,
    maxY: midY + halfH,
  }
}

function insertRectInGrid(
  grid: Map<number, ScreenRect[]>,
  rect: ScreenRect,
): void {
  const minCx = Math.floor(rect.minX / MAP_LOD_LABEL_GRID_CELL_W)
  const maxCx = Math.floor(rect.maxX / MAP_LOD_LABEL_GRID_CELL_W)
  const minCy = Math.floor(rect.minY / MAP_LOD_LABEL_GRID_CELL_H)
  const maxCy = Math.floor(rect.maxY / MAP_LOD_LABEL_GRID_CELL_H)
  for (let cx = minCx; cx <= maxCx; cx += 1) {
    for (let cy = minCy; cy <= maxCy; cy += 1) {
      const key = gridKey(cx, cy)
      const bucket = grid.get(key)
      if (bucket) {
        bucket.push(rect)
      } else {
        grid.set(key, [rect])
      }
    }
  }
}

function collidesInGrid(
  grid: ReadonlyMap<number, ScreenRect[]>,
  rect: ScreenRect,
  paddingPx: number,
): boolean {
  const minX = rect.minX - paddingPx
  const minY = rect.minY - paddingPx
  const maxX = rect.maxX + paddingPx
  const maxY = rect.maxY + paddingPx
  const minCx = Math.floor(minX / MAP_LOD_LABEL_GRID_CELL_W)
  const maxCx = Math.floor(maxX / MAP_LOD_LABEL_GRID_CELL_W)
  const minCy = Math.floor(minY / MAP_LOD_LABEL_GRID_CELL_H)
  const maxCy = Math.floor(maxY / MAP_LOD_LABEL_GRID_CELL_H)
  for (let cx = minCx; cx <= maxCx; cx += 1) {
    for (let cy = minCy; cy <= maxCy; cy += 1) {
      const bucket = grid.get(gridKey(cx, cy))
      if (!bucket) continue
      for (const other of bucket) {
        if (
          minX < other.maxX &&
          maxX > other.minX &&
          minY < other.maxY &&
          maxY > other.minY
        ) {
          return true
        }
      }
    }
  }
  return false
}

function isLabelCandidateOnScreen(
  pin: MapLodPinInput,
  viewportSize: MapViewportSize,
): boolean {
  return (
    pin.x >= -MAP_LOD_LABEL_MAX_WIDTH_PX &&
    pin.x <= viewportSize.width + MAP_LOD_LABEL_MAX_WIDTH_PX &&
    pin.y >= -60 &&
    pin.y <= viewportSize.height + 40
  )
}

export function buildMapLodLabelObstacles(
  pins: readonly MapLodObstaclePin[],
  clusters: readonly MapLodObstacleCluster[],
): MapLodObstacle[] {
  const obstacles: MapLodObstacle[] = []
  for (const cluster of clusters) {
    if (!Number.isFinite(cluster.x) || !Number.isFinite(cluster.y)) continue
    obstacles.push(clusterObstacleRect(cluster))
  }
  for (const pin of pins) {
    if (!Number.isFinite(pin.x) || !Number.isFinite(pin.y)) continue
    if (pin.mode === 'dot') {
      obstacles.push(dotPinObstacleRect(pin.x, pin.y))
    } else {
      obstacles.push(fullPinObstacleRect(pin.x, pin.y))
      if (pin.label !== '') {
        obstacles.push(estimateLabelRect(pin.x, pin.y, pin.label))
      }
    }
  }
  return obstacles
}

export function computeMapLodLabels(
  fullPins: readonly MapLodPinInput[],
  clusters: readonly MapLodCluster[],
  viewportSize: MapViewportSize,
  showPinLabels: boolean,
): Set<MapObjectId> {
  const labeled = new Set<MapObjectId>()
  if (!showPinLabels || fullPins.length === 0) return labeled
  if (viewportSize.width <= 0 || viewportSize.height <= 0) {
    for (const pin of fullPins) {
      if (pin.name !== '') labeled.add(pin.id)
    }
    return labeled
  }

  const grid = new Map<number, ScreenRect[]>()
  for (const cluster of clusters) {
    insertRectInGrid(grid, clusterObstacleRect(cluster))
  }

  const normalCandidates: MapLodPinInput[] = []

  for (const pin of fullPins) {
    if (pin.name === '') continue
    if (pin.protected) {
      labeled.add(pin.id)
      insertRectInGrid(grid, estimateLabelRect(pin.x, pin.y, pin.name))
      continue
    }
    if (!isLabelCandidateOnScreen(pin, viewportSize)) continue
    normalCandidates.push(pin)
  }

  for (const pin of normalCandidates) {
    const rect = estimateLabelRect(pin.x, pin.y, pin.name)
    if (!collidesInGrid(grid, rect, MAP_LOD_LABEL_PADDING_PX)) {
      labeled.add(pin.id)
      insertRectInGrid(grid, rect)
    }
  }

  return labeled
}

export function computeMapLinkLabels(
  candidates: readonly MapLodLinkLabelInput[],
  obstacles: readonly MapLodObstacle[],
  viewportSize: MapViewportSize,
): Set<string> {
  const visible = new Set<string>()
  if (candidates.length === 0) return visible
  if (viewportSize.width <= 0 || viewportSize.height <= 0) {
    for (const candidate of candidates) {
      if (candidate.name !== '') visible.add(candidate.key)
    }
    return visible
  }

  const grid = new Map<number, ScreenRect[]>()
  for (const obstacle of obstacles) {
    insertRectInGrid(grid, obstacle)
  }

  const normalCandidates: Array<{
    readonly key: string
    readonly rect: ScreenRect
  }> = []

  for (const candidate of candidates) {
    if (candidate.name === '') continue
    if (!Number.isFinite(candidate.midX) || !Number.isFinite(candidate.midY)) {
      continue
    }
    const width = estimateLinkLabelWidth(candidate.name)
    const rect = estimateLinkLabelRect(candidate.midX, candidate.midY, width)
    if (candidate.protected) {
      visible.add(candidate.key)
      insertRectInGrid(grid, rect)
      continue
    }
    if (
      candidate.midX < 0 ||
      candidate.midX > viewportSize.width ||
      candidate.midY < 0 ||
      candidate.midY > viewportSize.height
    ) {
      continue
    }
    const minSegmentLen = Math.max(
      MAP_LOD_LINK_LABEL_MIN_SEGMENT_PX,
      width + MAP_LOD_LINK_LABEL_SEGMENT_CLEARANCE_PX,
    )
    if (
      candidate.fullLength < minSegmentLen ||
      candidate.clippedLength < minSegmentLen
    ) {
      continue
    }
    normalCandidates.push({ key: candidate.key, rect })
  }

  for (const candidate of normalCandidates) {
    if (!collidesInGrid(grid, candidate.rect, MAP_LOD_LABEL_PADDING_PX)) {
      visible.add(candidate.key)
      insertRectInGrid(grid, candidate.rect)
    }
  }

  return visible
}

export function computeMapLod(
  pins: readonly MapLodPinInput[],
  viewportSize: MapViewportSize,
  showPinLabels: boolean,
): MapLodResult {
  const finitePins = pins.filter(
    (pin) => Number.isFinite(pin.x) && Number.isFinite(pin.y),
  )

  if (
    finitePins.length === 0 ||
    viewportSize.width <= 0 ||
    viewportSize.height <= 0
  ) {
    const visiblePinModes = new Map<MapObjectId, MapPinRenderMode>()
    const labeledPinIds = new Set<MapObjectId>()
    for (const pin of finitePins) {
      visiblePinModes.set(pin.id, 'full')
      if (showPinLabels && pin.name !== '') {
        labeledPinIds.add(pin.id)
      }
    }
    return {
      clusterPinIds: new Map(),
      clusters: [],
      clustersById: new Map(),
      dotPinIds: new Set(),
      labeledPinIds,
      visiblePinModes,
    }
  }

  const candidates: MapLodPinInput[] = []
  for (const pin of finitePins) {
    if (!pin.protected) {
      candidates.push(pin)
    }
  }

  const clusterRadiusSq = MAP_LOD_CLUSTER_RADIUS_PX * MAP_LOD_CLUSTER_RADIUS_PX
  const clusterCellSize = MAP_LOD_CLUSTER_RADIUS_PX

  const candidateGrid = new Map<number, number[]>()
  for (let i = 0; i < candidates.length; i += 1) {
    const pin = candidates[i]
    if (!pin) continue
    addToSpatialGrid(candidateGrid, pin.x, pin.y, clusterCellSize, i)
  }

  const assigned = new Uint8Array(candidates.length)
  const rawClusters: RawCluster[] = []

  for (let i = 0; i < candidates.length; i += 1) {
    if (assigned[i]) continue
    const seed = candidates[i]
    if (!seed) continue
    const initial = queryRadiusIndices(
      candidateGrid,
      candidates,
      assigned,
      seed.x,
      seed.y,
      clusterCellSize,
      clusterRadiusSq,
    )
    if (initial.length < MAP_LOD_CLUSTER_MIN_COUNT) continue
    const mid = centroidOfIndices(candidates, initial)
    const refined = queryRadiusIndices(
      candidateGrid,
      candidates,
      assigned,
      mid.cx,
      mid.cy,
      clusterCellSize,
      clusterRadiusSq,
    )
    if (refined.length < MAP_LOD_CLUSTER_MIN_COUNT) continue
    for (const idx of refined) assigned[idx] = 1
    const finalCenter = centroidOfIndices(candidates, refined)
    rawClusters.push({
      indices: refined,
      cx: finalCenter.cx,
      cy: finalCenter.cy,
    })
  }

  const mergeDistSq =
    MAP_LOD_CLUSTER_MERGE_DISTANCE_PX * MAP_LOD_CLUSTER_MERGE_DISTANCE_PX
  let merged = true
  while (merged && rawClusters.length > 1) {
    merged = false
    for (let i = 0; i < rawClusters.length; i += 1) {
      const a = rawClusters[i]
      if (!a) continue
      for (let j = i + 1; j < rawClusters.length; j += 1) {
        const b = rawClusters[j]
        if (!b) continue
        const dx = a.cx - b.cx
        const dy = a.cy - b.cy
        if (dx * dx + dy * dy <= mergeDistSq) {
          const keepA = a.indices.length >= b.indices.length
          const primary = keepA ? a : b
          const secondary = keepA ? b : a
          primary.indices.push(...secondary.indices)
          const nextCenter = centroidOfIndices(candidates, primary.indices)
          primary.cx = nextCenter.cx
          primary.cy = nextCenter.cy
          rawClusters.splice(keepA ? j : i, 1)
          merged = true
          break
        }
      }
      if (merged) break
    }
  }

  const usedClusterIds = new Set<string>()
  const clusters: MapLodCluster[] = []
  const clustersById = new Map<string, MapLodCluster>()
  const clusterPinIds = new Map<MapObjectId, string>()

  for (let cIdx = 0; cIdx < rawClusters.length; cIdx += 1) {
    const raw = rawClusters[cIdx]
    if (!raw) continue
    raw.indices.sort((a, b) => a - b)
    const members: MapLodPinInput[] = []
    for (const idx of raw.indices) {
      const p = candidates[idx]
      if (p) members.push(p)
    }
    if (members.length < MAP_LOD_CLUSTER_MIN_COUNT) continue

    let clusterId: string | null = null
    for (const member of members) {
      const candidateId = `cluster:${member.id}`
      if (!usedClusterIds.has(candidateId)) {
        clusterId = candidateId
        break
      }
    }
    if (!clusterId) {
      clusterId = `cluster:${members[0]?.id ?? cIdx}:${cIdx}`
    }
    usedClusterIds.add(clusterId)

    const cluster = buildCluster(clusterId, members)
    clusters.push(cluster)
    clustersById.set(cluster.id, cluster)
    for (const pinId of cluster.pinIds) {
      clusterPinIds.set(pinId, cluster.id)
    }
  }

  const unclusteredPins: MapLodPinInput[] = []
  for (const pin of finitePins) {
    if (!clusterPinIds.has(pin.id)) {
      unclusteredPins.push(pin)
    }
  }

  const clusterDotDist =
    MAP_LOD_DOT_DISTANCE_PX + MAP_LOD_CLUSTER_DOT_CLEARANCE_PX
  const dotCellSize = clusterDotDist
  const dotDistSq = MAP_LOD_DOT_DISTANCE_PX * MAP_LOD_DOT_DISTANCE_PX
  const clusterDotDistSq = clusterDotDist * clusterDotDist

  interface ObstaclePoint {
    readonly tag: number
    readonly x: number
    readonly y: number
  }
  const obstacleGrid = new Map<number, ObstaclePoint[]>()
  for (let i = 0; i < unclusteredPins.length; i += 1) {
    const p = unclusteredPins[i]
    if (!p) continue
    addToSpatialGrid(obstacleGrid, p.x, p.y, dotCellSize, {
      tag: i,
      x: p.x,
      y: p.y,
    })
  }
  for (let c = 0; c < clusters.length; c += 1) {
    const cluster = clusters[c]
    if (!cluster) continue
    addToSpatialGrid(obstacleGrid, cluster.x, cluster.y, dotCellSize, {
      tag: -1 - c,
      x: cluster.x,
      y: cluster.y,
    })
  }

  const visiblePinModes = new Map<MapObjectId, MapPinRenderMode>()
  const dotPinIds = new Set<MapObjectId>()
  const fullPins: MapLodPinInput[] = []

  for (let i = 0; i < unclusteredPins.length; i += 1) {
    const pin = unclusteredPins[i]
    if (!pin) continue
    if (pin.protected) {
      visiblePinModes.set(pin.id, 'full')
      fullPins.push(pin)
      continue
    }
    const cx = Math.floor(pin.x / dotCellSize)
    const cy = Math.floor(pin.y / dotCellSize)
    let isNearNeighbor = false
    for (let gx = cx - 1; gx <= cx + 1 && !isNearNeighbor; gx += 1) {
      for (let gy = cy - 1; gy <= cy + 1 && !isNearNeighbor; gy += 1) {
        const bucket = obstacleGrid.get(gridKey(gx, gy))
        if (!bucket) continue
        for (const other of bucket) {
          if (other.tag === i) continue
          const dx = other.x - pin.x
          const dy = other.y - pin.y
          const limitSq = other.tag < 0 ? clusterDotDistSq : dotDistSq
          if (dx * dx + dy * dy < limitSq) {
            isNearNeighbor = true
            break
          }
        }
      }
    }
    if (isNearNeighbor) {
      visiblePinModes.set(pin.id, 'dot')
      dotPinIds.add(pin.id)
    } else {
      visiblePinModes.set(pin.id, 'full')
      fullPins.push(pin)
    }
  }

  const labeledPinIds = computeMapLodLabels(
    fullPins,
    clusters,
    viewportSize,
    showPinLabels,
  )

  return {
    clusterPinIds,
    clusters,
    clustersById,
    dotPinIds,
    labeledPinIds,
    visiblePinModes,
  }
}

export function resolveMapLinksForLod(
  links: readonly MapLinkObject[],
  pinClusterIds: ReadonlyMap<MapObjectId, string>,
  selectedSet?: ReadonlySet<string> | null,
): ResolvedMapLink[] {
  if (links.length === 0) return []
  if (pinClusterIds.size === 0) {
    return links.map((link) => ({
      key: link.id,
      link,
      startTarget: { kind: 'pin', id: link.start },
      endTarget: { kind: 'pin', id: link.end },
      count: 1,
      aggregated: false,
      selected: Boolean(selectedSet?.has(link.id)),
    }))
  }

  const grouped = new Map<string, MutableResolvedMapLink>()
  const result: MutableResolvedMapLink[] = []

  for (const link of links) {
    const startCluster = pinClusterIds.get(link.start)
    const endCluster = pinClusterIds.get(link.end)
    if (startCluster !== undefined && startCluster === endCluster) {
      continue
    }
    const isSelected = Boolean(selectedSet?.has(link.id))
    const startTarget: MapLinkEndpointTarget =
      startCluster !== undefined
        ? { kind: 'cluster', id: startCluster }
        : { kind: 'pin', id: link.start }
    const endTarget: MapLinkEndpointTarget =
      endCluster !== undefined
        ? { kind: 'cluster', id: endCluster }
        : { kind: 'pin', id: link.end }

    if (startCluster === undefined && endCluster === undefined) {
      result.push({
        key: link.id,
        link,
        startTarget,
        endTarget,
        count: 1,
        aggregated: false,
        selected: isSelected,
      })
      continue
    }

    const aKey =
      startCluster !== undefined ? `c:${startCluster}` : `p:${link.start}`
    const bKey = endCluster !== undefined ? `c:${endCluster}` : `p:${link.end}`
    const pairKey = aKey < bKey ? `${aKey}|${bKey}` : `${bKey}|${aKey}`
    const existing = grouped.get(pairKey)
    if (!existing) {
      const entry: MutableResolvedMapLink = {
        key: link.id,
        link,
        startTarget,
        endTarget,
        count: 1,
        aggregated: false,
        selected: isSelected,
      }
      grouped.set(pairKey, entry)
      result.push(entry)
    } else {
      existing.count += 1
      existing.aggregated = true
      existing.key = `agg:${pairKey}`
      if (isSelected && !existing.selected) {
        existing.selected = true
        existing.link = link
      }
    }
  }

  return result
}
